import Foundation
import UIKit

enum IntraApiError: LocalizedError {
    case unauthorized(String)
    case http(Int, String)
    case network(String)
    case invalidPayload(String)

    var errorDescription: String? {
        switch self {
        case .unauthorized(let msg),
             .http(_, let msg),
             .network(let msg),
             .invalidPayload(let msg):
            return msg
        }
    }

    var isRecoverableOffline: Bool {
        switch self {
        case .network: return true
        case .http(let code, _): return code == 408 || code == 429 || code >= 500
        default: return false
        }
    }
}

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

final class IntraApiClient {
    private let session: URLSession
    private let noRedirectSession: URLSession
    private let baseURL = URL(string: IntraConfig.fixedBaseURL)!
    private let decoder = JSONDecoder()

    var currentCredentials: UserSession?
    var onUnauthorized: (() -> Void)?

    init() {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 30
        cfg.timeoutIntervalForResource = 60
        cfg.httpShouldSetCookies = false
        self.session = URLSession(configuration: cfg)

        let nrCfg = URLSessionConfiguration.ephemeral
        nrCfg.timeoutIntervalForRequest = 15
        nrCfg.httpShouldSetCookies = false
        self.noRedirectSession = URLSession(configuration: nrCfg, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }

    private func buildRequest(
        path: String,
        method: String = "GET",
        explicitAuth: String? = nil,
        explicitCookie: String? = nil,
        accept: String = "application/json",
        contentType: String? = nil,
        body: Data? = nil,
        timeout: TimeInterval = 30
    ) throws -> URLRequest {
        guard let url = URL(string: path.trimmingCharacters(in: CharacterSet(charactersIn: "/")), relativeTo: baseURL) else {
            throw IntraApiError.invalidPayload("Некорректный URL запроса")
        }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("iOS \(UIDevice.current.model)", forHTTPHeaderField: "Device-Name")
        req.setValue(IntraConfig.appVersion, forHTTPHeaderField: "Device-Version")
        req.setValue(accept, forHTTPHeaderField: "Accept")

        if let explicitAuth, !explicitAuth.isEmpty {
            req.setValue(explicitAuth, forHTTPHeaderField: "Authorization")
        } else if let explicitCookie, !explicitCookie.isEmpty {
            req.setValue(explicitCookie, forHTTPHeaderField: "Cookie")
            req.setValue("XMLHttpRequest", forHTTPHeaderField: "X-Requested-With")
        } else if let cred = currentCredentials {
            if let cookie = cred.authCookieHeader, !cookie.isEmpty {
                req.setValue(cookie, forHTTPHeaderField: "Cookie")
            } else {
                req.setValue(IntraDomainLogic.buildBasicAuthHeader(login: cred.login, password: cred.password), forHTTPHeaderField: "Authorization")
            }
        } else {
            throw IntraApiError.unauthorized("Требуется авторизация")
        }

        if let contentType {
            req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        }
        req.httpBody = body
        return req
    }

    private func perform(_ req: URLRequest, allowUnauthorizedCallback: Bool = true) async throws -> (Data, HTTPURLResponse) {
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await session.data(for: req)
        } catch {
            throw IntraApiError.network(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else {
            throw IntraApiError.network("Некорректный ответ сервера")
        }
        if http.statusCode == 401 && allowUnauthorizedCallback && currentCredentials != nil {
            DispatchQueue.main.async { [weak self] in
                self?.onUnauthorized?()
            }
            throw IntraApiError.unauthorized("Сессия истекла (401). Войдите заново.")
        }
        return (data, http)
    }

    func login(rawLogin: String, password: String) async throws -> UserSession {
        let cleanLogin = rawLogin.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanLogin.isEmpty, !password.isEmpty else {
            throw IntraApiError.unauthorized("Укажите логин или E-mail и пароль")
        }

        var candidates = [cleanLogin]
        if cleanLogin.contains("@"), let local = cleanLogin.split(separator: "@").first.map({ String($0).trimmingCharacters(in: .whitespaces) }), !local.isEmpty {
            if !candidates.contains(local) { candidates.append(local) }
        }

        var lastCode = 0
        for (idx, candidate) in candidates.enumerated() {
            let auth = IntraDomainLogic.buildBasicAuthHeader(login: candidate, password: password)
            let req = try buildRequest(path: "api/user?getcurrentuserinfo=true", explicitAuth: auth)
            let (data, http) = try await perform(req, allowUnauthorizedCallback: false)
            lastCode = http.statusCode
            if (200..<300).contains(http.statusCode), let user = try? decoder.decode(CurrentUserDto.self, from: data) {
                if user.IsArchive == true {
                    throw IntraApiError.unauthorized("Учётная запись заблокирована (архивная)")
                }
                if idx > 0, let mail = user.Email, !mail.isEmpty, mail.caseInsensitiveCompare(cleanLogin) != .orderedSame {
                    throw IntraApiError.unauthorized("Неверный логин или пароль")
                }
                let effectiveLogin = (user.Login?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                    ? user.Login!.trimmingCharacters(in: .whitespacesAndNewlines)
                    : candidate
                return UserSession(
                    baseUrl: IntraConfig.fixedBaseURL,
                    login: effectiveLogin,
                    password: password,
                    authCookieHeader: nil,
                    userId: user.Id,
                    displayName: user.Name ?? effectiveLogin,
                    email: user.Email,
                    phone: user.MobilePhone ?? user.Phone,
                    position: user.Position,
                    roleType: user.RoleType
                )
            }
            if http.statusCode != 401 && http.statusCode != 403 {
                throw IntraApiError.http(http.statusCode, "Ошибка сервера авторизации (HTTP \(http.statusCode))")
            }
        }

        // Stage 3: Web Cookie fallback
        if let cookieSession = try await authenticateViaWebForm(login: cleanLogin, password: password) {
            return cookieSession
        }

        throw IntraApiError.unauthorized("Неверный логин или пароль (HTTP \(lastCode))")
    }

    private func authenticateViaWebForm(login: String, password: String) async throws -> UserSession? {
        let endpoints: [(path: String, fields: [(String, String)])] = [
            ("/", [("login", login), ("password", password), ("rememberme", "true")]),
            ("/Login?ReturnUrl=%2F", [("Login", login), ("Password", password), ("RememberMe", "true")])
        ]
        for ep in endpoints {
            guard let url = URL(string: IntraConfig.fixedBaseURL + ep.path) else { continue }
            var req = URLRequest(url: url, timeoutInterval: 15)
            req.httpMethod = "POST"
            req.setValue("application/x-www-form-urlencoded; charset=utf-8", forHTTPHeaderField: "Content-Type")
            let bodyStr = ep.fields.map {
                let k = $0.0.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? $0.0
                let v = $0.1.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? $0.1
                return "\(k)=\(v)"
            }.joined(separator: "&")
            req.httpBody = Data(bodyStr.utf8)

            guard let (_, resp) = try? await noRedirectSession.data(for: req),
                  let http = resp as? HTTPURLResponse else { continue }

            var cookieParts: [String] = []
            for (k, v) in http.allHeaderFields {
                if let ks = k as? String, ks.lowercased() == "set-cookie", let vs = v as? String {
                    let firstPart = vs.split(separator: ";").first.map(String.init) ?? ""
                    if !firstPart.isEmpty { cookieParts.append(firstPart) }
                }
            }
            let cookieHeader = cookieParts.joined(separator: "; ")
            let hasAuthCookie = cookieHeader.uppercased().contains("AUTH") || ((300..<400).contains(http.statusCode) && !cookieHeader.isEmpty)
            guard hasAuthCookie else { continue }

            let userReq = try buildRequest(path: "api/user?getcurrentuserinfo=true", explicitCookie: cookieHeader)
            let (uData, uHttp) = try await perform(userReq, allowUnauthorizedCallback: false)
            if (200..<300).contains(uHttp.statusCode), let user = try? decoder.decode(CurrentUserDto.self, from: uData) {
                if user.IsArchive == true {
                    throw IntraApiError.unauthorized("Учётная запись заблокирована (архивная)")
                }
                return UserSession(
                    baseUrl: IntraConfig.fixedBaseURL,
                    login: user.Login ?? login,
                    password: password,
                    authCookieHeader: cookieHeader,
                    userId: user.Id,
                    displayName: user.Name ?? login,
                    email: user.Email,
                    phone: user.MobilePhone ?? user.Phone,
                    position: user.Position,
                    roleType: user.RoleType
                )
            }
        }
        return nil
    }

    func fetchStatuses() async throws -> [TaskStatusDto] {
        let req = try buildRequest(path: "api/taskstatus")
        let (data, http) = try await perform(req)
        guard (200..<300).contains(http.statusCode) else {
            throw IntraApiError.http(http.statusCode, "Ошибка загрузки статусов (HTTP \(http.statusCode))")
        }
        return (try? decoder.decode([TaskStatusDto].self, from: data)) ?? []
    }

    func fetchTasksPage(executorId: Int, statusIds: [Int], page: Int = 1) async throws -> TaskListResponseDto {
        var comps = URLComponents(string: "\(IntraConfig.fixedBaseURL)/api/task")!
        var items = [
            URLQueryItem(name: "ExecutorIds", value: String(executorId)),
            URLQueryItem(name: "include", value: "status,priority,service"),
            URLQueryItem(name: "sort", value: "Changed desc"),
            URLQueryItem(name: "pagesize", value: "200"),
            URLQueryItem(name: "page", value: String(page))
        ]
        if !statusIds.isEmpty {
            items.append(URLQueryItem(name: "StatusIds", value: statusIds.map(String.init).joined(separator: ",")))
        }
        comps.queryItems = items
        var req = try buildRequest(path: "api/task")
        req.url = comps.url
        let (data, http) = try await perform(req)
        guard (200..<300).contains(http.statusCode) else {
            throw IntraApiError.http(http.statusCode, "Ошибка загрузки заявок (HTTP \(http.statusCode))")
        }
        return try decoder.decode(TaskListResponseDto.self, from: data)
    }

    func fetchTaskDetailRaw(taskId: Int) async throws -> (form: TaskFormDto, rawJson: [String: Any]) {
        let req = try buildRequest(path: "api/task/\(taskId)?include=status,priority,service,usertaskrights")
        let (data, http) = try await perform(req)
        guard (200..<300).contains(http.statusCode) else {
            throw IntraApiError.http(http.statusCode, "Ошибка загрузки заявки #\(taskId) (HTTP \(http.statusCode))")
        }
        let rawObj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        if let form = try? decoder.decode(TaskFormDto.self, from: data), form.Task != nil {
            return (form, rawObj["Task"] as? [String: Any] ?? rawObj)
        }
        let single = try decoder.decode(TaskSummaryDto.self, from: data)
        return (TaskFormDto(Task: single, Statuses: nil, UserTaskRights: nil), rawObj)
    }

    func fetchTaskLifetime(taskId: Int) async throws -> TaskLifetimeResponseDto {
        let req = try buildRequest(path: "api/tasklifetime?taskid=\(taskId)&include=status,priority,service&lastcommentsontop=true&pagesize=100&page=1")
        let (data, http) = try await perform(req)
        guard (200..<300).contains(http.statusCode) else {
            throw IntraApiError.http(http.statusCode, "Ошибка загрузки истории (HTTP \(http.statusCode))")
        }
        return try decoder.decode(TaskLifetimeResponseDto.self, from: data)
    }

    func downloadTaskFile(fileId: String) async throws -> Data {
        let req = try buildRequest(path: "api/taskfile/\(fileId)", accept: "*/*")
        let (data, http) = try await perform(req)
        guard (200..<300).contains(http.statusCode) else {
            throw IntraApiError.http(http.statusCode, "Ошибка загрузки файла (HTTP \(http.statusCode))")
        }
        return data
    }

    func uploadTaskFiles(photos: [(data: Data, nameWithoutExt: String)]) async throws -> String? {
        guard !photos.isEmpty else { return nil }
        let boundary = "IntraBoundary-\(UUID().uuidString)"
        var body = Data()

        for (idx, item) in photos.enumerated() {
            body.append(Data("--\(boundary)\r\n".utf8))
            body.append(Data("Content-Disposition: form-data; name=\"file\(idx)Name\"\r\n\r\n".utf8))
            body.append(Data("\(item.nameWithoutExt)\r\n".utf8))

            body.append(Data("--\(boundary)\r\n".utf8))
            body.append(Data("Content-Disposition: form-data; name=\"file\(idx)\"; filename=\"\(item.nameWithoutExt).jpg\"\r\n".utf8))
            body.append(Data("Content-Type: image/jpeg\r\n\r\n".utf8))
            body.append(item.data)
            body.append(Data("\r\n".utf8))
        }
        body.append(Data("--\(boundary)--\r\n".utf8))

        let req = try buildRequest(
            path: "api/TaskFile",
            method: "POST",
            contentType: "multipart/form-data; boundary=\(boundary)",
            body: body,
            timeout: 45
        )
        let (respData, http) = try await perform(req)
        guard (200..<300).contains(http.statusCode) else {
            throw IntraApiError.http(http.statusCode, "Ошибка загрузки фото (HTTP \(http.statusCode))")
        }
        let rawText = String(data: respData, encoding: .utf8) ?? ""
        let tokens = IntraDomainLogic.extractFileTokensFromRaw(rawText)
        guard !tokens.isEmpty else {
            throw IntraApiError.invalidPayload("Сервер не вернул FileTokens")
        }
        return tokens
    }

    func updateTask(taskId: Int, statusId: Int?, fileTokens: String?, comment: String?) async throws {
        let dto = UpdateTaskRequestDto(
            StatusId: statusId,
            FileTokens: fileTokens,
            Comment: comment?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? comment : nil
        )
        let body = try JSONEncoder().encode(dto)
        let req = try buildRequest(
            path: "api/task/\(taskId)",
            method: "PUT",
            contentType: "application/json",
            body: body,
            timeout: 30
        )
        let (data, http) = try await perform(req)
        guard (200..<300).contains(http.statusCode) else {
            var msg = "Ошибка сохранения заявки (HTTP \(http.statusCode))"
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let serverMsg = obj["Message"] as? String, !serverMsg.isEmpty {
                msg = serverMsg
            }
            throw IntraApiError.http(http.statusCode, msg)
        }
    }
}
