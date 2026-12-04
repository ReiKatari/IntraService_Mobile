import Foundation

enum IntraConfig {
    static let fixedBaseURL = "https://intra.lantaservice.com"
    static let serverDisplayHost = "intra.lantaservice.com"
    static let appVersion: String = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "2.9.2"
    static let allowedListStatusNames: Set<String> = [
        "доведена до сп",
        "направлен си",
        "в работе",
        "эскалация исполнителю"
    ]
    static let directRepairedEligibleStatusNames: Set<String> = [
        "доведена до сп",
        "направлен си",
        "в работе",
        "эскалация исполнителю",
        "требуется документ",
        "требуются документы"
    ]
    static let repairedStatusName = "Починил"
    static let repairedStatusKeyword = "починил"
}

// MARK: - API DTOs

struct CurrentUserDto: Codable {
    let Id: Int
    let Login: String?
    let Name: String?
    let Email: String?
    let Phone: String?
    let MobilePhone: String?
    let Position: String?
    let CompanyId: Int?
    let RoleId: Int?
    let RoleType: Int?
    let IsArchive: Bool?
}

struct TaskStatusDto: Codable, Equatable {
    let Id: Int
    let Name: String
    let IsInitial: Bool?
    let IsCommentRequired: Bool?
    let IsFinal: Bool?
    let IsFixed: Bool?

    init(
        Id: Int,
        Name: String,
        IsInitial: Bool? = nil,
        IsCommentRequired: Bool? = nil,
        IsFinal: Bool? = nil,
        IsFixed: Bool? = nil
    ) {
        self.Id = Id
        self.Name = Name
        self.IsInitial = IsInitial
        self.IsCommentRequired = IsCommentRequired
        self.IsFinal = IsFinal
        self.IsFixed = IsFixed
    }
}

struct PaginatorDto: Codable {
    let Count: Int?
    let Page: Int?
    let PageCount: Int?
    let PageSize: Int?
    let CountOnPage: Int?
}

/// IntraService may return Paginator either as an object or a 1-element array.
enum PaginatorContainer: Codable {
    case single(PaginatorDto)
    case list([PaginatorDto])

    var value: PaginatorDto? {
        switch self {
        case .single(let d): return d
        case .list(let arr): return arr.first
        }
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let single = try? container.decode(PaginatorDto.self) {
            self = .single(single)
        } else if let arr = try? container.decode([PaginatorDto].self) {
            self = .list(arr)
        } else {
            self = .list([])
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .single(let d): try container.encode(d)
        case .list(let arr): try container.encode(arr)
        }
    }
}

struct TaskSummaryDto: Codable {
    let Id: Int
    let Name: String?
    let Description: String?
    let StatusId: Int?
    let StatusName: String?
    let StatusIsFinal: Bool?
    let PriorityId: Int?
    let PriorityName: String?
    let ServiceId: Int?
    let ServiceName: String?
    let TypeId: Int?
    let TaskTypeId: Int?
    let Categories: String?
    let TypeName: String?
    let Created: String?
    let Changed: String?
    let Deadline: String?
    let Closed: String?
    let Creator: String?
    let CreatorPhone: String?
    let CreatorMobilePhone: String?
    let Executors: String?
    let ObserverIds: String?
    let Observers: String?
    let FileIds: String?
    let FileNames: String?
    let Files: String?
    let ResolutionOverdue: Bool?
}

struct TaskListResponseDto: Codable {
    let Tasks: [TaskSummaryDto]?
    let Statuses: [TaskStatusDto]?
    let Paginator: PaginatorContainer?
}

struct TaskStatusSimpleViewDto: Codable {
    let Id: Int
    let Name: String?
}

struct UserTaskRightsDto: Codable {
    let Status: Int?
    let Files: Int?
    let Comment: Int?
    let ToStatuses: [TaskStatusSimpleViewDto]?
}

struct TaskFormDto: Codable {
    let Task: TaskSummaryDto?
    let Statuses: [TaskStatusDto]?
    let UserTaskRights: UserTaskRightsDto?
}

struct TaskLifetimeResponseDto: Codable {
    let TaskLifetimes: [[String: AnyCodableValue]]?
    let Statuses: [TaskStatusDto]?
}

struct UpdateTaskRequestDto: Codable {
    let StatusId: Int?
    let FileTokens: String?
    let Comment: String?
}

enum AnyCodableValue: Codable {
    case string(String)
    case int(Int)
    case double(Double)
    case bool(Bool)
    case null
    case other

    var stringValue: String? {
        switch self {
        case .string(let s): return s
        case .int(let i): return String(i)
        case .double(let d): return String(d)
        case .bool(let b): return b ? "true" : "false"
        case .null, .other: return nil
        }
    }

    var intValue: Int? {
        switch self {
        case .int(let i): return i
        case .string(let s): return Int(s)
        case .double(let d): return Int(d)
        default: return nil
        }
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let i = try? container.decode(Int.self) {
            self = .int(i)
        } else if let d = try? container.decode(Double.self) {
            self = .double(d)
        } else if let b = try? container.decode(Bool.self) {
            self = .bool(b)
        } else if let s = try? container.decode(String.self) {
            self = .string(s)
        } else {
            self = .other
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let s): try container.encode(s)
        case .int(let i): try container.encode(i)
        case .double(let d): try container.encode(d)
        case .bool(let b): try container.encode(b)
        case .null, .other: try container.encodeNil()
        }
    }
}

// MARK: - Domain Models

struct UserSession: Codable, Equatable {
    let baseUrl: String
    let login: String
    let password: String
    let authCookieHeader: String?
    let userId: Int
    let displayName: String
    let email: String?
    let phone: String?
    let position: String?
    let roleType: Int?
}

enum PhotoDocumentType: String, Codable, CaseIterable, Identifiable {
    case avr = "AVR"
    case testList = "TEST_LIST"
    case configList = "CONFIG_LIST"

    var id: String { rawValue }

    var shortTitle: String {
        switch self {
        case .avr: return "АВР"
        case .testList: return "Тест-лист"
        case .configList: return "Лист конфигурации"
        }
    }

    var fullTitle: String {
        switch self {
        case .avr: return "Акт выполненных работ"
        case .testList: return "Тест-лист печати"
        case .configList: return "Лист конфигурации"
        }
    }

    var descriptionText: String {
        switch self {
        case .avr: return "Обязательно. Счётчик копий на бланке определяется автоматически"
        case .testList: return "Обязательно. Подтверждение качества печати после работ"
        case .configList: return "При необходимости. Сетевые и системные параметры устройства"
        }
    }

    var filePrefix: String {
        switch self {
        case .avr: return "AVR"
        case .testList: return "TestList"
        case .configList: return "ConfigList"
        }
    }

    var isRequired: Bool {
        switch self {
        case .avr, .testList: return true
        case .configList: return false
        }
    }

    var captureButtonLabel: String {
        switch self {
        case .avr: return "Снять АВР"
        case .testList: return "Снять ТЛ"
        case .configList: return "Снять ЛК"
        }
    }
}

enum TicketTab: String, CaseIterable, Identifiable {
    case inWork = "IN_WORK"
    case completed = "COMPLETED"
    case requiresDocument = "REQUIRES_DOCUMENT"
    case observer = "OBSERVER"
    case closed = "CLOSED"
    case rejected = "REJECTED"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .inWork: return "В работе"
        case .completed: return "Выполнено"
        case .requiresDocument: return "Требуется документ"
        case .observer: return "В наблюдателях"
        case .closed: return "Закрытые"
        case .rejected: return "Отклонена"
        }
    }
}

enum TicketFilter: String, CaseIterable, Identifiable {
    case all = "ALL"
    case requiresDocument = "REQUIRES_DOCUMENT"
    case observer = "OBSERVER"
    case closed = "CLOSED"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .all: return "Все"
        case .requiresDocument: return "Требуется документ"
        case .observer: return "В наблюдателях"
        case .closed: return "Закрытые"
        }
    }

    var iconName: String {
        switch self {
        case .all: return "list.bullet"
        case .requiresDocument: return "doc.badge.exclamationmark"
        case .observer: return "eye"
        case .closed: return "archivebox"
        }
    }
}

struct TaskAttachment: Identifiable, Codable, Equatable {
    let id: String
    let name: String
    let isImage: Bool
    let url: String
}

struct TicketItem: Identifiable, Codable, Equatable {
    let id: Int
    let name: String
    let descriptionPreview: String
    let statusId: Int?
    let statusName: String
    let priorityId: Int?
    let priorityName: String
    let serviceName: String
    let creatorName: String
    let createdText: String
    let changedText: String
    let changedRaw: String
    let deadlineText: String
    let deadlineRaw: String
    let isOverdue: Bool
    let attachmentCount: Int
    let hasHadRepairedStatus: Bool
    let isLifetimeChecked: Bool
    let executors: String
    let descriptionFull: String
    let creatorPhone: String?
    let categories: String
    let typeName: String
    let isClosed: Bool
    let isRejected: Bool
    let hasAvrAttached: Bool
    let isObserverTicket: Bool

    init(
        id: Int,
        name: String,
        descriptionPreview: String,
        statusId: Int?,
        statusName: String,
        priorityId: Int?,
        priorityName: String,
        serviceName: String,
        creatorName: String,
        createdText: String,
        changedText: String,
        changedRaw: String,
        deadlineText: String,
        deadlineRaw: String = "",
        isOverdue: Bool,
        attachmentCount: Int,
        hasHadRepairedStatus: Bool,
        isLifetimeChecked: Bool,
        executors: String = "",
        descriptionFull: String = "",
        creatorPhone: String? = nil,
        categories: String = "",
        typeName: String = "",
        isClosed: Bool = false,
        isRejected: Bool = false,
        hasAvrAttached: Bool = false,
        isObserverTicket: Bool = false
    ) {
        self.id = id
        self.name = name
        self.descriptionPreview = descriptionPreview
        self.statusId = statusId
        self.statusName = statusName
        self.priorityId = priorityId
        self.priorityName = priorityName
        self.serviceName = serviceName
        self.creatorName = creatorName
        self.createdText = createdText
        self.changedText = changedText
        self.changedRaw = changedRaw
        self.deadlineText = deadlineText
        self.deadlineRaw = deadlineRaw
        self.isOverdue = isOverdue
        self.attachmentCount = attachmentCount
        self.hasHadRepairedStatus = hasHadRepairedStatus
        self.isLifetimeChecked = isLifetimeChecked
        self.executors = executors
        self.descriptionFull = descriptionFull
        self.creatorPhone = creatorPhone
        self.categories = categories
        self.typeName = typeName
        self.isClosed = isClosed
        self.isRejected = isRejected
        self.hasAvrAttached = hasAvrAttached
        self.isObserverTicket = isObserverTicket
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        descriptionPreview = try c.decodeIfPresent(String.self, forKey: .descriptionPreview) ?? ""
        statusId = try c.decodeIfPresent(Int.self, forKey: .statusId)
        statusName = try c.decodeIfPresent(String.self, forKey: .statusName) ?? ""
        priorityId = try c.decodeIfPresent(Int.self, forKey: .priorityId)
        priorityName = try c.decodeIfPresent(String.self, forKey: .priorityName) ?? ""
        serviceName = try c.decodeIfPresent(String.self, forKey: .serviceName) ?? ""
        creatorName = try c.decodeIfPresent(String.self, forKey: .creatorName) ?? ""
        createdText = try c.decodeIfPresent(String.self, forKey: .createdText) ?? ""
        changedText = try c.decodeIfPresent(String.self, forKey: .changedText) ?? ""
        changedRaw = try c.decodeIfPresent(String.self, forKey: .changedRaw) ?? ""
        deadlineText = try c.decodeIfPresent(String.self, forKey: .deadlineText) ?? ""
        deadlineRaw = try c.decodeIfPresent(String.self, forKey: .deadlineRaw) ?? ""
        isOverdue = try c.decodeIfPresent(Bool.self, forKey: .isOverdue) ?? false
        attachmentCount = try c.decodeIfPresent(Int.self, forKey: .attachmentCount) ?? 0
        hasHadRepairedStatus = try c.decodeIfPresent(Bool.self, forKey: .hasHadRepairedStatus) ?? false
        isLifetimeChecked = try c.decodeIfPresent(Bool.self, forKey: .isLifetimeChecked) ?? false
        executors = try c.decodeIfPresent(String.self, forKey: .executors) ?? ""
        descriptionFull = try c.decodeIfPresent(String.self, forKey: .descriptionFull) ?? ""
        creatorPhone = try c.decodeIfPresent(String.self, forKey: .creatorPhone)
        categories = try c.decodeIfPresent(String.self, forKey: .categories) ?? ""
        typeName = try c.decodeIfPresent(String.self, forKey: .typeName) ?? ""
        isClosed = try c.decodeIfPresent(Bool.self, forKey: .isClosed) ?? false
        isRejected = try c.decodeIfPresent(Bool.self, forKey: .isRejected) ?? false
        hasAvrAttached = try c.decodeIfPresent(Bool.self, forKey: .hasAvrAttached) ?? false
        isObserverTicket = try c.decodeIfPresent(Bool.self, forKey: .isObserverTicket) ?? false
    }
}

struct TicketLifetimeEvent: Identifiable, Equatable {
    let id = UUID()
    let dateText: String
    let editorName: String
    let statusId: Int?
    let statusName: String
    let comment: String
    let addedFiles: [String]
    let removedFiles: [String]
}

struct AvailableStatusTransition: Identifiable, Equatable, Hashable {
    let id: Int
    let name: String
}

struct TaskTypeComboBoxOption: Codable, Equatable, Identifiable, Hashable {
    let id: Int
    let name: String
    let parentId: Int?
    let path: String

    init(id: Int, name: String, parentId: Int? = nil, path: String = "") {
        self.id = id
        self.name = name
        self.parentId = parentId
        self.path = path
    }
}

struct TaskTypeFieldDef: Codable, Equatable, Identifiable {
    let id: Int
    let name: String
    let fieldTypeId: Int
    let isRequired: Bool
    let defaultValue: String
    let rights: Int
    let options: [TaskTypeComboBoxOption]

    init(
        id: Int,
        name: String,
        fieldTypeId: Int = 1,
        isRequired: Bool = false,
        defaultValue: String = "",
        rights: Int = 0,
        options: [TaskTypeComboBoxOption] = []
    ) {
        self.id = id
        self.name = name
        self.fieldTypeId = fieldTypeId
        self.isRequired = isRequired
        self.defaultValue = defaultValue
        self.rights = rights
        self.options = options
    }
}

struct TicketPartItemRow: Codable, Equatable, Identifiable {
    var id: String
    var partNumber: String
    var ut: String
    var quantity: String

    init(id: String = UUID().uuidString, partNumber: String = "", ut: String = "", quantity: String = "") {
        self.id = id
        self.partNumber = partNumber
        self.ut = ut
        self.quantity = quantity
    }

    var isBlankRow: Bool {
        partNumber.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        ut.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        quantity.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var isQuantityPositive: Bool {
        let trimmed = quantity.trimmingCharacters(in: .whitespacesAndNewlines)
        return (Int(trimmed) ?? 0) > 0
    }

    var isCompleteRow: Bool {
        !partNumber.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        !ut.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        isQuantityPositive
    }

    var isIncompleteRow: Bool {
        !isBlankRow && !isCompleteRow
    }
}

struct TicketCustomFieldsMeta: Equatable {
    let typeId: Int?
    let serviceId: Int?
    let typeName: String
    let partNumberField: TaskTypeFieldDef?
    let utField: TaskTypeFieldDef?
    let quantityField: TaskTypeFieldDef?
    let combinedItemsField: TaskTypeFieldDef?
    let warehouseField: TaskTypeFieldDef?
    let bwCounterField: TaskTypeFieldDef?
    let colorCounterField: TaskTypeFieldDef?
    let initialFieldValues: [Int: String]

    init(
        typeId: Int? = nil,
        serviceId: Int? = nil,
        typeName: String = "",
        partNumberField: TaskTypeFieldDef? = nil,
        utField: TaskTypeFieldDef? = nil,
        quantityField: TaskTypeFieldDef? = nil,
        combinedItemsField: TaskTypeFieldDef? = nil,
        warehouseField: TaskTypeFieldDef? = nil,
        bwCounterField: TaskTypeFieldDef? = nil,
        colorCounterField: TaskTypeFieldDef? = nil,
        initialFieldValues: [Int: String] = [:]
    ) {
        self.typeId = typeId
        self.serviceId = serviceId
        self.typeName = typeName
        self.partNumberField = partNumberField
        self.utField = utField
        self.quantityField = quantityField
        self.combinedItemsField = combinedItemsField
        self.warehouseField = warehouseField
        self.bwCounterField = bwCounterField
        self.colorCounterField = colorCounterField
        self.initialFieldValues = initialFieldValues
    }
}

struct WarehouseSelectionState: Equatable {
    let visibleOptions: [TaskTypeComboBoxOption]
    let selectedOption: TaskTypeComboBoxOption?
    let autoSelected: Bool
    let usingGeneralFallback: Bool
    let shouldEnableOtherWarehouse: Bool

    init(
        visibleOptions: [TaskTypeComboBoxOption] = [],
        selectedOption: TaskTypeComboBoxOption? = nil,
        autoSelected: Bool = false,
        usingGeneralFallback: Bool = false,
        shouldEnableOtherWarehouse: Bool = false
    ) {
        self.visibleOptions = visibleOptions
        self.selectedOption = selectedOption
        self.autoSelected = autoSelected
        self.usingGeneralFallback = usingGeneralFallback
        self.shouldEnableOtherWarehouse = shouldEnableOtherWarehouse
    }
}

struct CustomFieldsPayloadResult: Equatable {
    let fieldValues: [String: String]
    let comboNameFallbacks: [String: String]
    let numericFieldKeys: [String]
    let fallbackCommentLines: [String]
    let humanFallbackLines: [String]

    init(
        fieldValues: [String: String] = [:],
        comboNameFallbacks: [String: String] = [:],
        numericFieldKeys: [String] = [],
        fallbackCommentLines: [String] = [],
        humanFallbackLines: [String] = []
    ) {
        self.fieldValues = fieldValues
        self.comboNameFallbacks = comboNameFallbacks
        self.numericFieldKeys = numericFieldKeys
        self.fallbackCommentLines = fallbackCommentLines
        self.humanFallbackLines = humanFallbackLines
    }
}

struct TicketDetail: Identifiable, Equatable {
    let id: Int
    let name: String
    let description: String
    let statusId: Int?
    let statusName: String
    let priorityName: String
    let serviceName: String
    let categories: String
    let typeName: String
    let isCartridgeCategory: Bool
    let typeId: Int?
    let serviceId: Int?
    let customFieldsMeta: TicketCustomFieldsMeta
    let creatorName: String
    let creatorPhone: String?
    let executors: String
    let createdText: String
    let changedText: String
    let deadlineText: String
    let isOverdue: Bool
    let isCurrentlyRepaired: Bool
    let hasHadRepairedStatus: Bool
    let canSetRepaired: Bool
    let repairedStatusId: Int?
    let repairedStatusName: String
    let isCommentRequiredForRepaired: Bool
    let repairedUnavailableReason: String?
    let canAttachFiles: Bool
    let canComment: Bool
    let attachments: [TaskAttachment]
    let history: [TicketLifetimeEvent]
    let addressText: String
    let availableTransitions: [AvailableStatusTransition]
}

struct PendingPhoto: Identifiable, Equatable {
    let id: String
    let fileURL: URL
    var nameWithoutExt: String
    let sizeBytes: Int64
    var documentType: PhotoDocumentType
    let createdAtEpochMs: Int64
}

struct GeoAddressSnapshot: Codable, Equatable {
    var latitude: Double
    var longitude: Double
    var accuracyMeters: Double
    var capturedAtEpochMs: Int64
    var capturedAtText: String
    var sourceLabel: String
    var postalCode: String
    var region: String
    var district: String
    var suburb: String
    var locality: String
    var street: String
    var houseNumber: String
    var fullAddress: String
    var addressResolved: Bool
    var jammerSuspected: Bool
    var warningNote: String?
    var placeName: String
    var altitudeMeters: Double?
    var providerCount: Int
    var geocoderProvider: String
    var entrance: String

    func formatCoordinates() -> String {
        String(format: "%.6f, %.6f", locale: Locale(identifier: "en_US_POSIX"), latitude, longitude)
    }

    func accuracyQualityLabel() -> String {
        if accuracyMeters <= 0 { return "не указана" }
        if accuracyMeters <= 30 { return "высокая" }
        if accuracyMeters <= 80 { return "средняя" }
        return "приблизительная"
    }

    func formatSummaryForComment() -> String {
        var lines: [String] = []
        let addressPart = fullAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        if !addressPart.isEmpty {
            let cleanEntrance = entrance.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleanEntrance.isEmpty && !addressPart.localizedCaseInsensitiveContains("подъезд") {
                lines.append("Геолокация: \(addressPart), подъезд \(cleanEntrance)")
            } else {
                lines.append("Геолокация: \(addressPart)")
            }
        } else {
            lines.append("Геолокация: адрес уточняется (офлайн)")
        }
        let cleanPlace = placeName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanPlace.isEmpty && !addressPart.localizedCaseInsensitiveContains(cleanPlace) {
            lines.append("Объект: \(cleanPlace)")
        }
        let accText = accuracyMeters > 0
            ? "~\(Int(accuracyMeters.rounded())) м (\(accuracyQualityLabel()))"
            : "не указана"
        lines.append("Координаты: \(formatCoordinates()) (точность \(accText), источник: \(sourceLabel), время: \(capturedAtText))")
        if let note = warningNote?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
            lines.append("Примечание по навигации: \(note)")
        }
        return lines.joined(separator: "\n")
    }
}

struct PendingOutboxPhotoRef: Codable, Equatable {
    let id: String
    let fileName: String
    let nameWithoutExt: String
    let documentType: PhotoDocumentType
}

struct PendingOutboxEntry: Codable, Identifiable, Equatable {
    var id: String { "\(userId):\(taskId)" }
    let taskId: Int
    let userId: Int
    let taskTitle: String
    let newStatusId: Int?
    let repairedStatusName: String
    let ticketSnapshot: TicketItem?
    let userComment: String
    let counterValue: String
    let serialNumber: String
    let photoCounts: [String: Int]
    let geoSnapshot: GeoAddressSnapshot?
    let recordedAtEpochMs: Int64
    let recordedAtText: String
    var attemptCount: Int
    var lastError: String?
    let photos: [PendingOutboxPhotoRef]
    let noAccess: Bool
    let customFields: [String: String]
    let customFieldFallbackNames: [String: String]
    let colorCounterValue: String
    let numericCustomFieldKeys: [String]
    let extraCustomFieldsCommentLines: [String]

    init(
        taskId: Int,
        userId: Int,
        taskTitle: String,
        newStatusId: Int?,
        repairedStatusName: String,
        ticketSnapshot: TicketItem?,
        userComment: String,
        counterValue: String,
        serialNumber: String,
        photoCounts: [String: Int],
        geoSnapshot: GeoAddressSnapshot?,
        recordedAtEpochMs: Int64,
        recordedAtText: String,
        attemptCount: Int,
        lastError: String?,
        photos: [PendingOutboxPhotoRef],
        noAccess: Bool = false,
        customFields: [String: String] = [:],
        customFieldFallbackNames: [String: String] = [:],
        colorCounterValue: String = "",
        numericCustomFieldKeys: [String] = [],
        extraCustomFieldsCommentLines: [String] = []
    ) {
        self.taskId = taskId
        self.userId = userId
        self.taskTitle = taskTitle
        self.newStatusId = newStatusId
        self.repairedStatusName = repairedStatusName
        self.ticketSnapshot = ticketSnapshot
        self.userComment = userComment
        self.counterValue = counterValue
        self.serialNumber = serialNumber
        self.photoCounts = photoCounts
        self.geoSnapshot = geoSnapshot
        self.recordedAtEpochMs = recordedAtEpochMs
        self.recordedAtText = recordedAtText
        self.attemptCount = attemptCount
        self.lastError = lastError
        self.photos = photos
        self.noAccess = noAccess
        self.customFields = customFields
        self.customFieldFallbackNames = customFieldFallbackNames
        self.colorCounterValue = colorCounterValue
        self.numericCustomFieldKeys = numericCustomFieldKeys
        self.extraCustomFieldsCommentLines = extraCustomFieldsCommentLines
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        taskId = try c.decode(Int.self, forKey: .taskId)
        userId = try c.decode(Int.self, forKey: .userId)
        taskTitle = try c.decode(String.self, forKey: .taskTitle)
        newStatusId = try c.decodeIfPresent(Int.self, forKey: .newStatusId)
        repairedStatusName = try c.decode(String.self, forKey: .repairedStatusName)
        ticketSnapshot = try c.decodeIfPresent(TicketItem.self, forKey: .ticketSnapshot)
        userComment = try c.decode(String.self, forKey: .userComment)
        counterValue = try c.decode(String.self, forKey: .counterValue)
        serialNumber = try c.decode(String.self, forKey: .serialNumber)
        photoCounts = try c.decode([String: Int].self, forKey: .photoCounts)
        geoSnapshot = try c.decodeIfPresent(GeoAddressSnapshot.self, forKey: .geoSnapshot)
        recordedAtEpochMs = try c.decode(Int64.self, forKey: .recordedAtEpochMs)
        recordedAtText = try c.decode(String.self, forKey: .recordedAtText)
        attemptCount = try c.decode(Int.self, forKey: .attemptCount)
        lastError = try c.decodeIfPresent(String.self, forKey: .lastError)
        photos = try c.decode([PendingOutboxPhotoRef].self, forKey: .photos)
        noAccess = try c.decodeIfPresent(Bool.self, forKey: .noAccess) ?? false
        customFields = try c.decodeIfPresent([String: String].self, forKey: .customFields) ?? [:]
        customFieldFallbackNames = try c.decodeIfPresent([String: String].self, forKey: .customFieldFallbackNames) ?? [:]
        colorCounterValue = try c.decodeIfPresent(String.self, forKey: .colorCounterValue) ?? ""
        numericCustomFieldKeys = try c.decodeIfPresent([String].self, forKey: .numericCustomFieldKeys) ?? []
        extraCustomFieldsCommentLines = try c.decodeIfPresent([String].self, forKey: .extraCustomFieldsCommentLines) ?? []
    }
}

struct TicketSaveResult {
    let movedToRepairedTab: Bool
    let attachedCount: Int
    let statusChanged: Bool
    let deferred: Bool
}
