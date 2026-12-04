import Foundation
import Network

@MainActor
final class IntraRepository: ObservableObject {
    static weak var activeShared: IntraRepository?

    @Published var currentSession: UserSession?
    @Published var tickets: [TicketItem] = []
    @Published var bucketTickets: [TicketTab: [TicketItem]] = [:]
    @Published var filteredListTickets: [TicketItem] = []
    @Published var selectedFilter: TicketFilter = .all
    @Published var outboxEntries: [PendingOutboxEntry] = []
    @Published var isSyncingOutbox: Bool = false
    @Published var lastUpdatedTime: String = ""
    @Published var forcedLogoutNotice: String?

    let api = IntraApiClient()
    private var statusesById: [Int: TaskStatusDto] = [:]
    private var hasFullStatusCatalog = false
    private var detailCache: [Int: TicketDetail] = [:]
    private var filterCache: [TicketFilter: [TicketItem]] = [:]
    private var taskTypeFieldsCache: [String: [TaskTypeFieldDef]] = [:]
    private var activeBucketsTask: Task<Void, Error>?
    private var bgCatalogRefreshStarted = false
    private let pathMonitor = NWPathMonitor()
    private var isNetworkAvailable = true

    init() {
        Self.activeShared = self
        let savedSession = KeychainStorage.loadSession()
        self.currentSession = savedSession
        self.api.currentCredentials = savedSession
        mergeStatuses(OfflineStore.shared.loadStatusCatalog(), persist: false)
        if let hint = OfflineStore.shared.loadRepairedStatusHint() {
            mergeStatuses([hint], persist: false)
        }
        if let uid = savedSession?.userId {
            let merged = mergedCachedTickets(userId: uid)
            self.tickets = merged
            self.bucketTickets = Self.hydratedCachedBuckets(userId: uid, fallbackTickets: merged)
            self.filteredListTickets = merged
            self.filterCache[.all] = merged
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

    static func bucketsFromCachedList(_ list: [TicketItem]) -> [TicketTab: [TicketItem]] {
        [
            .inWork: list.filter { !$0.hasHadRepairedStatus && !$0.isClosed && !$0.isRejected },
            .completed: list.filter { ($0.hasHadRepairedStatus || $0.isClosed) && !$0.isRejected },
            .requiresDocument: [],
            .observer: [],
            .closed: [],
            .rejected: list.filter { $0.isRejected }
        ]
    }

    static func hydratedCachedBuckets(userId: Int, fallbackTickets: [TicketItem]) -> [TicketTab: [TicketItem]] {
        if let saved = OfflineStore.shared.loadBucketCache(userId: userId) {
            let localCompleted = OfflineStore.shared.loadAppCompletedRepaired(userId: userId).filter {
                !IntraDomainLogic.isRejectedStatusName($0.statusName) &&
                    IntraCustomFieldsLogic.isWithinLast30Days(rawDate: $0.changedRaw, formattedDate: $0.changedText)
            }
            if !localCompleted.isEmpty {
                var out = saved
                var done = out[.completed] ?? []
                var doneIds = Set(done.map(\.id))
                for c in localCompleted where !doneIds.contains(c.id) {
                    doneIds.insert(c.id)
                    done.append(c)
                }
                out[.completed] = done.sorted { $0.id > $1.id }
                out[.inWork] = (out[.inWork] ?? []).filter { !doneIds.contains($0.id) }
                return out
            }
            return saved
        }
        return bucketsFromCachedList(fallbackTickets)
    }

    func mergedCachedTickets(userId: Int) -> [TicketItem] {
        let base = OfflineStore.shared.loadTicketCache(userId: userId)
        let rawCompleted = OfflineStore.shared.loadAppCompletedRepaired(userId: userId)
        var seen = Set<Int>()
        let completed30 = rawCompleted.filter { item in
            guard seen.insert(item.id).inserted else { return false }
            return IntraCustomFieldsLogic.isWithinLast30Days(rawDate: item.changedRaw, formattedDate: item.changedText)
        }
        if completed30.count != rawCompleted.count {
            OfflineStore.shared.saveAppCompletedRepaired(userId: userId, tickets: completed30)
        }
        return IntraDomainLogic.mergeActiveWithAppCompletedRepaired(activeTickets: base, appCompletedRepaired: completed30)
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
        let merged = mergedCachedTickets(userId: session.userId)
        tickets = merged
        bucketTickets = Self.hydratedCachedBuckets(userId: session.userId, fallbackTickets: merged)
        filteredListTickets = merged
        filterCache = [.all: merged]
        selectedFilter = .all
        outboxEntries = OfflineStore.shared.loadOutbox(userId: session.userId)
        startPrefetchBuckets()
        return session
    }

    func logoutImmediate() {
        activeBucketsTask?.cancel()
        activeBucketsTask = nil
        bgCatalogRefreshStarted = false
        currentSession = nil
        api.currentCredentials = nil
        KeychainStorage.clearSession()
        tickets = []
        bucketTickets = [:]
        filteredListTickets = []
        filterCache = [:]
        taskTypeFieldsCache = [:]
        selectedFilter = .all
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

    private func allStatusesList() -> [TaskStatusDto] {
        Array(statusesById.values)
    }

    private func mergeStatuses(_ incoming: [TaskStatusDto], persist: Bool) {
        guard !incoming.isEmpty else { return }
        statusesById = IntraDomainLogic.mergeStatusCatalog(existing: statusesById, incoming: incoming)
        let all = allStatusesList()
        if let rep = findCatalogRepairedStatus(all) {
            OfflineStore.shared.saveRepairedStatusHint(rep)
        }
        if persist {
            OfflineStore.shared.saveStatusCatalog(all)
        }
    }

    private func findCatalogRepairedStatus(_ list: [TaskStatusDto]) -> TaskStatusDto? {
        if let exact = list.first(where: {
            $0.Name.trimmingCharacters(in: .whitespacesAndNewlines)
                .caseInsensitiveCompare(IntraConfig.repairedStatusName) == .orderedSame
        }) {
            return exact
        }
        return list.first(where: {
            $0.Name.localizedCaseInsensitiveContains(IntraConfig.repairedStatusKeyword)
        })
    }

    private func discoverRepairedStatus(userId: Int) async -> TaskStatusDto? {
        if let cached = findCatalogRepairedStatus(allStatusesList()) {
            OfflineStore.shared.saveRepairedStatusHint(cached)
            return cached
        }
        if let hint = OfflineStore.shared.loadRepairedStatusHint() {
            mergeStatuses([hint], persist: false)
            return hint
        }

        if let full = try? await api.fetchStatuses(isFixed: nil), !full.isEmpty {
            hasFullStatusCatalog = true
            mergeStatuses(full, persist: true)
            if let hit = findCatalogRepairedStatus(allStatusesList()) { return hit }
        }

        if let fixed = try? await api.fetchStatuses(isFixed: true), !fixed.isEmpty {
            mergeStatuses(fixed, persist: true)
            if let hit = findCatalogRepairedStatus(allStatusesList()) { return hit }
        }

        for execId in [Optional(userId), Optional<Int>.none] {
            if let resp = try? await api.fetchTasksPage(executorId: execId, statusIds: [], pageSize: 100, page: 1) {
                var combined = resp.Statuses ?? []
                for t in resp.Tasks ?? [] {
                    if let sid = t.StatusId, let sname = t.StatusName?.trimmingCharacters(in: .whitespacesAndNewlines), !sname.isEmpty {
                        combined.append(TaskStatusDto(Id: sid, Name: sname, IsFinal: t.StatusIsFinal))
                    }
                }
                mergeStatuses(combined, persist: true)
                if let hit = findCatalogRepairedStatus(allStatusesList()) { return hit }
            }
        }

        return OfflineStore.shared.loadRepairedStatusHint()
    }

    private func ensureFullStatusCatalog() async {
        if !statusesById.isEmpty {
            if !hasFullStatusCatalog && !bgCatalogRefreshStarted {
                bgCatalogRefreshStarted = true
                Task { [weak self] in
                    guard let self else { return }
                    if let fetched = try? await self.api.fetchStatuses(isFixed: nil), !fetched.isEmpty {
                        self.hasFullStatusCatalog = true
                        self.mergeStatuses(fetched, persist: true)
                    }
                }
            }
            return
        }
        if let fetched = try? await api.fetchStatuses(isFixed: nil), !fetched.isEmpty {
            hasFullStatusCatalog = true
            mergeStatuses(fetched, persist: true)
        }
    }

    private func fetchPagedTasks(
        executorId: Int? = nil,
        observerId: Int? = nil,
        statusIds: [Int] = [],
        archive: Bool? = nil,
        changedMoreThan: String? = nil,
        maxPages: Int = 8
    ) async throws -> [TaskSummaryDto] {
        let resp1 = try await api.fetchTasksPage(
            executorId: executorId,
            observerId: observerId,
            statusIds: statusIds,
            archive: archive,
            changedMoreThan: changedMoreThan,
            pageSize: 200,
            page: 1
        )
        if let st = resp1.Statuses, !st.isEmpty {
            mergeStatuses(st, persist: false)
        }
        let firstList = resp1.Tasks ?? []
        var allTasks = firstList
        let totalPages = min(maxPages, max(1, resp1.Paginator?.value?.PageCount ?? 1))
        if totalPages > 1 && !firstList.isEmpty {
            let apiClient = self.api
            let extraPages = await withTaskGroup(of: (Int, TaskListResponseDto?).self) { group in
                for p in 2...totalPages {
                    group.addTask {
                        let r = try? await apiClient.fetchTasksPage(
                            executorId: executorId,
                            observerId: observerId,
                            statusIds: statusIds,
                            archive: archive,
                            changedMoreThan: changedMoreThan,
                            pageSize: 200,
                            page: p
                        )
                        return (p, r)
                    }
                }
                var collected: [(Int, TaskListResponseDto)] = []
                for await (p, respOpt) in group {
                    if let r = respOpt {
                        collected.append((p, r))
                    }
                }
                return collected.sorted { $0.0 < $1.0 }
            }
            for (_, resp) in extraPages {
                if let st = resp.Statuses, !st.isEmpty {
                    mergeStatuses(st, persist: false)
                }
                if let list = resp.Tasks {
                    allTasks.append(contentsOf: list)
                }
            }
        }
        return allTasks
    }

    private func buildTicketItem(from t: TaskSummaryDto, isObserver: Bool = false) -> TicketItem {
        let stObj = t.StatusId.flatMap { statusesById[$0] }
        let stName = (t.StatusName ?? stObj?.Name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let normStatus = IntraDomainLogic.normalizeStatusName(stName)
        let isRejected = IntraDomainLogic.isRejectedStatusName(stName)
        let isClosed = !isRejected && ((t.StatusIsFinal == true) ||
            (stObj?.IsFinal == true) ||
            !(t.Closed?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) ||
            normStatus.contains("закрыт"))
        let isRepaired = !isRejected && stName.localizedCaseInsensitiveContains(IntraConfig.repairedStatusKeyword)
        let atts = IntraDomainLogic.parseAttachments(fileIdsRaw: t.FileIds, fileNamesRaw: t.FileNames, filesRaw: t.Files)
        let hasAvr = atts.contains { PhotoDocumentTypeLock.detectTypeFromFileName($0.name) == .avr }
        let plainDesc = IntraDomainLogic.stripHtmlToText(t.Description ?? "")
        let preview = plainDesc.count > 140 ? String(plainDesc.prefix(140)) + "..." : plainDesc
        let execText = (t.Executors ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let phoneText = t.CreatorMobilePhone ?? t.CreatorPhone
        return TicketItem(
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
            deadlineRaw: t.Deadline ?? "",
            isOverdue: (t.ResolutionOverdue == true) || IntraDomainLogic.isOverdueDate(t.Deadline),
            attachmentCount: atts.count,
            hasHadRepairedStatus: isRepaired,
            isLifetimeChecked: true,
            executors: execText,
            descriptionFull: plainDesc,
            creatorPhone: phoneText,
            categories: (t.Categories ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            typeName: (t.TypeName ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            isClosed: isClosed,
            isRejected: isRejected,
            hasAvrAttached: hasAvr,
            isObserverTicket: isObserver
        )
    }

    func startPrefetchBuckets() {
        guard currentSession != nil, activeBucketsTask == nil else { return }
        let task = Task<Void, Error> { [weak self] in
            guard let self else { return }
            defer { self.activeBucketsTask = nil }
            try await self.executeAllTicketBuckets()
        }
        activeBucketsTask = task
    }

    func loadAllTicketBuckets() async throws {
        if let existing = activeBucketsTask {
            do {
                try await existing.value
                return
            } catch {
                if Task.isCancelled { throw error }
            }
        }
        try await executeAllTicketBuckets()
    }

    private func executeAllTicketBuckets() async throws {
        guard let session = currentSession else {
            throw IntraApiError.unauthorized("Требуется авторизация")
        }
        await ensureFullStatusCatalog()
        let catalog = allStatusesList()
        let targetIds = catalog
            .filter { IntraDomainLogic.isAllowedListStatusName($0.Name) }
            .map(\.Id)
        let repIds = catalog
            .filter { $0.Name.localizedCaseInsensitiveContains(IntraConfig.repairedStatusKeyword) }
            .map(\.Id)
        let closedIds = IntraDomainLogic.findClosedStatusIds(catalog)
        let hintRepId = (findCatalogRepairedStatus(catalog) ?? OfflineStore.shared.loadRepairedStatusHint())?.Id
        let doneIds = Array(Set(repIds + closedIds + (hintRepId.map { [$0] } ?? [])))
        let docIds = IntraDomainLogic.findDocumentRequiredStatusIds(catalog)
        let rejectedIds = IntraDomainLogic.findRejectedStatusIds(catalog)
        let activeDocIds = Array(Set(targetIds + docIds))
        let doneRejIds = Array(Set(doneIds + rejectedIds))
        let sinceDate = IntraCustomFieldsLogic.thirtyDaysAgoIsoDate()

        // Wave 1: 3 fast non-archive queries (critical path)
        async let activeDocReq = fetchPagedTasks(executorId: session.userId, statusIds: activeDocIds, archive: false, maxPages: 6)
        async let doneRejLiveReq: [TaskSummaryDto] = doneRejIds.isEmpty
            ? []
            : ((try? await fetchPagedTasks(executorId: session.userId, statusIds: doneRejIds, archive: false, changedMoreThan: sinceDate, maxPages: 3)) ?? [])
        async let obsLiveReq: [TaskSummaryDto] = (try? await fetchPagedTasks(observerId: session.userId, statusIds: [], archive: false, maxPages: 5)) ?? []

        let activeDocTasks = try await activeDocReq
        let doneRejLiveTasks = await doneRejLiveReq
        let obsLiveTasks = await obsLiveReq

        func assemble(
            doneRejTasks: [TaskSummaryDto],
            obsTasks: [TaskSummaryDto],
            prevCached: [TicketTab: [TicketItem]]?
        ) -> [TicketTab: [TicketItem]] {
            let updatedCatalog = allStatusesList()
            let updatedDocIds = Set(docIds + IntraDomainLogic.findDocumentRequiredStatusIds(updatedCatalog))
            let updatedRejIds = Set(rejectedIds + IntraDomainLogic.findRejectedStatusIds(updatedCatalog))

            var seenOpen = Set<Int>()
            var rawActive: [TicketItem] = []
            for t in activeDocTasks where !seenOpen.contains(t.Id) {
                seenOpen.insert(t.Id)
                let built = buildTicketItem(from: t, isObserver: false)
                if IntraDomainLogic.isAllowedListStatusName(built.statusName) && !built.isClosed && !built.isRejected {
                    rawActive.append(TicketItem(
                        id: built.id, name: built.name, descriptionPreview: built.descriptionPreview,
                        statusId: built.statusId, statusName: built.statusName, priorityId: built.priorityId,
                        priorityName: built.priorityName, serviceName: built.serviceName, creatorName: built.creatorName,
                        createdText: built.createdText, changedText: built.changedText, changedRaw: built.changedRaw,
                        deadlineText: built.deadlineText, deadlineRaw: built.deadlineRaw,
                        isOverdue: built.isOverdue, attachmentCount: built.attachmentCount,
                        hasHadRepairedStatus: false, isLifetimeChecked: built.isLifetimeChecked,
                        executors: built.executors, descriptionFull: built.descriptionFull, creatorPhone: built.creatorPhone,
                        categories: built.categories, typeName: built.typeName,
                        isClosed: built.isClosed, isRejected: built.isRejected, hasAvrAttached: built.hasAvrAttached, isObserverTicket: built.isObserverTicket
                    ))
                }
            }
            let activeInWorkIds = Set(rawActive.map(\.id))

            var serverDoneItems: [TicketItem] = []
            var serverDoneIds = Set<Int>()
            var closedMap: [Int: TicketItem] = [:]
            var rejMap: [Int: TicketItem] = [:]

            for t in doneRejTasks {
                let built = buildTicketItem(from: t, isObserver: false)
                let isRej = built.isRejected ||
                    IntraDomainLogic.isRejectedStatusName(built.statusName) ||
                    (t.StatusId.map { updatedRejIds.contains($0) } ?? false)
                if isRej {
                    if !rejMap.keys.contains(t.Id),
                       IntraCustomFieldsLogic.isWithinLast30Days(rawDate: t.Changed ?? t.Closed, formattedDate: built.changedText) {
                        rejMap[t.Id] = TicketItem(
                            id: built.id, name: built.name, descriptionPreview: built.descriptionPreview,
                            statusId: built.statusId, statusName: built.statusName, priorityId: built.priorityId,
                            priorityName: built.priorityName, serviceName: built.serviceName, creatorName: built.creatorName,
                            createdText: built.createdText, changedText: built.changedText, changedRaw: built.changedRaw,
                            deadlineText: built.deadlineText, deadlineRaw: built.deadlineRaw,
                            isOverdue: built.isOverdue, attachmentCount: built.attachmentCount,
                            hasHadRepairedStatus: built.hasHadRepairedStatus, isLifetimeChecked: true,
                            executors: built.executors, descriptionFull: built.descriptionFull, creatorPhone: built.creatorPhone,
                            categories: built.categories, typeName: built.typeName,
                            isClosed: built.isClosed, isRejected: true, hasAvrAttached: built.hasAvrAttached, isObserverTicket: false
                        )
                    }
                    continue
                }
                guard !activeInWorkIds.contains(t.Id), !serverDoneIds.contains(t.Id) else { continue }
                guard IntraCustomFieldsLogic.isWithinLast30Days(rawDate: t.Changed ?? t.Closed, formattedDate: built.changedText) else { continue }
                serverDoneIds.insert(t.Id)
                let normalizedDone = TicketItem(
                    id: built.id, name: built.name, descriptionPreview: built.descriptionPreview,
                    statusId: built.statusId, statusName: built.statusName, priorityId: built.priorityId,
                    priorityName: built.priorityName, serviceName: built.serviceName, creatorName: built.creatorName,
                    createdText: built.createdText, changedText: built.changedText, changedRaw: built.changedRaw,
                    deadlineText: built.deadlineText, deadlineRaw: built.deadlineRaw,
                    isOverdue: built.isOverdue, attachmentCount: built.attachmentCount,
                    hasHadRepairedStatus: true, isLifetimeChecked: true,
                    executors: built.executors, descriptionFull: built.descriptionFull, creatorPhone: built.creatorPhone,
                    categories: built.categories, typeName: built.typeName,
                    isClosed: built.isClosed, isRejected: false, hasAvrAttached: built.hasAvrAttached, isObserverTicket: false
                )
                serverDoneItems.append(normalizedDone)
                if normalizedDone.isClosed {
                    closedMap[normalizedDone.id] = normalizedDone
                }
            }

            let localCompleted30 = OfflineStore.shared.loadAppCompletedRepaired(userId: session.userId).filter {
                !activeInWorkIds.contains($0.id) &&
                !IntraDomainLogic.isRejectedStatusName($0.statusName) &&
                    IntraCustomFieldsLogic.isWithinLast30Days(rawDate: $0.changedRaw, formattedDate: $0.changedText)
            }
            let cachedDone30 = (prevCached?[.completed] ?? []).filter {
                !activeInWorkIds.contains($0.id) &&
                !IntraDomainLogic.isRejectedStatusName($0.statusName) &&
                    IntraCustomFieldsLogic.isWithinLast30Days(rawDate: $0.changedRaw, formattedDate: $0.changedText)
            }
            var mergedDone: [TicketItem] = []
            var seenDone = Set<Int>()
            for item in (serverDoneItems + localCompleted30 + cachedDone30) where !activeInWorkIds.contains(item.id) && !seenDone.contains(item.id) {
                seenDone.insert(item.id)
                mergedDone.append(item)
            }
            mergedDone.sort { $0.id > $1.id }
            let inWorkList = rawActive

            var docsList: [TicketItem] = []
            if !updatedDocIds.isEmpty {
                var seenDocs = Set<Int>()
                for t in activeDocTasks where !seenDocs.contains(t.Id) {
                    guard let sid = t.StatusId, updatedDocIds.contains(sid) else { continue }
                    seenDocs.insert(t.Id)
                    let built = buildTicketItem(from: t, isObserver: false)
                    if !built.isClosed && !built.isRejected {
                        docsList.append(built)
                    }
                }
            } else {
                docsList = inWorkList.filter { !$0.hasAvrAttached }
            }

            var seenObs = Set<Int>()
            var observerList: [TicketItem] = []
            for t in obsTasks where !seenObs.contains(t.Id) {
                seenObs.insert(t.Id)
                let built = buildTicketItem(from: t, isObserver: true)
                if built.isRejected {
                    if !rejMap.keys.contains(built.id),
                       IntraCustomFieldsLogic.isWithinLast30Days(rawDate: t.Changed ?? t.Closed, formattedDate: built.changedText) {
                        rejMap[built.id] = built
                    }
                    continue
                }
                let isDone = built.hasHadRepairedStatus || built.isClosed
                if isDone {
                    guard IntraCustomFieldsLogic.isWithinLast30Days(rawDate: t.Changed ?? t.Closed, formattedDate: built.changedText) else { continue }
                    observerList.append(TicketItem(
                        id: built.id, name: built.name, descriptionPreview: built.descriptionPreview,
                        statusId: built.statusId, statusName: built.statusName, priorityId: built.priorityId,
                        priorityName: built.priorityName, serviceName: built.serviceName, creatorName: built.creatorName,
                        createdText: built.createdText, changedText: built.changedText, changedRaw: built.changedRaw,
                        deadlineText: built.deadlineText, deadlineRaw: built.deadlineRaw,
                        isOverdue: built.isOverdue, attachmentCount: built.attachmentCount,
                        hasHadRepairedStatus: true, isLifetimeChecked: true,
                        executors: built.executors, descriptionFull: built.descriptionFull, creatorPhone: built.creatorPhone,
                        categories: built.categories, typeName: built.typeName,
                        isClosed: built.isClosed, isRejected: false, hasAvrAttached: built.hasAvrAttached, isObserverTicket: true
                    ))
                } else {
                    observerList.append(built)
                }
            }
            for item in (prevCached?[.observer] ?? []) where !item.isRejected && !seenObs.contains(item.id) {
                let isDone = item.hasHadRepairedStatus || item.isClosed
                if !isDone || IntraCustomFieldsLogic.isWithinLast30Days(rawDate: item.changedRaw, formattedDate: item.changedText) {
                    seenObs.insert(item.id)
                    observerList.append(item)
                }
            }
            observerList.sort { $0.id > $1.id }

            for item in (prevCached?[.closed] ?? []) where !closedMap.keys.contains(item.id) &&
                IntraCustomFieldsLogic.isWithinLast30Days(rawDate: item.changedRaw, formattedDate: item.changedText) {
                closedMap[item.id] = item
            }
            for item in (prevCached?[.rejected] ?? []) where !rejMap.keys.contains(item.id) &&
                IntraCustomFieldsLogic.isWithinLast30Days(rawDate: item.changedRaw, formattedDate: item.changedText) {
                rejMap[item.id] = item
            }

            return [
                .inWork: inWorkList,
                .completed: mergedDone,
                .requiresDocument: docsList,
                .observer: observerList,
                .closed: closedMap.values.sorted { $0.id > $1.id },
                .rejected: rejMap.values.sorted { $0.id > $1.id }
            ]
        }

        // Emit Wave 1 immediately so UI shows tickets & counters right away
        let prevCached = OfflineStore.shared.loadBucketCache(userId: session.userId)
        let wave1Buckets = assemble(doneRejTasks: doneRejLiveTasks, obsTasks: obsLiveTasks, prevCached: prevCached)
        let wave1Merged = IntraDomainLogic.mergeActiveWithAppCompletedRepaired(
            activeTickets: wave1Buckets[.inWork] ?? [],
            appCompletedRepaired: wave1Buckets[.completed] ?? []
        )
        bucketTickets = wave1Buckets
        tickets = wave1Merged
        filterCache[.all] = wave1Merged
        lastUpdatedTime = IntraDomainLogic.formatLocalDateTime()

        // Wave 2: 2 background archive queries (last 30 days)
        async let doneRejArchReq: [TaskSummaryDto] = doneRejIds.isEmpty
            ? []
            : ((try? await fetchPagedTasks(executorId: session.userId, statusIds: doneRejIds, archive: true, changedMoreThan: sinceDate, maxPages: 3)) ?? [])
        async let obsArchReq: [TaskSummaryDto] = (try? await fetchPagedTasks(observerId: session.userId, statusIds: [], archive: true, changedMoreThan: sinceDate, maxPages: 3)) ?? []

        let doneRejArchTasks = await doneRejArchReq
        let obsArchTasks = await obsArchReq

        let finalBuckets = assemble(
            doneRejTasks: doneRejLiveTasks + doneRejArchTasks,
            obsTasks: obsLiveTasks + obsArchTasks,
            prevCached: nil
        )
        let finalInWork = finalBuckets[.inWork] ?? []
        let finalDone = finalBuckets[.completed] ?? []
        OfflineStore.shared.saveAppCompletedRepaired(userId: session.userId, tickets: finalDone)
        OfflineStore.shared.saveTicketCache(userId: session.userId, tickets: finalInWork + finalDone)
        OfflineStore.shared.saveBucketCache(userId: session.userId, buckets: finalBuckets)
        let merged = IntraDomainLogic.mergeActiveWithAppCompletedRepaired(activeTickets: finalInWork, appCompletedRepaired: finalDone)

        bucketTickets = finalBuckets
        tickets = merged
        filterCache[.all] = merged
        lastUpdatedTime = IntraDomainLogic.formatLocalDateTime()
        refreshOutboxState()
        await NotificationManager.shared.processTicketsAndSchedule(userId: session.userId, tickets: finalInWork)
    }

    func loadOpenTickets() async throws {
        guard let session = currentSession else {
            throw IntraApiError.unauthorized("Требуется авторизация")
        }
        await ensureFullStatusCatalog()
        let targetIds = allStatusesList()
            .filter { IntraDomainLogic.isAllowedListStatusName($0.Name) }
            .map(\.Id)

        let allTasks = try await fetchPagedTasks(executorId: session.userId, statusIds: targetIds)

        var seen = Set<Int>()
        var active: [TicketItem] = []

        for t in allTasks {
            if seen.contains(t.Id) { continue }
            seen.insert(t.Id)
            let stObj = t.StatusId.flatMap { statusesById[$0] }
            let stName = (t.StatusName ?? stObj?.Name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !IntraDomainLogic.isAllowedListStatusName(stName) { continue }
            if t.StatusIsFinal == true || stObj?.IsFinal == true || !(t.Closed?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) {
                continue
            }
            active.append(buildTicketItem(from: t, isObserver: false))
        }

        // Load repaired + closed tickets for the last 30 days so "Выполнено" stays complete across reinstalls
        let sinceDate = IntraCustomFieldsLogic.thirtyDaysAgoIsoDate()
        let repIds = allStatusesList()
            .filter { $0.Name.localizedCaseInsensitiveContains(IntraConfig.repairedStatusKeyword) }
            .map(\.Id)
        let closedIds = IntraDomainLogic.findClosedStatusIds(allStatusesList())
        let hintRepId = (findCatalogRepairedStatus(allStatusesList()) ?? OfflineStore.shared.loadRepairedStatusHint())?.Id
        let doneIds = Array(Set(repIds + closedIds + (hintRepId.map { [$0] } ?? [])))

        var serverDoneItems: [TicketItem] = []
        var serverDoneIds = Set<Int>()
        if !doneIds.isEmpty {
            let openDone = (try? await fetchPagedTasks(
                executorId: session.userId,
                statusIds: doneIds,
                archive: false,
                changedMoreThan: sinceDate,
                maxPages: 4
            )) ?? []
            let archDone = (try? await fetchPagedTasks(
                executorId: session.userId,
                statusIds: doneIds,
                archive: true,
                changedMoreThan: sinceDate,
                maxPages: 4
            )) ?? []
            for t in (openDone + archDone) where !serverDoneIds.contains(t.Id) {
                let item = buildTicketItem(from: t, isObserver: false)
                guard IntraCustomFieldsLogic.isWithinLast30Days(
                    rawDate: t.Changed ?? t.Closed,
                    formattedDate: item.changedText
                ) else { continue }
                serverDoneIds.insert(t.Id)
                serverDoneItems.append(TicketItem(
                    id: item.id, name: item.name, descriptionPreview: item.descriptionPreview,
                    statusId: item.statusId, statusName: item.statusName, priorityId: item.priorityId,
                    priorityName: item.priorityName, serviceName: item.serviceName, creatorName: item.creatorName,
                    createdText: item.createdText, changedText: item.changedText, changedRaw: item.changedRaw,
                    deadlineText: item.deadlineText, deadlineRaw: item.deadlineRaw,
                    isOverdue: item.isOverdue, attachmentCount: item.attachmentCount,
                    hasHadRepairedStatus: true, isLifetimeChecked: true,
                    executors: item.executors, descriptionFull: item.descriptionFull, creatorPhone: item.creatorPhone,
                    categories: item.categories, typeName: item.typeName,
                    isClosed: item.isClosed, hasAvrAttached: item.hasAvrAttached, isObserverTicket: false
                ))
            }
        }

        let localCompleted30 = OfflineStore.shared.loadAppCompletedRepaired(userId: session.userId).filter {
            IntraCustomFieldsLogic.isWithinLast30Days(rawDate: $0.changedRaw, formattedDate: $0.changedText)
        }
        var mergedDone: [TicketItem] = []
        var seenDone = Set<Int>()
        for item in (serverDoneItems + localCompleted30) where !seenDone.contains(item.id) {
            seenDone.insert(item.id)
            mergedDone.append(item)
        }
        OfflineStore.shared.saveAppCompletedRepaired(userId: session.userId, tickets: mergedDone)
        OfflineStore.shared.saveTicketCache(userId: session.userId, tickets: active)
        let merged = IntraDomainLogic.mergeActiveWithAppCompletedRepaired(activeTickets: active, appCompletedRepaired: mergedDone)
        tickets = merged
        filterCache[.all] = merged
        if selectedFilter == .all {
            filteredListTickets = merged
        }
        lastUpdatedTime = IntraDomainLogic.formatLocalDateTime()
        refreshOutboxState()
        await NotificationManager.shared.processTicketsAndSchedule(userId: session.userId, tickets: active)
    }

    func selectFilter(_ filter: TicketFilter) {
        selectedFilter = filter
        if filter == .all {
            filteredListTickets = tickets
        } else if let cached = filterCache[filter] {
            filteredListTickets = cached
        }
    }

    func loadFilteredTickets(_ filter: TicketFilter) async throws {
        guard let session = currentSession else {
            throw IntraApiError.unauthorized("Требуется авторизация")
        }
        selectedFilter = filter
        if filter == .all {
            try await loadOpenTickets()
            filteredListTickets = tickets
            filterCache[.all] = tickets
            return
        }

        await ensureFullStatusCatalog()
        let result: [TicketItem]

        switch filter {
        case .all:
            result = tickets

        case .requiresDocument:
            let docIds = IntraDomainLogic.findDocumentRequiredStatusIds(allStatusesList())
            if !docIds.isEmpty {
                let tasks = try await fetchPagedTasks(executorId: session.userId, statusIds: docIds, maxPages: 6)
                var seen = Set<Int>()
                var items: [TicketItem] = []
                for t in tasks where !seen.contains(t.Id) {
                    seen.insert(t.Id)
                    let item = buildTicketItem(from: t, isObserver: false)
                    if !item.isClosed {
                        items.append(item)
                    }
                }
                result = items
            } else {
                try await loadOpenTickets()
                result = tickets.filter { !$0.hasAvrAttached && !$0.hasHadRepairedStatus && !$0.isClosed }
            }

        case .observer:
            let sinceDate = IntraCustomFieldsLogic.thirtyDaysAgoIsoDate()
            let activeObs = try await fetchPagedTasks(observerId: session.userId, statusIds: [], archive: false, maxPages: 6)
            let archObs = (try? await fetchPagedTasks(
                observerId: session.userId,
                statusIds: [],
                archive: true,
                changedMoreThan: sinceDate,
                maxPages: 2
            )) ?? []
            var seen = Set<Int>()
            var items: [TicketItem] = []
            for t in (activeObs + archObs) where !seen.contains(t.Id) {
                seen.insert(t.Id)
                let built = buildTicketItem(from: t, isObserver: true)
                let isDone = built.hasHadRepairedStatus || built.isClosed
                if isDone && !IntraCustomFieldsLogic.isWithinLast30Days(rawDate: t.Changed ?? t.Closed, formattedDate: built.changedText) {
                    continue
                }
                items.append(TicketItem(
                    id: built.id, name: built.name, descriptionPreview: built.descriptionPreview,
                    statusId: built.statusId, statusName: built.statusName, priorityId: built.priorityId,
                    priorityName: built.priorityName, serviceName: built.serviceName, creatorName: built.creatorName,
                    createdText: built.createdText, changedText: built.changedText, changedRaw: built.changedRaw,
                    deadlineText: built.deadlineText, deadlineRaw: built.deadlineRaw,
                    isOverdue: built.isOverdue, attachmentCount: built.attachmentCount,
                    hasHadRepairedStatus: isDone, isLifetimeChecked: true,
                    executors: built.executors, descriptionFull: built.descriptionFull, creatorPhone: built.creatorPhone,
                    categories: built.categories, typeName: built.typeName,
                    isClosed: built.isClosed, hasAvrAttached: built.hasAvrAttached, isObserverTicket: true
                ))
            }
            result = items

        case .closed:
            let sinceDate = IntraCustomFieldsLogic.thirtyDaysAgoIsoDate()
            let closedIds = IntraDomainLogic.findClosedStatusIds(allStatusesList())
            let archTasks = (try? await fetchPagedTasks(
                executorId: session.userId,
                statusIds: closedIds,
                archive: true,
                changedMoreThan: sinceDate,
                maxPages: 4
            )) ?? []
            let nonArchTasks = try await fetchPagedTasks(
                executorId: session.userId,
                statusIds: closedIds,
                archive: false,
                changedMoreThan: sinceDate,
                maxPages: 4
            )
            var seen = Set<Int>()
            var items: [TicketItem] = []
            for t in (nonArchTasks + archTasks) where !seen.contains(t.Id) {
                seen.insert(t.Id)
                let item = buildTicketItem(from: t, isObserver: false)
                if item.isClosed && IntraCustomFieldsLogic.isWithinLast30Days(
                    rawDate: t.Changed ?? t.Closed,
                    formattedDate: item.changedText
                ) {
                    items.append(TicketItem(
                        id: item.id, name: item.name, descriptionPreview: item.descriptionPreview,
                        statusId: item.statusId, statusName: item.statusName, priorityId: item.priorityId,
                        priorityName: item.priorityName, serviceName: item.serviceName, creatorName: item.creatorName,
                        createdText: item.createdText, changedText: item.changedText, changedRaw: item.changedRaw,
                        deadlineText: item.deadlineText, deadlineRaw: item.deadlineRaw,
                        isOverdue: item.isOverdue, attachmentCount: item.attachmentCount,
                        hasHadRepairedStatus: true, isLifetimeChecked: true,
                        executors: item.executors, descriptionFull: item.descriptionFull, creatorPhone: item.creatorPhone,
                        categories: item.categories, typeName: item.typeName,
                        isClosed: true, hasAvrAttached: item.hasAvrAttached, isObserverTicket: false
                    ))
                }
            }
            result = items
        }

        filterCache[filter] = result
        if selectedFilter == filter {
            filteredListTickets = result
        }
        lastUpdatedTime = IntraDomainLogic.formatLocalDateTime()
        refreshOutboxState()
    }

    func refreshForBackgroundAppRefresh() async -> Bool {
        guard currentSession != nil else { return false }
        do {
            try await loadAllTicketBuckets()
            return true
        } catch {
            return false
        }
    }

    func getCachedDetailPreview(taskId: Int) -> TicketDetail? {
        if let cached = detailCache[taskId] { return cached }
        let bucketHit = bucketTickets.values.joined().first { $0.id == taskId }
        guard let item = bucketHit
            ?? filteredListTickets.first(where: { $0.id == taskId })
            ?? tickets.first(where: { $0.id == taskId }) else { return nil }
        let rep = findCatalogRepairedStatus(allStatusesList()) ?? OfflineStore.shared.loadRepairedStatusHint()
        let isCurrRep = item.statusName.localizedCaseInsensitiveContains(IntraConfig.repairedStatusKeyword) ||
            (rep != nil && item.statusId == rep?.Id)
        let isEligible = IntraDomainLogic.isDirectRepairedEligibleStatus(item.statusName)
        let desc = item.descriptionFull.isEmpty ? item.descriptionPreview : item.descriptionFull
        let exec = item.executors.isEmpty ? (currentSession?.displayName ?? "") : item.executors
        return TicketDetail(
            id: item.id,
            name: item.name,
            description: desc,
            statusId: item.statusId,
            statusName: item.statusName,
            priorityName: item.priorityName,
            serviceName: item.serviceName,
            categories: item.categories,
            typeName: item.typeName,
            isCartridgeCategory: TaskSaveValidator.isCartridgeCategory(
                categories: item.categories,
                serviceName: item.serviceName,
                typeName: item.typeName
            ),
            typeId: nil,
            serviceId: nil,
            customFieldsMeta: TicketCustomFieldsMeta(),
            creatorName: item.creatorName,
            creatorPhone: item.creatorPhone,
            executors: exec,
            createdText: item.createdText,
            changedText: item.changedText,
            deadlineText: item.deadlineText,
            isOverdue: item.isOverdue,
            isCurrentlyRepaired: isCurrRep,
            hasHadRepairedStatus: item.hasHadRepairedStatus || isCurrRep,
            canSetRepaired: !isCurrRep && (rep != nil || isEligible),
            repairedStatusId: rep?.Id,
            repairedStatusName: rep?.Name ?? IntraConfig.repairedStatusName,
            isCommentRequiredForRepaired: rep?.IsCommentRequired ?? false,
            repairedUnavailableReason: nil,
            canAttachFiles: true,
            canComment: true,
            attachments: [],
            history: [],
            addressText: IntraDomainLogic.extractTicketAddress(rawTaskAddress: "", description: desc, title: item.name),
            availableTransitions: []
        )
    }

    func loadTicketDetailFast(taskId: Int) async throws -> TicketDetail {
        guard let session = currentSession else {
            throw IntraApiError.unauthorized("Требуется авторизация")
        }
        let (form, rawJson, rootJson) = try await api.fetchTaskDetailRaw(taskId: taskId)
        let t = form.Task ?? TaskSummaryDto(
            Id: taskId, Name: "Заявка #\(taskId)", Description: nil, StatusId: nil, StatusName: nil,
            StatusIsFinal: nil, PriorityId: nil, PriorityName: nil, ServiceId: nil, ServiceName: nil,
            TypeId: nil, TaskTypeId: nil, Categories: nil, TypeName: nil, Created: nil, Changed: nil, Deadline: nil, Closed: nil,
            Creator: nil, CreatorPhone: nil, CreatorMobilePhone: nil, Executors: nil,
            ObserverIds: nil, Observers: nil, FileIds: nil, FileNames: nil, Files: nil, ResolutionOverdue: nil
        )
        if let st = form.Statuses, !st.isEmpty {
            mergeStatuses(st, persist: false)
        }
        if let rawTo = form.UserTaskRights?.ToStatuses {
            let harvested = rawTo.compactMap { s -> TaskStatusDto? in
                let nm = (s.Name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                return nm.isEmpty ? nil : TaskStatusDto(Id: s.Id, Name: nm)
            }
            mergeStatuses(harvested, persist: false)
        }
        if findCatalogRepairedStatus(allStatusesList()) == nil {
            _ = await discoverRepairedStatus(userId: session.userId)
        }

        let allStatuses = allStatusesList()
        let rights = form.UserTaskRights
        let toStatuses = rights?.ToStatuses ?? []
        let enrichedToStatuses = IntraDomainLogic.enrichToStatuses(toStatuses, statusById: statusesById)
        let targetFromRights = enrichedToStatuses.isEmpty ? nil : IntraDomainLogic.findBestRepairedTarget(in: enrichedToStatuses)
        let targetFromCatalog = IntraDomainLogic.findBestRepairedTarget(in: allStatuses.map { ($0.Id, $0.Name) })
            ?? OfflineStore.shared.loadRepairedStatusHint().map { ($0.Id, $0.Name) }
        let repairedTarget = targetFromRights ?? targetFromCatalog

        let statusEditable = rights.map { (($0.Status ?? 0) & 1) != 0 } ?? true
        let canAttachFiles = rights.map { (($0.Files ?? 0) & 1) != 0 } ?? true
        let commentRight = rights?.Comment ?? 0
        let canComment = rights == nil || (commentRight & 1) != 0 || commentRight == 0

        let statusName = (t.StatusName ?? t.StatusId.flatMap { statusesById[$0]?.Name } ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let isCurrentlyRepaired = statusName.localizedCaseInsensitiveContains(IntraConfig.repairedStatusKeyword) ||
            (repairedTarget != nil && t.StatusId == repairedTarget?.id)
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
        let isCommentReq = repairedTarget.flatMap { statusesById[$0.id]?.IsCommentRequired } ?? false

        let plainDesc = IntraDomainLogic.stripHtmlToText(t.Description ?? "")
        let rawAddrKeys = ["address", "objectaddress", "clientaddress", "siteaddress", "workplaceaddress", "deliveryaddress", "location", "адрес"]
        let directAddr = rawJson.first { rawAddrKeys.contains($0.key.lowercased()) }?.value as? String ?? ""
        let addressText = IntraDomainLogic.extractTicketAddress(rawTaskAddress: directAddr, description: plainDesc, title: t.Name ?? "")

        let prevHist = detailCache[taskId]?.history ?? []
        let hasLocalRep = OfflineStore.shared.loadAppCompletedRepaired(userId: session.userId).contains { $0.id == taskId }
        let hasHistRep = prevHist.contains { $0.statusName.localizedCaseInsensitiveContains(IntraConfig.repairedStatusKeyword) }

        let cachedItem = filteredListTickets.first { $0.id == taskId } ?? tickets.first { $0.id == taskId }
        let trimmedExec = (t.Executors ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedExecutors = trimmedExec.isEmpty
            ? (cachedItem?.executors.isEmpty == false ? cachedItem!.executors : session.displayName)
            : trimmedExec
        let categoriesVal = (t.Categories ?? cachedItem?.categories ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let typeNameVal = (t.TypeName ?? cachedItem?.typeName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let svcVal = (t.ServiceName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedTypeId = t.TypeId ?? t.TaskTypeId
        let resolvedServiceId = t.ServiceId
        var parsedFields = IntraCustomFieldsLogic.parseTaskTypeFields(rootJson: rootJson)
        if (parsedFields.isEmpty || parsedFields.allSatisfy { $0.options.isEmpty && $0.fieldTypeId == 5 }),
           let typeId = resolvedTypeId {
            let cacheKey = "\(typeId):\(resolvedServiceId ?? 0)"
            if let cachedDefs = taskTypeFieldsCache[cacheKey], !cachedDefs.isEmpty {
                parsedFields = cachedDefs
            } else if let ttRoot = await api.fetchTaskTypeRaw(typeId: typeId, serviceId: resolvedServiceId ?? 0) {
                let ttFields = IntraCustomFieldsLogic.parseTaskTypeFields(rootJson: ttRoot)
                if !ttFields.isEmpty {
                    taskTypeFieldsCache[cacheKey] = ttFields
                    parsedFields = ttFields
                }
            }
        } else if let typeId = resolvedTypeId, !parsedFields.isEmpty {
            taskTypeFieldsCache["\(typeId):\(resolvedServiceId ?? 0)"] = parsedFields
        }
        let fieldValues = IntraCustomFieldsLogic.extractCustomFieldValues(rootJson: rootJson)
        let customMeta = IntraCustomFieldsLogic.resolveCustomFieldsMeta(
            typeId: resolvedTypeId,
            serviceId: resolvedServiceId,
            typeName: typeNameVal,
            fieldDefs: parsedFields,
            fieldValues: fieldValues
        )

        let detail = TicketDetail(
            id: t.Id,
            name: (t.Name ?? "Заявка #\(taskId)").trimmingCharacters(in: .whitespacesAndNewlines),
            description: plainDesc,
            statusId: t.StatusId,
            statusName: statusName,
            priorityName: (t.PriorityName ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            serviceName: svcVal,
            categories: categoriesVal,
            typeName: typeNameVal,
            isCartridgeCategory: TaskSaveValidator.isCartridgeCategory(
                categories: categoriesVal,
                serviceName: svcVal,
                typeName: typeNameVal
            ),
            typeId: resolvedTypeId,
            serviceId: resolvedServiceId,
            customFieldsMeta: customMeta,
            creatorName: (t.Creator ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            creatorPhone: t.CreatorMobilePhone ?? t.CreatorPhone ?? cachedItem?.creatorPhone,
            executors: resolvedExecutors,
            createdText: IntraDomainLogic.formatApiDateTime(t.Created),
            changedText: IntraDomainLogic.formatApiDateTime(t.Changed),
            deadlineText: IntraDomainLogic.formatApiDateTime(t.Deadline),
            isOverdue: (t.ResolutionOverdue == true) || IntraDomainLogic.isOverdueDate(t.Deadline),
            isCurrentlyRepaired: isCurrentlyRepaired,
            hasHadRepairedStatus: isCurrentlyRepaired || hasLocalRep || hasHistRep,
            canSetRepaired: canSetRepaired,
            repairedStatusId: repairedTarget?.id,
            repairedStatusName: repairedTarget?.name ?? IntraConfig.repairedStatusName,
            isCommentRequiredForRepaired: isCommentReq,
            repairedUnavailableReason: reason,
            canAttachFiles: canAttachFiles,
            canComment: canComment,
            attachments: IntraDomainLogic.parseAttachments(fileIdsRaw: t.FileIds, fileNamesRaw: t.FileNames, filesRaw: t.Files),
            history: prevHist,
            addressText: addressText,
            availableTransitions: availableTransitions
        )
        detailCache[taskId] = detail
        return detail
    }

    func loadTicketHistory(taskId: Int) async -> [TicketLifetimeEvent] {
        guard currentSession != nil else { return [] }
        guard let lifeResp = try? await api.fetchTaskLifetime(taskId: taskId) else { return [] }
        if let st = lifeResp.Statuses, !st.isEmpty {
            mergeStatuses(st, persist: false)
        }
        var history: [TicketLifetimeEvent] = []
        for row in lifeResp.TaskLifetimes ?? [] {
            let editor = row["Editor"]?.stringValue ?? row["EditorName"]?.stringValue ?? "Система"
            let dateRaw = row["Date"]?.stringValue ?? row["Changed"]?.stringValue ?? ""
            let stId = row["StatusId"]?.intValue
            let stName = row["StatusName"]?.stringValue ?? stId.flatMap { statusesById[$0]?.Name } ?? ""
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
        if let cached = detailCache[taskId] {
            detailCache[taskId] = mergeHistoryIntoDetail(cached, history: history)
        }
        return history
    }

    func mergeHistoryIntoDetail(_ detail: TicketDetail, history: [TicketLifetimeEvent]) -> TicketDetail {
        let hasHistoryRep = history.contains { $0.statusName.localizedCaseInsensitiveContains(IntraConfig.repairedStatusKeyword) }
        let rep = detail.repairedStatusId.flatMap { id in
            statusesById[id] ?? TaskStatusDto(Id: id, Name: detail.repairedStatusName)
        } ?? findCatalogRepairedStatus(allStatusesList()) ?? OfflineStore.shared.loadRepairedStatusHint()
        let effId = detail.repairedStatusId ?? rep?.Id
        let effName = detail.repairedStatusId != nil ? detail.repairedStatusName : (rep?.Name ?? detail.repairedStatusName)
        let canNowSet = detail.isCurrentlyRepaired
            ? false
            : (detail.canSetRepaired || (effId != nil && IntraDomainLogic.isDirectRepairedEligibleStatus(detail.statusName) && (detail.repairedUnavailableReason?.contains("не найден") == true)))
        return TicketDetail(
            id: detail.id, name: detail.name, description: detail.description,
            statusId: detail.statusId, statusName: detail.statusName,
            priorityName: detail.priorityName, serviceName: detail.serviceName,
            categories: detail.categories, typeName: detail.typeName, isCartridgeCategory: detail.isCartridgeCategory,
            typeId: detail.typeId, serviceId: detail.serviceId, customFieldsMeta: detail.customFieldsMeta,
            creatorName: detail.creatorName, creatorPhone: detail.creatorPhone, executors: detail.executors,
            createdText: detail.createdText, changedText: detail.changedText, deadlineText: detail.deadlineText,
            isOverdue: detail.isOverdue, isCurrentlyRepaired: detail.isCurrentlyRepaired,
            hasHadRepairedStatus: detail.hasHadRepairedStatus || hasHistoryRep,
            canSetRepaired: canNowSet, repairedStatusId: effId, repairedStatusName: effName,
            isCommentRequiredForRepaired: effId.flatMap { statusesById[$0]?.IsCommentRequired } ?? detail.isCommentRequiredForRepaired,
            repairedUnavailableReason: canNowSet ? nil : detail.repairedUnavailableReason,
            canAttachFiles: detail.canAttachFiles, canComment: detail.canComment,
            attachments: detail.attachments, history: history,
            addressText: detail.addressText, availableTransitions: detail.availableTransitions
        )
    }

    func resolveRepairedStatusIdForSave(taskId: Int) async -> Int? {
        guard let session = currentSession else { return nil }
        if let hit = findCatalogRepairedStatus(allStatusesList()) ?? OfflineStore.shared.loadRepairedStatusHint() {
            return hit.Id
        }
        if let disc = await discoverRepairedStatus(userId: session.userId) {
            return disc.Id
        }
        return detailCache[taskId]?.repairedStatusId
    }

    func loadTicketDetail(taskId: Int) async throws -> TicketDetail {
        async let fastTask = loadTicketDetailFast(taskId: taskId)
        async let histTask = loadTicketHistory(taskId: taskId)
        let fast = try await fastTask
        let hist = await histTask
        let merged = mergeHistoryIntoDetail(fast, history: hist)
        detailCache[taskId] = merged
        return merged
    }

    func transitionTicketStatus(taskId: Int, targetStatusId: Int, comment: String? = nil) async throws {
        guard currentSession != nil else {
            throw IntraApiError.unauthorized("Требуется авторизация")
        }
        let needComment = statusesById[targetStatusId]?.IsCommentRequired == true
        let cleanComment = comment?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveComment: String? = (cleanComment?.isEmpty == false)
            ? cleanComment
            : (needComment ? "Перевод статуса инженером" : nil)
        try await api.updateTask(taskId: taskId, statusId: targetStatusId, fileTokens: nil, comment: effectiveComment)
    }

    private func mergeFallbackLinesIntoComment(_ base: String?, extraLines: [String]) -> String? {
        let trimmedBase = (base ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let additions = extraLines
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && !trimmedBase.contains($0) }
        if additions.isEmpty {
            return trimmedBase.isEmpty ? nil : trimmedBase
        }
        let merged = ([trimmedBase] + additions).filter { !$0.isEmpty }.joined(separator: "\n\n")
        return merged.isEmpty ? nil : merged
    }

    private func tryPutCustomFieldsBestEffort(
        taskId: Int,
        customFields: [String: String],
        customFieldFallbackNames: [String: String],
        numericFieldKeys: [String]
    ) async {
        let nonEmpty = customFields.filter { !$0.key.isEmpty && !$0.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        guard !nonEmpty.isEmpty else { return }
        _ = try? await api.updateTask(
            taskId: taskId,
            statusId: nil,
            fileTokens: nil,
            comment: nil,
            customFields: nonEmpty,
            customFieldFallbackNames: customFieldFallbackNames,
            numericFieldKeys: numericFieldKeys,
            stageLabel: "доп. поля отдельно"
        )
    }

    private func verifyAndEnsureTargetStatus(taskId: Int, targetStatusId: Int) async throws {
        func isAtTarget(_ detail: TicketDetail) -> Bool {
            if detail.statusId == targetStatusId { return true }
            return detail.isCurrentlyRepaired
        }

        guard let initialDetail = try? await loadTicketDetailFast(taskId: taskId) else { return }
        if isAtTarget(initialDetail) { return }

        let statusComment = statusesById[targetStatusId]?.IsCommentRequired == true
            ? "Статус обновлён на «Починил»"
            : nil
        _ = try? await api.updateTask(
            taskId: taskId,
            statusId: targetStatusId,
            fileTokens: nil,
            comment: statusComment,
            stageLabel: "проверка смены статуса"
        )
        var currentDetail = (try? await loadTicketDetailFast(taskId: taskId)) ?? initialDetail
        if isAtTarget(currentDetail) { return }

        var curId = currentDetail.statusId
        var transitions = currentDetail.availableTransitions
        var triedIds = Set<Int>()
        for _ in 0..<2 {
            let prioritized = IntraDomainLogic.prioritizeTransitions(transitions)
            let intermediate = prioritized.first {
                $0.id != curId && !triedIds.contains($0.id) && IntraDomainLogic.isDirectRepairedEligibleStatus($0.name)
            } ?? prioritized.first {
                $0.id != curId && !triedIds.contains($0.id)
            }
            guard let step = intermediate else { break }
            triedIds.insert(step.id)
            do {
                try await transitionTicketStatus(taskId: taskId, targetStatusId: step.id)
                _ = try? await api.updateTask(
                    taskId: taskId,
                    statusId: targetStatusId,
                    fileTokens: nil,
                    comment: statusComment,
                    stageLabel: "смена статуса после \(step.name)"
                )
                currentDetail = (try? await loadTicketDetailFast(taskId: taskId)) ?? currentDetail
                if isAtTarget(currentDetail) { return }
                curId = currentDetail.statusId
                transitions = currentDetail.availableTransitions
            } catch {
                break
            }
        }

        if let userId = currentSession?.userId {
            let cleaned = OfflineStore.shared.loadAppCompletedRepaired(userId: userId).filter { $0.id != taskId }
            OfflineStore.shared.saveAppCompletedRepaired(userId: userId, tickets: cleaned)
        }
        let finalDetail = (try? await loadTicketDetailFast(taskId: taskId)) ?? currentDetail
        if isAtTarget(finalDetail) { return }
        let avail = finalDetail.availableTransitions.map(\.name).filter { !$0.isEmpty }.joined(separator: ", ")
        throw IntraApiError.invalidPayload(
            "Данные сохранены, но сервер оставил заявку в статусе «\(finalDetail.statusName)» вместо «Починил»" +
            (avail.isEmpty ? "" : ". Доступные переходы: \(avail)")
        )
    }

    private func putTaskWithResilience(
        taskId: Int,
        newStatusId: Int?,
        fileTokens: String?,
        comment: String?,
        availableTransitions: [AvailableStatusTransition],
        currentStatusId: Int?,
        customFields: [String: String],
        customFieldFallbackNames: [String: String],
        numericFieldKeys: [String],
        extraCustomFieldsCommentLines: [String]
    ) async throws {
        let hasCustomFields = customFields.contains { !$0.key.isEmpty && !$0.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        func isRetryableHttpError(_ err: IntraApiError) -> Bool {
            if case .http(let code, _) = err {
                return code == 400 || code == 403 || code == 500
            }
            return false
        }

        func runResilientPut() async throws {
            // Stage 0 + 1: full PUT with typed numeric JSON & combo display-name fallback
            var latestError: Error
            do {
                try await api.updateTask(
                    taskId: taskId,
                    statusId: newStatusId,
                    fileTokens: fileTokens,
                    comment: comment,
                    customFields: customFields,
                    customFieldFallbackNames: customFieldFallbackNames,
                    numericFieldKeys: numericFieldKeys,
                    stageLabel: "основное сохранение"
                )
                return
            } catch let err as IntraApiError {
                guard isRetryableHttpError(err) else { throw err }
                latestError = err
            }

            // Stage 2: decouple custom fields from core task PUT
            let coreComment = mergeFallbackLinesIntoComment(comment, extraLines: extraCustomFieldsCommentLines)
            if hasCustomFields {
                do {
                    try await api.updateTask(
                        taskId: taskId,
                        statusId: newStatusId,
                        fileTokens: fileTokens,
                        comment: coreComment,
                        stageLabel: "сохранение без доп. полей"
                    )
                    await tryPutCustomFieldsBestEffort(
                        taskId: taskId,
                        customFields: customFields,
                        customFieldFallbackNames: customFieldFallbackNames,
                        numericFieldKeys: numericFieldKeys
                    )
                    return
                } catch let err as IntraApiError {
                    guard isRetryableHttpError(err) else { throw err }
                    latestError = err
                }
            }

            // Stage 3: intermediate workflow transitions when server rejects direct status change
            if newStatusId != nil {
                var curStatusId = currentStatusId
                var transitions = availableTransitions
                if transitions.isEmpty {
                    let fresh = try? await loadTicketDetailFast(taskId: taskId)
                    transitions = fresh?.availableTransitions ?? []
                    if curStatusId == nil { curStatusId = fresh?.statusId }
                }
                var triedIds = Set<Int>()
                for hop in 0..<2 {
                    let prioritized = IntraDomainLogic.prioritizeTransitions(transitions)
                    let intermediate = prioritized.first {
                        $0.id != curStatusId && !triedIds.contains($0.id) && IntraDomainLogic.isDirectRepairedEligibleStatus($0.name)
                    } ?? prioritized.first {
                        $0.id != curStatusId && !triedIds.contains($0.id)
                    }
                    guard let step = intermediate else { break }
                    triedIds.insert(step.id)
                    do {
                        try await transitionTicketStatus(taskId: taskId, targetStatusId: step.id)
                    } catch {
                        break
                    }
                    do {
                        try await api.updateTask(
                            taskId: taskId,
                            statusId: newStatusId,
                            fileTokens: fileTokens,
                            comment: comment,
                            customFields: customFields,
                            customFieldFallbackNames: customFieldFallbackNames,
                            numericFieldKeys: numericFieldKeys,
                            stageLabel: "после промежуточного статуса (\(step.name))"
                        )
                        return
                    } catch let hopErr as IntraApiError {
                        guard isRetryableHttpError(hopErr) else { throw hopErr }
                        latestError = hopErr
                        if hasCustomFields {
                            do {
                                try await api.updateTask(
                                    taskId: taskId,
                                    statusId: newStatusId,
                                    fileTokens: fileTokens,
                                    comment: coreComment,
                                    stageLabel: "без доп. полей после статуса (\(step.name))"
                                )
                                await tryPutCustomFieldsBestEffort(
                                    taskId: taskId,
                                    customFields: customFields,
                                    customFieldFallbackNames: customFieldFallbackNames,
                                    numericFieldKeys: numericFieldKeys
                                )
                                return
                            } catch let hopCoreErr as IntraApiError {
                                guard isRetryableHttpError(hopCoreErr) else { throw hopCoreErr }
                                latestError = hopCoreErr
                            }
                        }
                        if hop == 1 { break }
                        curStatusId = step.id
                        let fresh = try? await loadTicketDetailFast(taskId: taskId)
                        transitions = fresh?.availableTransitions ?? []
                    }
                }
            }

            // Stage 4: split FileTokens + Comment PUT from StatusId PUT
            if let tokens = fileTokens, !tokens.isEmpty,
               let splitComment = coreComment ?? comment, !splitComment.isEmpty,
               newStatusId != nil {
                do {
                    try await api.updateTask(
                        taskId: taskId,
                        statusId: nil,
                        fileTokens: tokens,
                        comment: splitComment,
                        stageLabel: "отдельная отправка файлов и комментария"
                    )
                    try await api.updateTask(
                        taskId: taskId,
                        statusId: newStatusId,
                        fileTokens: nil,
                        comment: "Статус обновлён после прикрепления документов",
                        stageLabel: "отдельная смена статуса"
                    )
                    if hasCustomFields {
                        await tryPutCustomFieldsBestEffort(
                            taskId: taskId,
                            customFields: customFields,
                            customFieldFallbackNames: customFieldFallbackNames,
                            numericFieldKeys: numericFieldKeys
                        )
                    }
                    return
                } catch let splitErr {
                    throw splitErr
                }
            }

            throw latestError
        }

        try await runResilientPut()
        if let targetId = newStatusId {
            try await verifyAndEnsureTargetStatus(taskId: taskId, targetStatusId: targetId)
        }
    }

    func saveTicketChanges(
        detail: TicketDetail,
        newStatusId: Int?,
        userComment: String,
        counterValue: String,
        colorCounterValue: String = "",
        serialNumber: String,
        pendingPhotos: [PendingPhoto],
        geoSnapshot: GeoAddressSnapshot?,
        noAccess: Bool = false,
        customFields: [String: String] = [:],
        customFieldFallbackNames: [String: String] = [:],
        numericCustomFieldKeys: [String] = [],
        extraCustomFieldsCommentLines: [String] = []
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
            colorCounterValue: colorCounterValue,
            serialNumber: serialNumber,
            photoCounts: counts,
            geo: geoSnapshot,
            noAccess: noAccess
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
            try await putTaskWithResilience(
                taskId: detail.id,
                newStatusId: newStatusId,
                fileTokens: tokens,
                comment: comment,
                availableTransitions: detail.availableTransitions,
                currentStatusId: detail.statusId,
                customFields: customFields,
                customFieldFallbackNames: customFieldFallbackNames,
                numericFieldKeys: numericCustomFieldKeys,
                extraCustomFieldsCommentLines: extraCustomFieldsCommentLines
            )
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
                hasHadRepairedStatus: newStatusId != nil, isLifetimeChecked: true,
                executors: detail.executors, descriptionFull: detail.description, creatorPhone: detail.creatorPhone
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
                photos: refs,
                noAccess: noAccess,
                customFields: customFields,
                customFieldFallbackNames: customFieldFallbackNames,
                colorCounterValue: colorCounterValue,
                numericCustomFieldKeys: numericCustomFieldKeys,
                extraCustomFieldsCommentLines: extraCustomFieldsCommentLines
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
            hasHadRepairedStatus: true, isLifetimeChecked: true,
            executors: detail.executors, descriptionFull: detail.description, creatorPhone: detail.creatorPhone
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
                colorCounterValue: entry.colorCounterValue,
                serialNumber: entry.serialNumber,
                photoCounts: counts,
                geo: entry.geoSnapshot,
                deferredRecordedAtText: entry.recordedAtText,
                noAccess: entry.noAccess
            )
            do {
                let tokens = try await api.uploadTaskFiles(photos: photos)
                try await putTaskWithResilience(
                    taskId: entry.taskId,
                    newStatusId: entry.newStatusId,
                    fileTokens: tokens,
                    comment: comment,
                    availableTransitions: [],
                    currentStatusId: nil,
                    customFields: entry.customFields,
                    customFieldFallbackNames: entry.customFieldFallbackNames,
                    numericFieldKeys: entry.numericCustomFieldKeys,
                    extraCustomFieldsCommentLines: entry.extraCustomFieldsCommentLines
                )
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
