import Foundation

enum IntraCustomFieldsLogic {
    private static let nonPersonWords: Set<String> = [
        "склад", "мед", "банк", "промсвязьбанк", "согаз", "русгидро",
        "оборудование", "аренда", "аренду", "для", "сдачи", "офис",
        "центр", "центральный", "филиал", "отдел", "сервис", "климат",
        "москва", "самара", "краснодар", "хакасия", "екатеринбург",
        "оренбург", "сыктывкар", "ростов", "казань", "новосибирск",
        "пермь", "уфа", "воронеж", "волгоград", "тюмень", "омск",
        "челябинск", "красноярск", "иркутск", "сочи", "тула", "рязань",
        "тверь", "ярославль", "киржач", "нижний", "новгород",
        "петербург", "санкт", "спб", "мск", "рф", "россия",
        "регион", "город", "область", "край", "республика",
        "резерв", "общий", "основной", "транзит", "возврат",
        "брак", "зип", "картридж", "картриджи", "ремонт",
        "подмена", "подменный", "тест", "тестовый", "тестовая"
    ]

    static func normalizeName(_ raw: String?) -> String {
        (raw ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "ё", with: "е")
            .replacingOccurrences(of: "Ё", with: "Е")
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
            .lowercased()
    }

    static func matchesTicketSearch(_ t: TicketItem, query: String) -> Bool {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return true }
        return String(t.id).contains(q) ||
            t.name.lowercased().contains(q) ||
            t.serviceName.lowercased().contains(q) ||
            t.categories.lowercased().contains(q) ||
            t.creatorName.lowercased().contains(q) ||
            t.statusName.lowercased().contains(q) ||
            t.descriptionPreview.lowercased().contains(q) ||
            t.executors.lowercased().contains(q)
    }

    static func computeUnifiedBucketsAndSearch(
        buckets: [TicketTab: [TicketItem]],
        selectedTab: TicketTab,
        searchQuery: String,
        searchScopedToTab: Bool
    ) -> (counts: [TicketTab: Int], selectedTabMatchCount: Int, totalSearchMatches: Int, visible: [TicketItem]) {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var counts: [TicketTab: Int] = [:]
        var matchedByTab: [TicketTab: [TicketItem]] = [:]

        for tab in TicketTab.allCases {
            let list = buckets[tab] ?? []
            let matched = q.isEmpty ? list : list.filter { matchesTicketSearch($0, query: q) }
            matchedByTab[tab] = matched
            counts[tab] = q.isEmpty ? list.count : matched.count
        }

        let selectedList = matchedByTab[selectedTab] ?? []
        if q.isEmpty {
            return (counts, selectedList.count, selectedList.count, selectedList)
        }

        var seen = Set<Int>()
        var allMatched: [TicketItem] = []
        for item in selectedList where seen.insert(item.id).inserted {
            allMatched.append(item)
        }
        for tab in TicketTab.allCases where tab != selectedTab {
            for item in (matchedByTab[tab] ?? []) where seen.insert(item.id).inserted {
                allMatched.append(item)
            }
        }
        return (counts, selectedList.count, allMatched.count, searchScopedToTab ? selectedList : allMatched)
    }

    static func resolveTabForFilter(
        filter: TicketFilter,
        currentTabIsDone: Bool,
        observerOpenCount: Int? = nil,
        observerDoneCount: Int? = nil
    ) -> Bool {
        switch filter {
        case .closed:
            return true
        case .requiresDocument:
            return false
        case .all:
            return currentTabIsDone
        case .observer:
            if let open = observerOpenCount, let done = observerDoneCount {
                if currentTabIsDone && done == 0 && open > 0 { return false }
                if !currentTabIsDone && open == 0 && done > 0 { return true }
            }
            return currentTabIsDone
        }
    }

    static func isWithinLast30Days(
        rawDate: String?,
        formattedDate: String? = nil,
        now: Date = Date()
    ) -> Bool {
        let r = (rawDate ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let f = (formattedDate ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if r.isEmpty && f.isEmpty { return true }
        guard let d = IntraDomainLogic.parseApiDate(r) ?? IntraDomainLogic.parseApiDate(f) else {
            return true
        }
        let minDate = now.addingTimeInterval(-30 * 24 * 3600)
        let maxDate = now.addingTimeInterval(24 * 3600)
        return d >= minDate && d <= maxDate
    }

    static func thirtyDaysAgoIsoDate(now: Date = Date()) -> String {
        let target = now.addingTimeInterval(-30 * 24 * 3600)
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.dateFormat = "yyyy-MM-dd"
        return fmt.string(from: target)
    }

    static func parseTaskTypeFields(rootJson: [String: Any]) -> [TaskTypeFieldDef] {
        let taskType = rootJson["TaskType"] as? [String: Any]
            ?? rootJson["taskType"] as? [String: Any]
            ?? rootJson
        let rawFields = taskType["TaskTypeFields"] as? [[String: Any]]
            ?? rootJson["TaskTypeFields"] as? [[String: Any]]
            ?? rootJson["Data"] as? [[String: Any]]
            ?? []
        return rawFields.compactMap { obj -> TaskTypeFieldDef? in
            guard let id = anyToInt(obj["Id"]) else { return nil }
            let name = (obj["Name"] as? String) ?? ""
            let fieldTypeId = anyToInt(obj["FieldTypeId"]) ?? 1
            let isRequired = (obj["IsRequired"] as? Bool) ?? false
            let defaultVal = (obj["DefaultValue"] as? String) ?? ""
            let rights = anyToInt(obj["Rights"]) ?? 0
            let rawCombo = obj["TaskTypeComboBoxes"] as? [[String: Any]] ?? []
            let opts = rawCombo.compactMap { c -> TaskTypeComboBoxOption? in
                guard let oid = anyToInt(c["Id"]),
                      let oName = (c["Name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !oName.isEmpty else { return nil }
                return TaskTypeComboBoxOption(
                    id: oid,
                    name: oName,
                    parentId: anyToInt(c["ParentId"]),
                    path: (c["Path"] as? String) ?? ""
                )
            }
            return TaskTypeFieldDef(
                id: id,
                name: name,
                fieldTypeId: fieldTypeId,
                isRequired: isRequired,
                defaultValue: defaultVal,
                rights: rights,
                options: opts
            )
        }
    }

    static func extractCustomFieldValues(rootJson: [String: Any]) -> [Int: String] {
        let taskObj = (rootJson["Task"] as? [String: Any]) ?? rootJson
        var result: [Int: String] = [:]

        if let dataXml = taskObj["Data"] as? String, !dataXml.isEmpty,
           let rx = try? NSRegularExpression(pattern: "<field\\s+id=\"(\\d+)\"\\s*>([\\s\\S]*?)</field>", options: .caseInsensitive) {
            let matches = rx.matches(in: dataXml, range: NSRange(dataXml.startIndex..., in: dataXml))
            for m in matches {
                let idStr = (dataXml as NSString).substring(with: m.range(at: 1))
                let rawVal = (dataXml as NSString).substring(with: m.range(at: 2))
                if let fid = Int(idStr) {
                    let clean = decodeBasicXml(rawVal).trimmingCharacters(in: .whitespacesAndNewlines)
                    if !clean.isEmpty { result[fid] = clean }
                }
            }
        }

        if let rx = try? NSRegularExpression(pattern: "^Field(\\d+)$", options: .caseInsensitive) {
            for (k, v) in taskObj {
                if let m = rx.firstMatch(in: k, range: NSRange(k.startIndex..., in: k)),
                   let fid = Int((k as NSString).substring(with: m.range(at: 1))),
                   !(v is NSNull) {
                    let s = String(describing: v).trimmingCharacters(in: .whitespacesAndNewlines)
                    if !s.isEmpty && s.lowercased() != "<null>" {
                        result[fid] = s
                    }
                }
            }
        }
        return result
    }

    static func resolveCustomFieldsMeta(
        typeId: Int?,
        serviceId: Int?,
        typeName: String?,
        fieldDefs: [TaskTypeFieldDef],
        fieldValues: [Int: String]
    ) -> TicketCustomFieldsMeta {
        let warehouseField = fieldDefs.first {
            let n = normalizeName($0.name)
            return n == "инженер отс" || n.contains("инженер отс")
        } ?? fieldDefs.first {
            $0.fieldTypeId == 5 && normalizeName($0.name).contains("склад")
        }

        let partField = fieldDefs.first {
            let n = normalizeName($0.name)
            return n.contains("парт-номер") || n.contains("партномер") || n.contains("артикул")
        }

        let utField = fieldDefs.first { f in
            if f.id == warehouseField?.id { return false }
            let n = normalizeName(f.name)
            if n.contains("статус") { return false }
            return n == "ут" || n.hasPrefix("ут ") || n.hasSuffix(" ут") ||
                n.contains("код ут") || n.contains("номер ут") || n.contains("(ут)")
        }

        let qtyField = fieldDefs.first {
            let n = normalizeName($0.name)
            return n.contains("количество") || n.contains("кол-во") || n.contains("кол.")
        }

        let combinedField = fieldDefs.first {
            normalizeName($0.name).contains("товары")
        }

        func isCounterCandidate(_ f: TaskTypeFieldDef) -> Bool {
            let n = normalizeName(f.name)
            if n.contains("дата") || n.contains("время") || n.contains("фото") || n.contains("комментар") {
                return false
            }
            return n.contains("счётчик") || n.contains("счетчик") || n.contains("counter") ||
                n.contains("пробег") || n.contains("отпечат") || n.contains("копий")
        }
        let colorCounterField = fieldDefs.first { f in
            guard isCounterCandidate(f) else { return false }
            let n = normalizeName(f.name)
            return n.contains("цвет") || n.contains("color")
        }
        let bwCounterField = fieldDefs.first { f in
            guard isCounterCandidate(f) else { return false }
            if let cc = colorCounterField, f.id == cc.id { return false }
            let n = normalizeName(f.name)
            return n.contains("ч/б") || n.contains("чб") || n.contains("черно") || n.contains("чёрно") || n.contains("моно")
        } ?? fieldDefs.first { f in
            isCounterCandidate(f) && f.id != colorCounterField?.id
        }

        return TicketCustomFieldsMeta(
            typeId: typeId,
            serviceId: serviceId,
            typeName: typeName ?? "",
            partNumberField: partField,
            utField: utField,
            quantityField: qtyField,
            combinedItemsField: combinedField,
            warehouseField: warehouseField,
            bwCounterField: bwCounterField,
            colorCounterField: colorCounterField,
            initialFieldValues: fieldValues
        )
    }

    static func parsePartRowsFromFields(meta: TicketCustomFieldsMeta) -> [TicketPartItemRow] {
        func splitRaw(_ raw: String?) -> [String] {
            let t = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if t.isEmpty { return [] }
            let sep: Character = t.contains("\n") ? "\n" : ";"
            return t.split(separator: sep, omittingEmptySubsequences: false)
                .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
        }
        let pList = meta.partNumberField.map { splitRaw(meta.initialFieldValues[$0.id]) } ?? []
        let uList = meta.utField.map { splitRaw(meta.initialFieldValues[$0.id]) } ?? []
        let qList = meta.quantityField.map { splitRaw(meta.initialFieldValues[$0.id]) } ?? []
        let count = max(pList.count, max(uList.count, qList.count))
        if count == 0 {
            return [TicketPartItemRow()]
        }
        return (0..<count).map { idx in
            TicketPartItemRow(
                partNumber: idx < pList.count ? pList[idx] : "",
                ut: idx < uList.count ? uList[idx] : "",
                quantity: idx < qList.count ? qList[idx] : ""
            )
        }
    }

    static func extractEngineerNameParts(_ displayName: String?) -> (String, String)? {
        let cleaned = (displayName ?? "")
            .replacingOccurrences(of: "ё", with: "е")
            .replacingOccurrences(of: "Ё", with: "Е")
            .replacingOccurrences(of: "[^А-Яа-яA-Za-z\\s-]", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let tokens = cleaned.components(separatedBy: .whitespacesAndNewlines).filter { $0.count >= 2 }
        guard tokens.count >= 2 else { return nil }
        return (tokens[0].lowercased(), tokens[1].lowercased())
    }

    static func matchesEngineerWarehouse(_ warehouseName: String, engineerDisplayName: String?) -> Bool {
        guard let parts = extractEngineerNameParts(engineerDisplayName) else { return false }
        let norm = warehouseName
            .replacingOccurrences(of: "ё", with: "е")
            .replacingOccurrences(of: "Ё", with: "Е")
            .lowercased()
        let tokens = Set(norm.components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty })
        return tokens.contains(parts.0) && tokens.contains(parts.1)
    }

    static func hasPersonFullNamePrefix(_ warehouseName: String) -> Bool {
        var prefix = warehouseName.trimmingCharacters(in: .whitespacesAndNewlines)
        if let idx = prefix.firstIndex(of: "(") {
            prefix = String(prefix[..<idx])
        }
        if let range = prefix.range(of: " - ") {
            prefix = String(prefix[..<range.lowerBound])
        }
        if let idx = prefix.firstIndex(of: ",") {
            prefix = String(prefix[..<idx])
        }
        prefix = prefix.replacingOccurrences(of: "\\s+УТ\\d+.*$", with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if prefix.isEmpty || prefix.contains("-") { return false }
        let tokens = prefix.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }
        guard (2...3).contains(tokens.count) else { return false }
        guard let titleRx = try? NSRegularExpression(pattern: "^[А-ЯЁ][а-яё]{1,}$") else { return false }
        for tok in tokens {
            let range = NSRange(tok.startIndex..., in: tok)
            if titleRx.firstMatch(in: tok, range: range) == nil {
                return false
            }
            let normTok = tok.replacingOccurrences(of: "ё", with: "е").replacingOccurrences(of: "Ё", with: "Е").lowercased()
            if nonPersonWords.contains(normTok) {
                return false
            }
        }
        return true
    }

    static func resolveWarehouseSelection(
        warehouseField: TaskTypeFieldDef?,
        currentRawValue: String?,
        engineerDisplayName: String?,
        otherWarehouse: Bool,
        previousSelection: TaskTypeComboBoxOption? = nil,
        manualOverride: Bool = false
    ) -> WarehouseSelectionState {
        let allOptions = warehouseField?.options ?? []
        if allOptions.isEmpty { return WarehouseSelectionState() }

        let personalMatches = allOptions.filter { matchesEngineerWarehouse($0.name, engineerDisplayName: engineerDisplayName) }
        let generalOptions = allOptions.filter { !hasPersonFullNamePrefix($0.name) }

        let effectiveRaw = (currentRawValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let savedMatch: TaskTypeComboBoxOption? = effectiveRaw.isEmpty ? nil : allOptions.first {
            String($0.id) == effectiveRaw || $0.name.caseInsensitiveCompare(effectiveRaw) == .orderedSame
        }

        let baseFiltered = !personalMatches.isEmpty ? personalMatches : (generalOptions.isEmpty ? allOptions : generalOptions)
        let needUnlock = otherWarehouse || (savedMatch != nil && !baseFiltered.contains(where: { $0.id == savedMatch?.id }))
        let visibleOptions = needUnlock ? allOptions : baseFiltered

        let selected: TaskTypeComboBoxOption?
        var autoSelected = false
        if manualOverride, let prev = previousSelection {
            selected = allOptions.first { $0.id == prev.id } ?? prev
        } else if manualOverride {
            selected = nil
        } else if let saved = savedMatch {
            selected = saved
        } else if !needUnlock && personalMatches.count == 1 {
            selected = personalMatches[0]
            autoSelected = true
        } else {
            selected = nil
        }

        return WarehouseSelectionState(
            visibleOptions: visibleOptions,
            selectedOption: selected,
            autoSelected: autoSelected,
            usingGeneralFallback: personalMatches.isEmpty && !needUnlock,
            shouldEnableOtherWarehouse: needUnlock
        )
    }

    static func buildCustomFieldsUpdatePayload(
        meta: TicketCustomFieldsMeta,
        partRows: [TicketPartItemRow],
        warehouseOption: TaskTypeComboBoxOption?,
        includeWarehouse: Bool,
        counterValue: String = "",
        colorCounterValue: String = ""
    ) -> CustomFieldsPayloadResult {
        var fieldMap: [String: String] = [:]
        var nameFallbacks: [String: String] = [:]
        var numericKeys: Set<String> = []
        var commentLines: [String] = []
        var humanLines: [String] = []

        let nonEmptyRows = partRows.filter { $0.isCompleteRow }
        if !nonEmptyRows.isEmpty {
            let pVals = nonEmptyRows.map { $0.partNumber.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            let uVals = nonEmptyRows.map { $0.ut.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            let qVals = nonEmptyRows.map { $0.quantity.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }

            func join(_ field: TaskTypeFieldDef, _ values: [String], sumIfNum: Bool = false) -> String {
                if sumIfNum && field.fieldTypeId == 2 {
                    let s = values.compactMap(Int.init).reduce(0, +)
                    return s > 0 ? String(s) : (values.first ?? "")
                }
                return values.joined(separator: field.fieldTypeId == 7 ? "\n" : "; ")
            }

            if !pVals.isEmpty, let pf = meta.partNumberField {
                fieldMap["Field\(pf.id)"] = join(pf, pVals)
            }
            if !uVals.isEmpty, let uf = meta.utField {
                fieldMap["Field\(uf.id)"] = join(uf, uVals)
            }
            if !qVals.isEmpty, let qf = meta.quantityField {
                let qKey = "Field\(qf.id)"
                fieldMap[qKey] = join(qf, qVals, sumIfNum: true)
                if qf.fieldTypeId == 2 { numericKeys.insert(qKey) }
            }
            if let cf = meta.combinedItemsField {
                let text = nonEmptyRows.compactMap { row -> String? in
                    var segs: [String] = []
                    let p = row.partNumber.trimmingCharacters(in: .whitespacesAndNewlines)
                    let u = row.ut.trimmingCharacters(in: .whitespacesAndNewlines)
                    let q = row.quantity.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !p.isEmpty { segs.append("Артикул: \(p)") }
                    if !u.isEmpty { segs.append("УТ: \(u)") }
                    if !q.isEmpty { segs.append("Кол-во: \(q)") }
                    return segs.isEmpty ? nil : segs.joined(separator: " | ")
                }.joined(separator: "\n")
                if !text.isEmpty { fieldMap["Field\(cf.id)"] = text }
            }

            let lines = nonEmptyRows.enumerated().map { idx, row in
                var segs: [String] = []
                let p = row.partNumber.trimmingCharacters(in: .whitespacesAndNewlines)
                let u = row.ut.trimmingCharacters(in: .whitespacesAndNewlines)
                let q = row.quantity.trimmingCharacters(in: .whitespacesAndNewlines)
                if !p.isEmpty { segs.append("Парт-номер: \(p)") }
                if !u.isEmpty { segs.append("УТ: \(u)") }
                if !q.isEmpty { segs.append("Кол-во: \(q)") }
                return "\(idx + 1). \(segs.joined(separator: ", "))"
            }
            let itemsBlock = "Товары заявки:\n\(lines.joined(separator: "\n"))"
            humanLines.append(itemsBlock)
            if meta.partNumberField == nil || meta.utField == nil || meta.quantityField == nil {
                commentLines.append(itemsBlock)
            }
        }

        let cleanBw = TaskSaveValidator.normalizeCounterDigits(counterValue)
        let cleanColor = TaskSaveValidator.normalizeCounterDigits(colorCounterValue)
        if !cleanBw.isEmpty, let bf = meta.bwCounterField {
            let key = "Field\(bf.id)"
            fieldMap[key] = cleanBw
            if bf.fieldTypeId == 2 { numericKeys.insert(key) }
        }
        if !cleanColor.isEmpty, let cf = meta.colorCounterField {
            let key = "Field\(cf.id)"
            fieldMap[key] = cleanColor
            if cf.fieldTypeId == 2 { numericKeys.insert(key) }
        }

        if includeWarehouse, let opt = warehouseOption {
            let whLine = "Склад (Инженер ОТС): \(opt.name)"
            humanLines.append(whLine)
            if let wf = meta.warehouseField {
                let key = "Field\(wf.id)"
                fieldMap[key] = opt.id > 0 ? String(opt.id) : opt.name
                if opt.id > 0 { numericKeys.insert(key) }
                nameFallbacks[key] = opt.name
            } else {
                commentLines.append(whLine)
            }
        }

        return CustomFieldsPayloadResult(
            fieldValues: fieldMap,
            comboNameFallbacks: nameFallbacks,
            numericFieldKeys: Array(numericKeys).sorted(),
            fallbackCommentLines: commentLines,
            humanFallbackLines: humanLines
        )
    }

    private static func anyToInt(_ raw: Any?) -> Int? {
        if let i = raw as? Int { return i }
        if let n = raw as? NSNumber { return n.intValue }
        if let s = raw as? String { return Int(s.trimmingCharacters(in: .whitespacesAndNewlines)) }
        return nil
    }

    private static func decodeBasicXml(_ raw: String) -> String {
        raw.replacingOccurrences(of: "&amp;", with: "&")
            .replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">")
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&apos;", with: "'")
    }
}
