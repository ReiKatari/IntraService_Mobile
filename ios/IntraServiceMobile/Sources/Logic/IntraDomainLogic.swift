import Foundation

enum PhotoDocumentTypeLock {
    static let lockDurationMs: Int64 = 5 * 60 * 1000

    static func canChangeType(createdAtEpochMs: Int64, nowEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Bool {
        if createdAtEpochMs <= 0 { return true }
        let elapsed = max(0, nowEpochMs - createdAtEpochMs)
        return elapsed < lockDurationMs
    }

    static func remainingSeconds(createdAtEpochMs: Int64, nowEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Int64 {
        if createdAtEpochMs <= 0 { return lockDurationMs / 1000 }
        let remainingMs = max(0, lockDurationMs - (nowEpochMs - createdAtEpochMs))
        return (remainingMs + 999) / 1000
    }

    static func formatRemainingMmSs(createdAtEpochMs: Int64, nowEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> String {
        let total = remainingSeconds(createdAtEpochMs: createdAtEpochMs, nowEpochMs: nowEpochMs)
        return String(format: "%d:%02d", total / 60, total % 60)
    }

    static func detectTypeFromFileName(_ fileName: String) -> PhotoDocumentType? {
        let lower = fileName.lowercased()
        if lower.hasPrefix("avr_") || lower.contains("_avr_") || lower.contains("авр") || lower.contains("акт") {
            return .avr
        }
        if lower.hasPrefix("testlist_") || lower.hasPrefix("test_list_") || lower.contains("testlist") || lower.contains("тест") {
            return .testList
        }
        if lower.hasPrefix("configlist_") || lower.hasPrefix("config_list_") || lower.contains("configlist") || lower.contains("конфиг") {
            return .configList
        }
        return nil
    }

    static func renamePrefix(_ nameWithoutExt: String, to newType: PhotoDocumentType) -> String {
        var s = nameWithoutExt
        for prefix in ["AVR_", "TestList_", "ConfigList_", "photo_"] {
            if s.hasPrefix(prefix) {
                s = String(s.dropFirst(prefix.count))
                break
            }
        }
        let clean = s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "doc" : s
        return "\(newType.filePrefix)_\(clean)"
    }
}

struct SaveReadiness {
    let hasAvr: Bool
    let hasTestList: Bool
    let hasValidCounter: Bool
    let hasChanges: Bool
    let skipTestListAndCounter: Bool
    let requireRepaired: Bool
    let isRepairedSelected: Bool
    let hasIncompletePartRows: Bool

    init(
        hasAvr: Bool,
        hasTestList: Bool,
        hasValidCounter: Bool,
        hasChanges: Bool,
        skipTestListAndCounter: Bool = false,
        requireRepaired: Bool = false,
        isRepairedSelected: Bool = false,
        hasIncompletePartRows: Bool = false
    ) {
        self.hasAvr = hasAvr
        self.hasTestList = hasTestList
        self.hasValidCounter = hasValidCounter
        self.hasChanges = hasChanges
        self.skipTestListAndCounter = skipTestListAndCounter
        self.requireRepaired = requireRepaired
        self.isRepairedSelected = isRepairedSelected
        self.hasIncompletePartRows = hasIncompletePartRows
    }

    var isReadyToSave: Bool {
        hasChanges &&
            hasAvr &&
            (skipTestListAndCounter || (hasTestList && hasValidCounter)) &&
            (!requireRepaired || isRepairedSelected) &&
            !hasIncompletePartRows
    }

    func missingItems() -> [String] {
        var missing: [String] = []
        if requireRepaired && !isRepairedSelected { missing.append("Починил") }
        if !hasAvr { missing.append("АВР") }
        if !skipTestListAndCounter {
            if !hasTestList { missing.append("Тест-лист") }
            if !hasValidCounter { missing.append("Счётчик копий") }
        }
        if hasIncompletePartRows { missing.append("Товары (Парт-номер, УТ, Количество)") }
        return missing
    }
}

enum TaskSaveValidator {
    static func isCartridgeCategory(categories: String?, serviceName: String?, typeName: String? = nil) -> Bool {
        [categories, serviceName, typeName].contains {
            ($0 ?? "").localizedCaseInsensitiveContains("картридж")
        }
    }

    static func normalizeCounterDigits(_ raw: String) -> String {
        String(raw.filter { $0.isNumber && $0.isASCII }.prefix(9))
    }

    static func isValidCounter(_ raw: String) -> Bool {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return !clean.isEmpty && clean.count <= 9 && clean.allSatisfy { $0.isNumber && $0.isASCII }
    }

    static func evaluate(
        pendingPhotos: [PendingPhoto],
        existingAttachments: [TaskAttachment],
        counterValue: String,
        hasChanges: Bool,
        skipTestListAndCounter: Bool = false,
        requireRepaired: Bool = false,
        isRepairedSelected: Bool = false,
        hasIncompletePartRows: Bool = false
    ) -> SaveReadiness {
        let hasPendingAvr = pendingPhotos.contains { $0.documentType == .avr }
        let hasServerAvr = existingAttachments.contains {
            PhotoDocumentTypeLock.detectTypeFromFileName($0.name) == .avr
        }
        let hasPendingTest = pendingPhotos.contains { $0.documentType == .testList }
        let hasServerTest = existingAttachments.contains {
            PhotoDocumentTypeLock.detectTypeFromFileName($0.name) == .testList
        }
        return SaveReadiness(
            hasAvr: hasPendingAvr || hasServerAvr,
            hasTestList: hasPendingTest || hasServerTest,
            hasValidCounter: isValidCounter(counterValue),
            hasChanges: hasChanges,
            skipTestListAndCounter: skipTestListAndCounter,
            requireRepaired: requireRepaired,
            isRepairedSelected: isRepairedSelected,
            hasIncompletePartRows: hasIncompletePartRows
        )
    }
}

enum IntraDomainLogic {
    static func normalizeStatusName(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
            .lowercased()
    }

    static func isAllowedListStatusName(_ raw: String) -> Bool {
        IntraConfig.allowedListStatusNames.contains(normalizeStatusName(raw))
    }

    static func isDirectRepairedEligibleStatus(_ raw: String) -> Bool {
        IntraConfig.directRepairedEligibleStatusNames.contains(normalizeStatusName(raw))
    }

    static func prioritizeTransitions(_ transitions: [AvailableStatusTransition]) -> [AvailableStatusTransition] {
        func weight(_ name: String) -> Int {
            let key = normalizeStatusName(name)
            if key == "в работе" { return 0 }
            if key == "направлен си" { return 1 }
            return 2
        }
        return transitions.sorted { weight($0.name) < weight($1.name) }
    }

    static func findBestRepairedTarget(in statuses: [(id: Int, name: String)]) -> (id: Int, name: String)? {
        if let exact = statuses.first(where: {
            $0.name.trimmingCharacters(in: .whitespacesAndNewlines)
                .caseInsensitiveCompare(IntraConfig.repairedStatusName) == .orderedSame
        }) {
            return exact
        }
        return statuses.first(where: {
            $0.name.localizedCaseInsensitiveContains(IntraConfig.repairedStatusKeyword)
        })
    }

    static func enrichToStatuses(_ toStatuses: [TaskStatusSimpleViewDto], statusById: [Int: TaskStatusDto]) -> [(id: Int, name: String)] {
        toStatuses.map { item in
            let explicitName = (item.Name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !explicitName.isEmpty {
                return (item.Id, explicitName)
            }
            let catName = (statusById[item.Id]?.Name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return (item.Id, catName)
        }
    }

    static func mergeStatusCatalog(
        existing: [Int: TaskStatusDto],
        incoming: [TaskStatusDto]
    ) -> [Int: TaskStatusDto] {
        var next = existing
        for st in incoming {
            let trimmedName = st.Name.trimmingCharacters(in: .whitespacesAndNewlines)
            if let prev = next[st.Id] {
                next[st.Id] = TaskStatusDto(
                    Id: st.Id,
                    Name: trimmedName.isEmpty ? prev.Name : trimmedName,
                    IsInitial: (prev.IsInitial == true || st.IsInitial == true) ? true : (st.IsInitial ?? prev.IsInitial),
                    IsCommentRequired: (prev.IsCommentRequired == true || st.IsCommentRequired == true) ? true : (st.IsCommentRequired ?? prev.IsCommentRequired),
                    IsFinal: (prev.IsFinal == true || st.IsFinal == true) ? true : (st.IsFinal ?? prev.IsFinal),
                    IsFixed: (prev.IsFixed == true || st.IsFixed == true) ? true : (st.IsFixed ?? prev.IsFixed)
                )
            } else {
                next[st.Id] = TaskStatusDto(
                    Id: st.Id,
                    Name: trimmedName,
                    IsInitial: st.IsInitial,
                    IsCommentRequired: st.IsCommentRequired,
                    IsFinal: st.IsFinal,
                    IsFixed: st.IsFixed
                )
            }
        }
        return next
    }

    static func decodeStatusesFlexible(data: Data, decoder: JSONDecoder = JSONDecoder()) -> [TaskStatusDto] {
        if let arr = try? decoder.decode([TaskStatusDto].self, from: data) {
            return arr
        }
        guard let rawObj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return []
        }
        for targetKey in ["TaskStatuses", "Statuses", "Items", "Data"] {
            if let match = rawObj.first(where: { $0.key.caseInsensitiveCompare(targetKey) == .orderedSame })?.value as? [[String: Any]],
               let subData = try? JSONSerialization.data(withJSONObject: match),
               let arr = try? decoder.decode([TaskStatusDto].self, from: subData) {
                return arr
            }
        }
        return []
    }

    static func isVpnBlockedHttpResponse(statusCode: Int, contentType: String?, vpnActive: Bool) -> Bool {
        guard vpnActive else { return false }
        if [451, 502, 503, 504].contains(statusCode) || (520...526).contains(statusCode) {
            return true
        }
        if statusCode == 403, let ct = contentType?.lowercased(), ct.contains("text/html") {
            return true
        }
        return false
    }

    static func buildBasicAuthHeader(login: String, password: String) -> String {
        let data = Data("\(login):\(password)".utf8)
        return "Basic \(data.base64EncodedString())"
    }

    static func groupThousands(_ digits: String) -> String {
        let clean = digits.filter { $0.isASCII && $0.isNumber }
        guard !clean.isEmpty else { return "" }
        var out = ""
        for (idx, ch) in clean.reversed().enumerated() {
            if idx > 0 && idx % 3 == 0 {
                out.append(" ")
            }
            out.append(ch)
        }
        return String(out.reversed())
    }

    static func stripHtmlToText(_ raw: String) -> String {
        guard !raw.isEmpty else { return "" }
        var s = raw
        s = s.replacingOccurrences(of: "<br\\s*/?>", with: "\n", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: "</(p|div|li|tr)>", with: "\n", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: "<[^>]+>", with: " ", options: .regularExpression)
        s = s.replacingOccurrences(of: "&nbsp;", with: " ")
        s = s.replacingOccurrences(of: "&quot;", with: "\"")
        s = s.replacingOccurrences(of: "&amp;", with: "&")
        s = s.replacingOccurrences(of: "&lt;", with: "<")
        s = s.replacingOccurrences(of: "&gt;", with: ">")
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func formatApiDateTime(_ raw: String?) -> String {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return "" }
        if let rx = try? NSRegularExpression(pattern: "^(\\d{4})-(\\d{2})-(\\d{2})(?:[T\\s](\\d{2}):(\\d{2}))?"),
           let match = rx.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)) {
            let y = (raw as NSString).substring(with: match.range(at: 1))
            let m = (raw as NSString).substring(with: match.range(at: 2))
            let d = (raw as NSString).substring(with: match.range(at: 3))
            if match.range(at: 4).location != NSNotFound && match.range(at: 5).location != NSNotFound {
                let hh = (raw as NSString).substring(with: match.range(at: 4))
                let mm = (raw as NSString).substring(with: match.range(at: 5))
                return "\(d).\(m).\(y) \(hh):\(mm)"
            }
            return "\(d).\(m).\(y)"
        }
        return raw
    }

    static func formatLocalDateTime(_ date: Date = Date()) -> String {
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "ru_RU")
        fmt.dateFormat = "dd.MM.yyyy HH:mm"
        return fmt.string(from: date)
    }

    static func parseApiDate(_ raw: String?) -> Date? {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty else {
            return nil
        }
        let iso1 = ISO8601DateFormatter()
        iso1.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = iso1.date(from: clean) { return d }
        let iso2 = ISO8601DateFormatter()
        iso2.formatOptions = [.withInternetDateTime]
        if let d = iso2.date(from: clean) { return d }

        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        for pattern in ["yyyy-MM-dd'T'HH:mm:ss.SSS", "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd HH:mm", "dd.MM.yyyy HH:mm"] {
            fmt.dateFormat = pattern
            if let d = fmt.date(from: clean) { return d }
        }
        for dateOnly in ["yyyy-MM-dd", "dd.MM.yyyy"] {
            fmt.dateFormat = dateOnly
            if let d = fmt.date(from: clean) {
                return Calendar.current.date(bySettingHour: 23, minute: 59, second: 0, of: d) ?? d
            }
        }
        return nil
    }

    static func isOverdueDate(_ raw: String?, now: Date = Date()) -> Bool {
        guard let d = parseApiDate(raw) else { return false }
        return d < now
    }

    static func isRejectedStatusName(_ statusName: String?) -> Bool {
        let norm = normalizeStatusName(statusName ?? "")
        return norm.contains("отклон") || norm.contains("отмен")
    }

    static func findDocumentRequiredStatusIds(_ statuses: [TaskStatusDto]) -> [Int] {
        statuses.filter {
            normalizeStatusName($0.Name).contains("документ")
        }.map(\.Id)
    }

    static func findClosedStatusIds(_ statuses: [TaskStatusDto]) -> [Int] {
        statuses.filter {
            let norm = normalizeStatusName($0.Name)
            return ($0.IsFinal == true || norm.contains("закрыт")) && !isRejectedStatusName($0.Name)
        }.map(\.Id)
    }

    static func findRejectedStatusIds(_ statuses: [TaskStatusDto]) -> [Int] {
        statuses.filter {
            isRejectedStatusName($0.Name)
        }.map(\.Id)
    }

    static func extractFileTokensFromRaw(_ rawBody: String) -> String {
        let trimmed = rawBody.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if let data = trimmed.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) {
            let extracted = extractTokensFromJsonObject(obj)
            if !extracted.isEmpty { return extracted }
        }
        if let rx = try? NSRegularExpression(pattern: "<FileTokens>([\\s\\S]*?)</FileTokens>", options: .caseInsensitive),
           let match = rx.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)) {
            return (trimmed as NSString).substring(with: match.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return ""
    }

    private static func extractTokensFromJsonObject(_ obj: Any) -> String {
        if let s = obj as? String {
            return s.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let arr = obj as? [Any] {
            return arr.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .joined(separator: ",")
        }
        if let dict = obj as? [String: Any] {
            if let direct = dict["FileTokens"] ?? dict["fileTokens"] ?? dict.first(where: { $0.key.lowercased() == "filetokens" })?.value {
                return extractTokensFromJsonObject(direct)
            }
        }
        return ""
    }

    static func isValidAddressCandidate(_ raw: String) -> Bool {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.count < 6 { return false }
        let lower = s.lowercased()
        if ["null", "none", "не указан", "-"].contains(lower) { return false }
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") { return false }
        return s.rangeOfCharacter(from: .letters) != nil
    }

    static func extractTicketAddress(rawTaskAddress: String = "", description: String, title: String) -> String {
        if isValidAddressCandidate(rawTaskAddress) {
            return rawTaskAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let lines = description
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let labelRx = try? NSRegularExpression(
            pattern: "^(?:адрес(?:\\s+объекта|\\s+доставки|\\s+точки)?|местоположение|объект)\\s*[:\\-]\\s*(.+)$",
            options: .caseInsensitive
        )
        for line in lines {
            if let rx = labelRx,
               let m = rx.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)) {
                let candidate = (line as NSString).substring(with: m.range(at: 1))
                if isValidAddressCandidate(candidate) {
                    return candidate.trimmingCharacters(in: .whitespacesAndNewlines)
                }
            }
        }
        let streetMarkers = ["г.", "город", "ул.", "улица", "пр-т", "проспект", "пер.", "переулок", "ш.", "шоссе", "д.", "дом"]
        for line in lines {
            if streetMarkers.contains(where: { line.localizedCaseInsensitiveContains($0) }) && isValidAddressCandidate(line) {
                return line
            }
        }
        if isValidAddressCandidate(title) && streetMarkers.contains(where: { title.localizedCaseInsensitiveContains($0) }) {
            return title.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return ""
    }

    static func parseAttachments(fileIdsRaw: String?, fileNamesRaw: String?, filesRaw: String?, baseUrl: String = IntraConfig.fixedBaseURL) -> [TaskAttachment] {
        guard let rawIds = fileIdsRaw?.trimmingCharacters(in: .whitespacesAndNewlines), !rawIds.isEmpty else {
            return []
        }
        let sep = rawIds.contains("||") ? "||" : ","
        let ids = rawIds.components(separatedBy: sep).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let rawNames = (fileNamesRaw ?? filesRaw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let names = rawNames.isEmpty ? [] : rawNames.components(separatedBy: rawNames.contains("||") ? "||" : ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        let cleanBase = baseUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return ids.enumerated().map { idx, fid in
            let name = (idx < names.count && !names[idx].isEmpty) ? names[idx] : "Файл #\(fid)"
            let lower = name.lowercased()
            let isImg = [".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"].contains(where: { lower.hasSuffix($0) })
            return TaskAttachment(
                id: fid,
                name: name,
                isImage: isImg,
                url: "\(cleanBase)/api/taskfile/\(fid)"
            )
        }
    }

    static func buildSubmissionComment(
        userComment: String,
        counterValue: String,
        colorCounterValue: String = "",
        serialNumber: String,
        photoCounts: [PhotoDocumentType: Int],
        geo: GeoAddressSnapshot?,
        deferredRecordedAtText: String? = nil,
        noAccess: Bool = false
    ) -> String? {
        var sections: [String] = []
        let trimmed = userComment.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            sections.append(trimmed)
        }
        if noAccess && !trimmed.contains("Нет доступа") {
            sections.append("Примечание: Нет доступа к оборудованию (тест-лист и счётчик не приложены)")
        }
        let cleanCounter = TaskSaveValidator.normalizeCounterDigits(counterValue)
        let cleanColor = TaskSaveValidator.normalizeCounterDigits(colorCounterValue)
        if !cleanCounter.isEmpty && !cleanColor.isEmpty {
            if !trimmed.contains("Счётчик копий (чёрно-белый):") {
                sections.append("Счётчик копий (чёрно-белый): \(groupThousands(cleanCounter))")
            }
            if !trimmed.contains("Счётчик копий (цветной):") {
                sections.append("Счётчик копий (цветной): \(groupThousands(cleanColor))")
            }
        } else if !cleanCounter.isEmpty {
            if !trimmed.contains("Счётчик копий (АВР):") {
                sections.append("Счётчик копий (АВР): \(groupThousands(cleanCounter))")
            }
        } else if !cleanColor.isEmpty {
            if !trimmed.contains("Счётчик копий (цветной):") {
                sections.append("Счётчик копий (цветной): \(groupThousands(cleanColor))")
            }
        }
        let cleanSerial = serialNumber.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanSerial.isEmpty && !trimmed.contains("Серийный номер (АВР):") {
            sections.append("Серийный номер (АВР): \(cleanSerial)")
        }
        var docParts: [String] = []
        if let n = photoCounts[.avr], n > 0 { docParts.append("АВР (\(n))") }
        if let n = photoCounts[.testList], n > 0 { docParts.append("Тест-лист (\(n))") }
        if let n = photoCounts[.configList], n > 0 { docParts.append("Лист конфигурации (\(n))") }
        if !docParts.isEmpty && !trimmed.contains("Документы:") {
            sections.append("Документы: \(docParts.joined(separator: ", "))")
        }
        if let geo, !trimmed.contains("Геолокация:") {
            let summary = geo.formatSummaryForComment()
            if !summary.isEmpty { sections.append(summary) }
        }
        var body = sections.joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
        if let deferredRecordedAtText, !deferredRecordedAtText.isEmpty {
            let suffix = "[Отложенная отправка: попытка от \(deferredRecordedAtText)]"
            body = body.isEmpty ? suffix : "\(body)\n\n\(suffix)"
        }
        return body.isEmpty ? nil : body
    }

    static func formatDetailedApiError(
        status: Int,
        rawBody: String,
        stage: String = "",
        sentKeys: [String] = []
    ) -> String {
        let genericBoilerplate: Set<String> = [
            "произошла одна или несколько ошибок.",
            "произошла одна или несколько ошибок",
            "an error has occurred.",
            "an error has occurred",
            "one or more errors occurred."
        ]
        var specific: [String] = []
        var fallbackGeneric: [String] = []

        func pushMsg(_ raw: String?) {
            guard let raw else { return }
            let clean = raw.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty else { return }
            if genericBoilerplate.contains(clean.lowercased()) {
                if !fallbackGeneric.contains(clean) { fallbackGeneric.append(clean) }
                return
            }
            if !specific.contains(clean) { specific.append(clean) }
        }

        func walkNode(_ node: Any?, depth: Int = 0) {
            guard depth <= 5 else { return }
            if let s = node as? String {
                pushMsg(s)
                return
            }
            if let arr = node as? [Any] {
                for item in arr { walkNode(item, depth: depth + 1) }
                return
            }
            guard let dict = node as? [String: Any] else { return }
            pushMsg(dict["Message"] as? String)
            pushMsg(dict["MessageDetail"] as? String)
            pushMsg(dict["ExceptionMessage"] as? String)
            pushMsg(dict["error_description"] as? String)
            pushMsg(dict["detail"] as? String)
            if let title = dict["title"] as? String, title != (dict["Message"] as? String) {
                pushMsg(title)
            }
            if let modelState = dict["ModelState"] as? [String: Any] {
                for (k, v) in modelState {
                    if let arr = v as? [Any] {
                        for item in arr {
                            let s = String(describing: item).trimmingCharacters(in: .whitespacesAndNewlines)
                            if !s.isEmpty { pushMsg(k.isEmpty ? s : "\(k): \(s)") }
                        }
                    } else {
                        let s = String(describing: v).trimmingCharacters(in: .whitespacesAndNewlines)
                        if !s.isEmpty { pushMsg(k.isEmpty ? s : "\(k): \(s)") }
                    }
                }
            }
            if let errors = dict["Errors"] as? [Any] {
                for item in errors { walkNode(item, depth: depth + 1) }
            } else if let errorsMap = dict["Errors"] as? [String: Any] {
                for (k, v) in errorsMap {
                    let s = String(describing: v).trimmingCharacters(in: .whitespacesAndNewlines)
                    if !s.isEmpty { pushMsg(k.isEmpty ? s : "\(k): \(s)") }
                }
            }
            if let inner = dict["InnerException"] {
                walkNode(inner, depth: depth + 1)
            }
            if let inners = dict["InnerExceptions"] as? [Any] {
                for inner in inners { walkNode(inner, depth: depth + 1) }
            }
        }

        let trimmed = rawBody.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            if let data = trimmed.data(using: .utf8),
               let parsed = try? JSONSerialization.jsonObject(with: data) {
                walkNode(parsed, depth: 0)
            } else {
                let stripped = stripHtmlToText(trimmed)
                if !stripped.isEmpty {
                    pushMsg(String(stripped.prefix(400)))
                }
            }
        }

        var lines: [String] = []
        let header = status > 0 ? "Ошибка сервера (HTTP \(status))" : "Ошибка запроса"
        let chosen = !specific.isEmpty ? specific : fallbackGeneric
        if let first = chosen.first {
            lines.append("\(header): \(first)")
            for extra in chosen.dropFirst().prefix(4) {
                lines.append("Детали: \(extra)")
            }
        } else {
            lines.append(header)
        }
        var metaParts: [String] = []
        if !stage.isEmpty { metaParts.append("этап: \(stage)") }
        if !sentKeys.isEmpty { metaParts.append("поля: \(sentKeys.joined(separator: ", "))") }
        if !metaParts.isEmpty {
            lines.append("[\(metaParts.joined(separator: " | "))]")
        }
        return lines.joined(separator: "\n")
    }

    static func buildPhotoNameWithoutExt(docType: PhotoDocumentType, taskId: Int, index: Int, date: Date = Date()) -> String {
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.dateFormat = "yyyyMMdd_HHmmss"
        return "\(docType.filePrefix)_task\(taskId)_\(fmt.string(from: date))_\(index)"
    }

    static func mergeActiveWithAppCompletedRepaired(
        activeTickets: [TicketItem],
        appCompletedRepaired: [TicketItem]
    ) -> [TicketItem] {
        let byId = Dictionary(uniqueKeysWithValues: appCompletedRepaired.map { ($0.id, $0) })
        var seen = Set<Int>()
        var merged: [TicketItem] = []

        for t in activeTickets {
            seen.insert(t.id)
            if byId[t.id] != nil {
                merged.append(TicketItem(
                    id: t.id, name: t.name, descriptionPreview: t.descriptionPreview,
                    statusId: t.statusId, statusName: t.statusName, priorityId: t.priorityId,
                    priorityName: t.priorityName, serviceName: t.serviceName, creatorName: t.creatorName,
                    createdText: t.createdText, changedText: t.changedText, changedRaw: t.changedRaw,
                    deadlineText: t.deadlineText, deadlineRaw: t.deadlineRaw,
                    isOverdue: t.isOverdue, attachmentCount: t.attachmentCount,
                    hasHadRepairedStatus: true, isLifetimeChecked: true,
                    executors: t.executors, descriptionFull: t.descriptionFull, creatorPhone: t.creatorPhone,
                    categories: t.categories, typeName: t.typeName,
                    isClosed: t.isClosed, hasAvrAttached: t.hasAvrAttached, isObserverTicket: t.isObserverTicket
                ))
            } else {
                merged.append(t)
            }
        }
        for t in appCompletedRepaired where !seen.contains(t.id) {
            merged.append(TicketItem(
                id: t.id, name: t.name, descriptionPreview: t.descriptionPreview,
                statusId: t.statusId, statusName: t.statusName, priorityId: t.priorityId,
                priorityName: t.priorityName, serviceName: t.serviceName, creatorName: t.creatorName,
                createdText: t.createdText, changedText: t.changedText, changedRaw: t.changedRaw,
                deadlineText: t.deadlineText, deadlineRaw: t.deadlineRaw,
                isOverdue: t.isOverdue, attachmentCount: t.attachmentCount,
                hasHadRepairedStatus: true, isLifetimeChecked: true,
                executors: t.executors, descriptionFull: t.descriptionFull, creatorPhone: t.creatorPhone,
                categories: t.categories, typeName: t.typeName,
                isClosed: t.isClosed, hasAvrAttached: t.hasAvrAttached, isObserverTicket: t.isObserverTicket
            ))
        }
        return merged
    }
}

enum DeadlineUrgencyDetector {
    static func parseDeadlineDate(ticket: TicketItem) -> Date? {
        if let d = IntraDomainLogic.parseApiDate(ticket.deadlineRaw) {
            return d
        }
        return IntraDomainLogic.parseApiDate(ticket.deadlineText)
    }

    static func deadlineAlertKey(_ ticket: TicketItem) -> String {
        let dl = ticket.deadlineRaw.isEmpty ? ticket.deadlineText : ticket.deadlineRaw
        return "\(ticket.id)|\(dl)"
    }

    static func findNewTickets(previousSeenIds: Set<Int>, currentTickets: [TicketItem]) -> [TicketItem] {
        currentTickets.filter { t in
            !t.hasHadRepairedStatus && !t.isClosed && !t.isObserverTicket && !previousSeenIds.contains(t.id)
        }
    }

    static func findUrgentDeadlines(
        tickets: [TicketItem],
        now: Date = Date(),
        alreadyAlertedKeys: Set<String>,
        thresholdMinutes: Int = 60
    ) -> [(ticket: TicketItem, minutesLeft: Int)] {
        var result: [(ticket: TicketItem, minutesLeft: Int)] = []
        for t in tickets {
            if t.hasHadRepairedStatus || t.isClosed || t.isObserverTicket { continue }
            let key = deadlineAlertKey(t)
            if alreadyAlertedKeys.contains(key) { continue }
            guard let dl = parseDeadlineDate(ticket: t) else { continue }
            let diffSeconds = dl.timeIntervalSince(now)
            let mins = Int(ceil(diffSeconds / 60.0))
            if mins >= 0 && mins <= thresholdMinutes {
                result.append((ticket: t, minutesLeft: mins))
            }
        }
        return result.sorted { $0.minutesLeft < $1.minutesLeft }
    }
}
