import Foundation

final class OfflineStore {
    static let shared = OfflineStore()

    private let fm = FileManager.default
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    private init() {}

    var baseDir: URL {
        let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        let dir = appSupport.appendingPathComponent("IntraServiceMobile", isDirectory: true)
        if !fm.fileExists(atPath: dir.path) {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        return dir
    }

    var tempUploadsDir: URL {
        let dir = fm.temporaryDirectory.appendingPathComponent("intra_uploads", isDirectory: true)
        if !fm.fileExists(atPath: dir.path) {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        return dir
    }

    // MARK: - Ticket Cache

    func saveTicketCache(userId: Int, tickets: [TicketItem]) {
        writeAtomic(tickets, to: baseDir.appendingPathComponent("cache_tickets_\(userId).json"))
    }

    func loadTicketCache(userId: Int) -> [TicketItem] {
        read([TicketItem].self, from: baseDir.appendingPathComponent("cache_tickets_\(userId).json")) ?? []
    }

    func saveBucketCache(userId: Int, buckets: [TicketTab: [TicketItem]]) {
        var rawMap: [String: [TicketItem]] = [:]
        for tab in TicketTab.allCases {
            rawMap[tab.rawValue] = buckets[tab] ?? []
        }
        writeAtomic(rawMap, to: baseDir.appendingPathComponent("cache_buckets_\(userId).json"))
    }

    func loadBucketCache(userId: Int) -> [TicketTab: [TicketItem]]? {
        guard let rawMap = read([String: [TicketItem]].self, from: baseDir.appendingPathComponent("cache_buckets_\(userId).json")) else {
            return nil
        }
        var out: [TicketTab: [TicketItem]] = [:]
        for tab in TicketTab.allCases {
            out[tab] = rawMap[tab.rawValue] ?? []
        }
        return out
    }

    func saveAppCompletedRepaired(userId: Int, tickets: [TicketItem]) {
        let trimmed = Array(tickets.prefix(300))
        writeAtomic(trimmed, to: baseDir.appendingPathComponent("cache_app_completed_repaired_\(userId).json"))
    }

    func loadAppCompletedRepaired(userId: Int) -> [TicketItem] {
        read([TicketItem].self, from: baseDir.appendingPathComponent("cache_app_completed_repaired_\(userId).json")) ?? []
    }

    @discardableResult
    func recordAppCompletedRepaired(userId: Int, ticket: TicketItem) -> [TicketItem] {
        var existing = loadAppCompletedRepaired(userId: userId).filter { $0.id != ticket.id }
        let updated = TicketItem(
            id: ticket.id,
            name: ticket.name,
            descriptionPreview: ticket.descriptionPreview,
            statusId: ticket.statusId,
            statusName: ticket.statusName,
            priorityId: ticket.priorityId,
            priorityName: ticket.priorityName,
            serviceName: ticket.serviceName,
            creatorName: ticket.creatorName,
            createdText: ticket.createdText,
            changedText: ticket.changedText,
            changedRaw: ticket.changedRaw,
            deadlineText: ticket.deadlineText,
            isOverdue: ticket.isOverdue,
            attachmentCount: ticket.attachmentCount,
            hasHadRepairedStatus: true,
            isLifetimeChecked: true,
            executors: ticket.executors,
            descriptionFull: ticket.descriptionFull,
            creatorPhone: ticket.creatorPhone
        )
        existing.insert(updated, at: 0)
        let capped = Array(existing.prefix(300))
        saveAppCompletedRepaired(userId: userId, tickets: capped)
        return capped
    }

    // MARK: - Status Catalog & Repaired Hint

    func saveStatusCatalog(_ statuses: [TaskStatusDto]) {
        writeAtomic(statuses, to: baseDir.appendingPathComponent("cache_statuses.json"))
    }

    func loadStatusCatalog() -> [TaskStatusDto] {
        read([TaskStatusDto].self, from: baseDir.appendingPathComponent("cache_statuses.json")) ?? []
    }

    func saveRepairedStatusHint(_ status: TaskStatusDto) {
        writeAtomic(status, to: baseDir.appendingPathComponent("repaired_status_hint.json"))
    }

    func loadRepairedStatusHint() -> TaskStatusDto? {
        read(TaskStatusDto.self, from: baseDir.appendingPathComponent("repaired_status_hint.json"))
    }

    // MARK: - Geo Caches

    func saveLastGoodGeo(_ geo: GeoAddressSnapshot) {
        writeAtomic(geo, to: baseDir.appendingPathComponent("last_good_geo.json"))
    }

    func loadLastGoodGeo() -> GeoAddressSnapshot? {
        read(GeoAddressSnapshot.self, from: baseDir.appendingPathComponent("last_good_geo.json"))
    }

    // MARK: - Outbox

    private var outboxDir: URL {
        let dir = baseDir.appendingPathComponent("pending_outbox", isDirectory: true)
        if !fm.fileExists(atPath: dir.path) {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        return dir
    }

    private var queueURL: URL {
        outboxDir.appendingPathComponent("queue.json")
    }

    func loadOutbox(userId: Int? = nil) -> [PendingOutboxEntry] {
        let list = read([PendingOutboxEntry].self, from: queueURL) ?? []
        let sorted = list.sorted { $0.recordedAtEpochMs < $1.recordedAtEpochMs }
        if let uid = userId {
            return sorted.filter { $0.userId == uid }
        }
        return sorted
    }

    func stageAndSaveOutboxEntry(_ entry: PendingOutboxEntry, sourcePhotoURLs: [URL]) -> PendingOutboxEntry {
        let taskDir = outboxDir.appendingPathComponent("task_\(entry.taskId)", isDirectory: true)
        if !fm.fileExists(atPath: taskDir.path) {
            try? fm.createDirectory(at: taskDir, withIntermediateDirectories: true)
        }
        for (idx, ref) in entry.photos.enumerated() where idx < sourcePhotoURLs.count {
            let dest = taskDir.appendingPathComponent(ref.fileName)
            if sourcePhotoURLs[idx] != dest {
                try? fm.removeItem(at: dest)
                try? fm.copyItem(at: sourcePhotoURLs[idx], to: dest)
            }
        }
        var queue = loadOutbox().filter { !($0.userId == entry.userId && $0.taskId == entry.taskId) }
        queue.append(entry)
        queue.sort { $0.recordedAtEpochMs < $1.recordedAtEpochMs }
        writeAtomic(queue, to: queueURL)
        return entry
    }

    func outboxPhotoURL(taskId: Int, fileName: String) -> URL {
        outboxDir.appendingPathComponent("task_\(taskId)", isDirectory: true).appendingPathComponent(fileName)
    }

    func removeOutboxEntry(userId: Int, taskId: Int) {
        let queue = loadOutbox().filter { !($0.userId == userId && $0.taskId == taskId) }
        writeAtomic(queue, to: queueURL)
        let taskDir = outboxDir.appendingPathComponent("task_\(taskId)", isDirectory: true)
        try? fm.removeItem(at: taskDir)
    }

    func updateOutboxEntry(_ entry: PendingOutboxEntry) {
        var queue = loadOutbox().filter { !($0.userId == entry.userId && $0.taskId == entry.taskId) }
        queue.append(entry)
        queue.sort { $0.recordedAtEpochMs < $1.recordedAtEpochMs }
        writeAtomic(queue, to: queueURL)
    }

    private func writeAtomic<T: Encodable>(_ value: T, to url: URL) {
        guard let data = try? encoder.encode(value) else { return }
        let tmp = url.appendingPathExtension("tmp")
        try? data.write(to: tmp, options: .atomic)
        try? fm.removeItem(at: url)
        try? fm.moveItem(at: tmp, to: url)
    }

    private func read<T: Decodable>(_ type: T.Type, from url: URL) -> T? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? decoder.decode(T.self, from: data)
    }
}
