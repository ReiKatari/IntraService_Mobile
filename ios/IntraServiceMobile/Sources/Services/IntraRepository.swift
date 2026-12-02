import Foundation
import Network

@MainActor
final class IntraRepository: ObservableObject {
    @Published var currentSession: UserSession?
    @Published var tickets: [TicketItem] = []
    @Published var outboxEntries: [PendingOutboxEntry] = []
    @Published var isSyncingOutbox: Bool = false
    @Published var lastUpdatedTime: String = ""
    @Published var forcedLogoutNotice: String?

    let api = IntraApiClient()
    private var statusesCache: [TaskStatusDto] = []
    private let pathMonitor = NWPathMonitor()
    private var isNetworkAvailable = true

    init() {
        let savedSession = KeychainStorage.loadSession()
        self.currentSession = savedSession
        self.api.currentCredentials = savedSession
        if let uid = savedSession?.userId {
            self.tickets = mergedCachedTickets(userId: uid)
            self.outboxEntries = OfflineStore.shared.loadOutbox(userId: uid)
        }
        self.api.onUnauthorized = { [weak self] in
            self?.forceLogout(reason: "Сессия истекла (401). Войдите повторно.")
        }

        pathMonitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self else { return }
                let becameOnline = !self.isNetworkAvailable && online
                self.isNetworkAvailable = online
                if becameOnline && self.currentSession != nil && !self.outboxEntries.isEmpty {
                    await self.syncPendingOutboxNow()
                }
            }
        }
        pathMonitor.start(queue: DispatchQueue(label: "intra.network.monitor"))
    }

    func mergedCachedTickets(userId: Int) -> [TicketItem] {
        let base = OfflineStore.shared.loadTicketCache(userId: userId)
        let completed = OfflineStore.shared.loadAppCompletedRepaired(userId: userId)
        return IntraDomainLogic.mergeActiveWithAppCompletedRepaired(activeTickets: base, appCompletedRepaired: completed)
    }

    func login(rawLogin: String, password: String, rememberMe: Bool) async throws -> UserSession {
        let session = try await api.login(rawLogin: rawLogin, password: password)
        api.currentCredentials = session
        currentSession = session
        forcedLogoutNotice = nil
        KeychainStorage.saveSession(session)
        if rememberMe {
            KeychainStorage.saveRememberedCreds(.init(login: rawLogin.trimmingCharacters(in: .whitespaces), password: password, rememberMe: true))
        } else {
            KeychainStorage.saveRememberedCreds(.init(login: "", password: "", rememberMe: false))
        }
        tickets = mergedCachedTickets(userId: session.userId)
        outboxEntries = OfflineStore.shared.loadOutbox(userId: session.userId)
        return session
    }

    func logoutImmediate() {
        currentSession = nil
        api.currentCredentials = nil
        KeychainStorage.clearSession()
        tickets = []
        outboxEntries = []
    }

    func forceLogout(reason: String) {
        forcedLogoutNotice = reason
        logoutImmediate()
    }

    func refreshOutboxState() {
        guard let uid = currentSession?.userId else {
            outboxEntries = []
            return
        }
        outboxEntries = OfflineStore.shared.loadOutbox(userId: uid)
    }

    func loadOpenTickets() async throws {
        guard let session = currentSession else {
            throw IntraApiError.unauthorized("Требуется авторизация")
        }
        if statusesCache.isEmpty {
            statusesCache = (try? await api.fetchStatuses()) ?? []
        }
        let targetIds = statusesCache
            .filter { IntraDomainLogic.isAllowedListStatusName($0.Name) }
            .map(\.Id)

        var allTasks: [TaskSummaryDto] = []
        var page = 1
        var totalPages = 1
        repeat {
            let resp = try await api.fetchTasksPage(executorId: session.userId, statusIds: targetIds, page: page)
            if let st = resp.Statuses, !st.isEmpty { statusesCache = st }
            if let list = resp.Tasks { allTasks.append(contentsOf: list) }
            totalPages = min(8, max(1, resp.Paginator?.value?.PageCount ?? 1))
            page += 1
        } while page <= totalPages

        let statusById = Dictionary(uniqueKeysWithValues: statusesCache.map { ($0.Id, $0) })
        var seen = Set<Int>()
        var active: [TicketItem] = []

        for t in allTasks {
            if seen.contains(t.Id) { continue }
            seen.insert(t.Id)
            let stObj = t.StatusId.flatMap { statusById[$0] }
            let stName = (t.StatusName ?? stObj?.Name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !IntraDomainLogic.isAllowedListStatusName(stName) { continue }
            if t.StatusIsFinal == true || stObj?.IsFinal == true || !(t.Closed?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) {
                continue
            }
            let atts = IntraDomainLogic.parseAttachments(fileIdsRaw: t.FileIds, fileNamesRaw: t.FileNames, filesRaw: t.Files)
            let plainDesc = IntraDomainLogic.stripHtmlToText(t.Description ?? "")
            let preview = plainDesc.count > 140 ? String(plainDesc.prefix(140)) + "..." : plainDesc
            active.append(TicketItem(
                id: t.Id,
                name: (t.Name ?? "Заявка #\(t.Id)").trimmingCharacters(in: .whitespacesAndNewlines),
                descriptionPreview: preview,
                statusId: t.StatusId,
                statusName: stName,
                priorityId: t.PriorityId,
                priorityName: (t.PriorityName ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                serviceName: (t.ServiceName ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                creatorName: (t.Creator ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                createdText: IntraDomainLogic.formatApiDateTime(t.Created),
                changedText: IntraDomainLogic.formatApiDateTime(t.Changed),
                changedRaw: t.Changed ?? "",
                deadlineText: IntraDomainLogic.formatApiDateTime(t.Deadline),
                isOverdue: (t.ResolutionOverdue == true) || IntraDomainLogic.isOverdueDate(t.Deadline),
                attachmentCount: atts.count,
                hasHadRepairedStatus: false,
                isLifetimeChecked: true
            ))
        }

        OfflineStore.shared.saveTicketCache(userId: session.userId, tickets: active)
        tickets = mergedCachedTickets(userId: session.userId)
        lastUpdatedTime = IntraDomainLogic.formatLocalDateTime()
        refreshOutboxState()
    }

    func loadTicketDetail(taskId: Int) async throws -> TicketDetail {
        guard let session = currentSession else {
            throw IntraApiError.unauthorized("Требуется авторизация")
        }
        async let detailTask = api.fetchTaskDetailRaw(taskId: taskId)
        async let lifeTask = api.fetchTaskLifetime(taskId: taskId)

        let (detailResult, rawJson) = try await detailTask
        let form = detailResult
        let t = form.Task ?? TaskSummaryDto(
            Id: taskId, Name: "Заявка #\(taskId)", Description: nil, StatusId: nil, StatusName: nil,
            StatusIsFinal: nil, PriorityId: nil, PriorityName: nil, ServiceId: nil, ServiceName: nil,
            Created: nil, Changed: nil, Deadline: nil, Closed: nil, Creator: nil, CreatorPhone: nil,
            CreatorMobilePhone: nil, Executors: nil, FileIds: nil, FileNames: nil, Files: nil, ResolutionOverdue: nil
        )
        let statuses = (form.Statuses?.isEmpty == false) ? form.Statuses! : statusesCache
        if !statuses.isEmpty { statusesCache = statuses }
        let statusById = Dictionary(uniqueKeysWithValues: statuses.map { ($0.Id, $0) })

        let rights = form.UserTaskRights
        let toStatuses = rights?.ToStatuses ?? []
        let enrichedToStatuses = IntraDomainLogic.enrichToStatuses(toStatuses, statusById: statusById)
        let targetFromRights = enrichedToStatuses.isEmpty ? nil : IntraDomainLogic.findBestRepairedTarget(in: enrichedToStatuses)
        let targetFromCatalog = IntraDomainLogic.findBestRepairedTarget(in: statuses.map { ($0.Id, $0.Name) })
        let repairedTarget = targetFromRights ?? targetFromCatalog

        let statusEditable = rights.map { (($0.Status ?? 0) & 1) != 0 } ?? true
        let canAttachFiles = rights.map { (($0.Files ?? 0) & 1) != 0 } ?? true
        let canComment = rights.map { let c = $0.Comment ?? 0; return (c & 1) != 0 || c == 0 } ?? true

        let statusName = (t.StatusName ?? t.StatusId.flatMap { statusById[$0]?.Name } ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let isCurrentlyRepaired = statusName.localizedCaseInsensitiveContains(IntraConfig.repairedStatusKeyword)
        let isEligibleDirect = IntraDomainLogic.isDirectRepairedEligibleStatus(statusName)
        var reason: String? = nil
        if !isCurrentlyRepaired {
            if repairedTarget == nil {
                reason = "В системе не найден статус «Починил»"
            } else if !statusEditable {
                reason = "У текущего пользователя нет прав на изменение статуса"
            } else if rights != nil && !enrichedToStatuses.isEmpty && targetFromRights == nil && !isEligibleDirect {
                reason = "Перевод в статус «Починил» недоступен из текущего статуса «\(statusName)»"
            }
        }
        let canSetRepaired = statusEditable &&
            !isCurrentlyRepaired &&
            repairedTarget != nil &&
            (isEligibleDirect || !(rights != nil && !enrichedToStatuses.isEmpty && targetFromRights == nil))
        let availableTransitions = IntraDomainLogic.prioritizeTransitions(
            enrichedToStatuses.compactMap { st in
                guard st.id != t.StatusId,
                      !st.name.localizedCaseInsensitiveContains(IntraConfig.repairedStatusKeyword),
                      !st.name.isEmpty else { return nil }
                return AvailableStatusTransition(id: st.id, name: st.name)
            }
        )
        let isCommentReq = repairedTarget.flatMap { statusById[$0.id]?.IsCommentRequired } ?? false

        var history: [TicketLifetimeEvent] = []
        if let lifeResp = try? await lifeTask, let rows = lifeResp.TaskLifetimes {
            for row in rows {
                let editor = row["Editor"]?.stringValue ?? row["EditorName"]?.stringValue ?? "Система"
                let dateRaw = row["Date"]?.stringValue ?? row["Changed"]?.stringValue ?? ""
                let stId = row["StatusId"]?.intValue
                let stName = row["StatusName"]?.stringValue ?? stId.flatMap { statusById[$0]?.Name } ?? ""
                let cmt = IntraDomainLogic.stripHtmlToText(row["Comments"]?.stringValue ?? row["Comment"]?.stringValue ?? "")
                let added = (row["AddedFiles"]?.stringValue ?? row["Files"]?.stringValue ?? "")
                    .components(separatedBy: CharacterSet(charactersIn: "|,;"))
                    .map { $0.replacingOccurrences(of: "^\\d+\\|", with: "", options: .regularExpression).trimmingCharacters(in: .whitespaces) }
                    .filter { !$0.isEmpty }
                history.append(TicketLifetimeEvent(
                    dateText: IntraDomainLogic.formatApiDateTime(dateRaw),
                    editorName: editor,
                    statusId: stId,
                    statusName: stName,
                    comment: cmt,
                    addedFiles: added,
                    removedFiles: []
                ))
            }
        }

        let plainDesc = IntraDomainLogic.stripHtmlToText(t.Description ?? "")
        let rawAddrKeys = ["address", "objectaddress", "clientaddress", "siteaddress", "workplaceaddress", "deliveryaddress", "location", "адрес"]
        let directAddr = rawJson.first { rawAddrKeys.contains($0.key.lowercased()) }?.value as? String ?? ""
        let addressText = IntraDomainLogic.extractTicketAddress(rawTaskAddress: directAddr, description: plainDesc, title: t.Name ?? "")

        let hasLocalRep = OfflineStore.shared.loadAppCompletedRepaired(userId: session.userId).contains { $0.id == taskId }
        let hasHistoryRep = history.contains { $0.statusName.localizedCaseInsensitiveContains(IntraConfig.repairedStatusKeyword) }

        return TicketDetail(
            id: t.Id,
            name: (t.Name ?? "Заявка #\(taskId)").trimmingCharacters(in: .whitespacesAndNewlines),
            description: plainDesc,
            statusId: t.StatusId,
            statusName: statusName,
            priorityName: (t.PriorityName ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            serviceName: (t.ServiceName ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            creatorName: (t.Creator ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            creatorPhone: t.CreatorMobilePhone ?? t.CreatorPhone,
            executors: (t.Executors ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            createdText: IntraDomainLogic.formatApiDateTime(t.Created),
            changedText: IntraDomainLogic.formatApiDateTime(t.Changed),
            deadlineText: IntraDomainLogic.formatApiDateTime(t.Deadline),
            isOverdue: (t.ResolutionOverdue == true) || IntraDomainLogic.isOverdueDate(t.Deadline),
            isCurrentlyRepaired: isCurrentlyRepaired,
            hasHadRepairedStatus: isCurrentlyRepaired || hasLocalRep || hasHistoryRep,
            canSetRepaired: canSetRepaired,
            repairedStatusId: repairedTarget?.id,
            repairedStatusName: repairedTarget?.name ?? IntraConfig.repairedStatusName,
            isCommentRequiredForRepaired: isCommentReq,
            repairedUnavailableReason: reason,
            canAttachFiles: canAttachFiles,
            canComment: canComment,
            attachments: IntraDomainLogic.parseAttachments(fileIdsRaw: t.FileIds, fileNamesRaw: t.FileNames, filesRaw: t.Files),
            history: history,
            addressText: addressText,
            availableTransitions: availableTransitions
        )
    }

    func transitionTicketStatus(taskId: Int, targetStatusId: Int, comment: String? = nil) async throws {
        guard currentSession != nil else {
            throw IntraApiError.unauthorized("Требуется авторизация")
        }
        let needComment = statusesCache.first(where: { $0.Id == targetStatusId })?.IsCommentRequired == true
        let cleanComment = comment?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveComment: String? = (cleanComment?.isEmpty == false)
            ? cleanComment
            : (needComment ? "Перевод статуса инженером" : nil)
        try await api.updateTask(taskId: taskId, statusId: targetStatusId, fileTokens: nil, comment: effectiveComment)
    }

    func saveTicketChanges(
        detail: TicketDetail,
        newStatusId: Int?,
        userComment: String,
        counterValue: String,
        serialNumber: String,
        pendingPhotos: [PendingPhoto],
        geoSnapshot: GeoAddressSnapshot?
    ) async throws -> TicketSaveResult {
        guard let session = currentSession else {
            throw IntraApiError.unauthorized("Требуется авторизация")
        }

        let counts: [PhotoDocumentType: Int] = [
            .avr: pendingPhotos.filter { $0.documentType == .avr }.count,
            .testList: pendingPhotos.filter { $0.documentType == .testList }.count,
            .configList: pendingPhotos.filter { $0.documentType == .configList }.count
        ]

        let comment = IntraDomainLogic.buildSubmissionComment(
            userComment: userComment,
            counterValue: counterValue,
            serialNumber: serialNumber,
            photoCounts: counts,
            geo: geoSnapshot
        )

        var uploadPayloads: [(data: Data, nameWithoutExt: String)] = []
        for (idx, p) in pendingPhotos.enumerated() {
            if let d = try? Data(contentsOf: p.fileURL) {
                let name = IntraDomainLogic.buildPhotoNameWithoutExt(docType: p.documentType, taskId: detail.id, index: idx)
                uploadPayloads.append((d, name))
            }
        }

        do {
            let tokens = try await api.uploadTaskFiles(photos: uploadPayloads)
            do {
                try await api.updateTask(taskId: detail.id, statusId: newStatusId, fileTokens: tokens, comment: comment)
            } catch let err as IntraApiError {
                if case .http(let code, _) = err,
                   (code == 400 || code == 403),
                   newStatusId != nil {
                    let prioritized = IntraDomainLogic.prioritizeTransitions(detail.availableTransitions)
                    let intermediate = prioritized.first {
                        $0.id != detail.statusId && IntraDomainLogic.isDirectRepairedEligibleStatus($0.name)
                    } ?? prioritized.first { $0.id != detail.statusId }
                    if let step = intermediate {
                        try await transitionTicketStatus(taskId: detail.id, targetStatusId: step.id)
                        try await api.updateTask(taskId: detail.id, statusId: newStatusId, fileTokens: tokens, comment: comment)
                    } else {
                        throw err
                    }
                } else {
                    throw err
                }
            }
            OfflineStore.shared.removeOutboxEntry(userId: session.userId, taskId: detail.id)
            let moved = recordCompletedLocallyIfRepaired(detail: detail, newStatusId: newStatusId, userId: session.userId)
            tickets = mergedCachedTickets(userId: session.userId)
            refreshOutboxState()
            return TicketSaveResult(movedToRepairedTab: moved, attachedCount: uploadPayloads.count, statusChanged: newStatusId != nil, deferred: false)
        } catch let err as IntraApiError where err.isRecoverableOffline {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let nowText = IntraDomainLogic.formatLocalDateTime()
            let refs = pendingPhotos.enumerated().map { idx, p in
                let name = IntraDomainLogic.buildPhotoNameWithoutExt(docType: p.documentType, taskId: detail.id, index: idx + 1)
                return PendingOutboxPhotoRef(id: p.id, fileName: "\(name).jpg", nameWithoutExt: name, documentType: p.documentType)
            }
            let itemSnapshot = TicketItem(
                id: detail.id, name: detail.name, descriptionPreview: String(detail.description.prefix(140)),
                statusId: newStatusId ?? detail.statusId, statusName: newStatusId != nil ? detail.repairedStatusName : detail.statusName,
                priorityId: nil, priorityName: detail.priorityName, serviceName: detail.serviceName,
                creatorName: detail.creatorName, createdText: detail.createdText, changedText: nowText,
                changedRaw: ISO8601DateFormatter().string(from: Date()), deadlineText: detail.deadlineText,
                isOverdue: detail.isOverdue, attachmentCount: detail.attachments.count + refs.count,
                hasHadRepairedStatus: newStatusId != nil, isLifetimeChecked: true
            )
            let entry = PendingOutboxEntry(
                taskId: detail.id,
                userId: session.userId,
                taskTitle: detail.name,
                newStatusId: newStatusId,
                repairedStatusName: detail.repairedStatusName,
                ticketSnapshot: itemSnapshot,
                userComment: userComment,
                counterValue: counterValue,
                serialNumber: serialNumber,
                photoCounts: Dictionary(uniqueKeysWithValues: counts.map { ($0.key.rawValue, $0.value) }),
                geoSnapshot: geoSnapshot,
                recordedAtEpochMs: nowMs,
                recordedAtText: nowText,
                attemptCount: 1,
                lastError: err.localizedDescription,
                photos: refs
            )
            _ = OfflineStore.shared.stageAndSaveOutboxEntry(entry, sourcePhotoURLs: pendingPhotos.map(\.fileURL))
            let moved = recordCompletedLocallyIfRepaired(detail: detail, newStatusId: newStatusId, userId: session.userId)
            tickets = mergedCachedTickets(userId: session.userId)
            refreshOutboxState()
            return TicketSaveResult(movedToRepairedTab: moved, attachedCount: refs.count, statusChanged: newStatusId != nil, deferred: true)
        }
    }

    @discardableResult
    private func recordCompletedLocallyIfRepaired(detail: TicketDetail, newStatusId: Int?, userId: Int) -> Bool {
        guard let newStatusId else { return false }
        let isRep = (newStatusId == detail.repairedStatusId) ||
            detail.repairedStatusName.localizedCaseInsensitiveContains(IntraConfig.repairedStatusKeyword)
        guard isRep else { return false }
        let item = TicketItem(
            id: detail.id, name: detail.name, descriptionPreview: String(detail.description.prefix(140)),
            statusId: newStatusId, statusName: detail.repairedStatusName, priorityId: nil,
            priorityName: detail.priorityName, serviceName: detail.serviceName, creatorName: detail.creatorName,
            createdText: detail.createdText, changedText: IntraDomainLogic.formatLocalDateTime(),
            changedRaw: ISO8601DateFormatter().string(from: Date()), deadlineText: detail.deadlineText,
            isOverdue: detail.isOverdue, attachmentCount: detail.attachments.count,
            hasHadRepairedStatus: true, isLifetimeChecked: true
        )
        OfflineStore.shared.recordAppCompletedRepaired(userId: userId, ticket: item)
        return true
    }

    @discardableResult
    func syncPendingOutboxNow() async -> Int {
        guard let session = currentSession, !isSyncingOutbox, isNetworkAvailable else { return 0 }
        isSyncingOutbox = true
        defer { isSyncingOutbox = false }

        var synced = 0
        let queue = OfflineStore.shared.loadOutbox(userId: session.userId)
        for var entry in queue {
            let photos: [(data: Data, nameWithoutExt: String)] = entry.photos.compactMap { ref in
                let url = OfflineStore.shared.outboxPhotoURL(taskId: entry.taskId, fileName: ref.fileName)
                guard let d = try? Data(contentsOf: url) else { return nil }
                return (d, ref.nameWithoutExt)
            }
            var counts: [PhotoDocumentType: Int] = [:]
            for (k, v) in entry.photoCounts {
                if let docType = PhotoDocumentType(rawValue: k) { counts[docType] = v }
            }
            let comment = IntraDomainLogic.buildSubmissionComment(
                userComment: entry.userComment,
                counterValue: entry.counterValue,
                serialNumber: entry.serialNumber,
                photoCounts: counts,
                geo: entry.geoSnapshot,
                deferredRecordedAtText: entry.recordedAtText
            )
            do {
                let tokens = try await api.uploadTaskFiles(photos: photos)
                try await api.updateTask(taskId: entry.taskId, statusId: entry.newStatusId, fileTokens: tokens, comment: comment)
                OfflineStore.shared.removeOutboxEntry(userId: session.userId, taskId: entry.taskId)
                if let snap = entry.ticketSnapshot, entry.newStatusId != nil {
                    OfflineStore.shared.recordAppCompletedRepaired(userId: session.userId, ticket: snap)
                }
                synced += 1
            } catch let err as IntraApiError {
                entry.attemptCount += 1
                entry.lastError = err.localizedDescription
                OfflineStore.shared.updateOutboxEntry(entry)
                if err.isRecoverableOffline { break }
            } catch {
                entry.attemptCount += 1
                entry.lastError = error.localizedDescription
                OfflineStore.shared.updateOutboxEntry(entry)
                break
            }
        }
        tickets = mergedCachedTickets(userId: session.userId)
        refreshOutboxState()
        return synced
    }
}
