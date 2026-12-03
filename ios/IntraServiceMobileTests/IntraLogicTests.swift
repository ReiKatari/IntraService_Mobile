import XCTest
@testable import IntraServiceMobile

final class IntraLogicTests: XCTestCase {

    func testStatusWhitelistAllowsOnlyThreeTargetStatuses() {
        XCTAssertTrue(IntraDomainLogic.isAllowedListStatusName("Доведена до СП"))
        XCTAssertTrue(IntraDomainLogic.isAllowedListStatusName("Направлен СИ"))
        XCTAssertTrue(IntraDomainLogic.isAllowedListStatusName("Эскалация Исполнителю"))
        XCTAssertFalse(IntraDomainLogic.isAllowedListStatusName("Починил"))
        XCTAssertFalse(IntraDomainLogic.isAllowedListStatusName("Закрыта"))
    }

    func testFindBestRepairedTargetPrefersExactMatch() {
        let target = IntraDomainLogic.findBestRepairedTarget(in: [
            (id: 10, name: "Закрыта"),
            (id: 22, name: "Починил (тест)"),
            (id: 21, name: "Починил")
        ])
        XCTAssertEqual(target?.id, 21)
    }

    func testPaginatorDecodesSingleObjectAndArray() throws {
        let objData = Data("{\"PageCount\":3,\"Page\":1}".utf8)
        let arrData = Data("[{\"PageCount\":4,\"Page\":2}]".utf8)
        let p1 = try JSONDecoder().decode(PaginatorContainer.self, from: objData)
        let p2 = try JSONDecoder().decode(PaginatorContainer.self, from: arrData)
        XCTAssertEqual(p1.value?.PageCount, 3)
        XCTAssertEqual(p2.value?.PageCount, 4)
    }

    func testTaskSaveValidatorRequiresAvrTestListAndCounter() {
        let missing = TaskSaveValidator.evaluate(pendingPhotos: [], existingAttachments: [], counterValue: "", hasChanges: true)
        XCTAssertFalse(missing.isReadyToSave)
        XCTAssertEqual(missing.missingItems(), ["АВР", "Тест-лист", "Счётчик копий"])

        let ok = TaskSaveValidator.evaluate(
            pendingPhotos: [
                PendingPhoto(id: "1", fileURL: URL(fileURLWithPath: "/tmp/a.jpg"), nameWithoutExt: "AVR_1", sizeBytes: 100, documentType: .avr, createdAtEpochMs: 1),
                PendingPhoto(id: "2", fileURL: URL(fileURLWithPath: "/tmp/b.jpg"), nameWithoutExt: "TestList_1", sizeBytes: 100, documentType: .testList, createdAtEpochMs: 1)
            ],
            existingAttachments: [],
            counterValue: "2320",
            hasChanges: true
        )
        XCTAssertTrue(ok.isReadyToSave)
    }

    func testFiveMinuteLockAndPrefixRename() {
        let t0: Int64 = 1_000_000
        XCTAssertTrue(PhotoDocumentTypeLock.canChangeType(createdAtEpochMs: t0, nowEpochMs: t0 + 299_000))
        XCTAssertFalse(PhotoDocumentTypeLock.canChangeType(createdAtEpochMs: t0, nowEpochMs: t0 + 300_000))
        XCTAssertEqual(PhotoDocumentTypeLock.renamePrefix("AVR_task1_1", to: .testList), "TestList_task1_1")
    }

    func testAvrCounterParserTabularShift2320Over12() {
        let boxes = [
            OcrBoxLine(text: "Отпечатано ч/б стр. с копии", left: 20, top: 100, right: 240, bottom: 114),
            OcrBoxLine(text: "= 155", left: 320, top: 114, right: 370, bottom: 128),
            OcrBoxLine(text: "Всего напечатано страниц", left: 20, top: 122, right: 240, bottom: 136),
            OcrBoxLine(text: "= 2320", left: 320, top: 136, right: 378, bottom: 150),
            OcrBoxLine(text: "Отсканир. стр. АПД на хост", left: 20, top: 144, right: 240, bottom: 158),
            OcrBoxLine(text: "= 12", left: 320, top: 158, right: 365, bottom: 172)
        ]
        let (counter, _, _) = AvrCounterParser.evaluateBoxSets(boxes, imageWidth: 500, imageHeight: 500)
        XCTAssertEqual(counter.value, "2320")
        XCTAssertEqual(counter.confidence, .high)
    }

    func testAvrCounterParserMonotonicityRejectsSmallerTotal() {
        let lines = [
            "Отпечатано ч/б стр. с копии = 155",
            "Всего напечатано страниц = 12",
            "Количество копий = 12"
        ]
        let res = AvrCounterParser.extractCounterFromLines(lines)
        XCTAssertNil(res.value)
    }

    func testEquipmentScannerNormalizesOToZeroAndFiltersNonSerials() {
        XCTAssertEqual(EquipmentScanParser.normalizePrinterSerial("cng9d4vOg3"), "CNG9D4V0G3")
        XCTAssertTrue(EquipmentScanParser.isNonSerialLabelCode("36S2890-004", fullLine: "P/N 36S2890-004"))
        let res = EquipmentScanParser.extractLabeledSerialFromOcrLines([
            "Сведения о продукте",
            "Серийный номер продукта: CNG9D4VOG3"
        ])
        XCTAssertEqual(res?.serialNumber, "CNG9D4V0G3")
    }

    func testFileTokensAndCommentAndMergedRepairedTab() {
        XCTAssertEqual(IntraDomainLogic.extractFileTokensFromRaw("{\"FileTokens\":\"t1,t2\"}"), "t1,t2")
        XCTAssertEqual(IntraDomainLogic.extractFileTokensFromRaw("<R><FileTokens>xml1</FileTokens></R>"), "xml1")

        let geo = GeoAddressSnapshot(
            latitude: 55.946363, longitude: 37.289728, accuracyMeters: 25,
            capturedAtEpochMs: 1, capturedAtText: "02.12.2026 10:00",
            sourceLabel: "GPS", postalCode: "", region: "", district: "", suburb: "",
            locality: "Химки", street: "2-й Дачный пер.", houseNumber: "5",
            fullAddress: "г. Химки, 2-й Дачный пер., д. 5", addressResolved: true,
            jammerSuspected: false, warningNote: nil, placeName: "", altitudeMeters: nil,
            providerCount: 2, geocoderProvider: "CLGeocoder", entrance: "2"
        )
        let comment = IntraDomainLogic.buildSubmissionComment(
            userComment: "Готово",
            counterValue: "2320",
            serialNumber: "CNG9D4V0G3",
            photoCounts: [.avr: 1, .testList: 1],
            geo: geo,
            deferredRecordedAtText: "02.12.2026 10:05"
        ) ?? ""
        XCTAssertTrue(comment.contains("Счётчик копий (АВР): 2 320"))
        XCTAssertTrue(comment.contains("Серийный номер (АВР): CNG9D4V0G3"))
        XCTAssertTrue(comment.contains("Документы: АВР (1), Тест-лист (1)"))
        XCTAssertTrue(comment.contains("подъезд 2"))
        XCTAssertTrue(comment.contains("[Отложенная отправка: попытка от 02.12.2026 10:05]"))
    }

    func testEnrichToStatusesAndVpnBlockedHttpDetection() {
        let catalog: [Int: TaskStatusDto] = [
            21: TaskStatusDto(Id: 21, Name: "Починил", IsInitial: false, IsCommentRequired: false, IsFinal: false),
            22: TaskStatusDto(Id: 22, Name: "В работе", IsInitial: false, IsCommentRequired: false, IsFinal: false)
        ]
        let enriched = IntraDomainLogic.enrichToStatuses([
            TaskStatusSimpleViewDto(Id: 22, Name: ""),
            TaskStatusSimpleViewDto(Id: 21, Name: nil)
        ], statusById: catalog)
        XCTAssertEqual(enriched.first?.name, "В работе")
        XCTAssertEqual(enriched.last?.name, "Починил")
        XCTAssertEqual(IntraDomainLogic.findBestRepairedTarget(in: enriched)?.id, 21)

        XCTAssertTrue(IntraDomainLogic.isVpnBlockedHttpResponse(statusCode: 403, contentType: "text/html", vpnActive: true))
        XCTAssertTrue(IntraDomainLogic.isVpnBlockedHttpResponse(statusCode: 502, contentType: nil, vpnActive: true))
        XCTAssertFalse(IntraDomainLogic.isVpnBlockedHttpResponse(statusCode: 403, contentType: "application/json", vpnActive: true))
        XCTAssertFalse(IntraDomainLogic.isVpnBlockedHttpResponse(statusCode: 502, contentType: nil, vpnActive: false))
    }

    func testWorkflowAllowsInProgressAndPrioritizesTransitions() {
        XCTAssertTrue(IntraDomainLogic.isAllowedListStatusName("В работе"))
        XCTAssertTrue(IntraDomainLogic.isAllowedListStatusName("Направлен СИ"))
        XCTAssertTrue(IntraDomainLogic.isDirectRepairedEligibleStatus("Доведена до СП"))
        XCTAssertTrue(IntraDomainLogic.isDirectRepairedEligibleStatus("Направлен СИ"))
        XCTAssertTrue(IntraDomainLogic.isDirectRepairedEligibleStatus("В работе"))
        XCTAssertTrue(IntraDomainLogic.isDirectRepairedEligibleStatus("Эскалация Исполнителю"))
        XCTAssertFalse(IntraDomainLogic.isDirectRepairedEligibleStatus("Закрыта"))

        let ordered = IntraDomainLogic.prioritizeTransitions([
            AvailableStatusTransition(id: 30, name: "Приостановлена"),
            AvailableStatusTransition(id: 12, name: "Направлен СИ"),
            AvailableStatusTransition(id: 22, name: "В работе")
        ])
        XCTAssertEqual(ordered.map(\.name), ["В работе", "Направлен СИ", "Приостановлена"])
    }

    func testStatusCatalogMergeAndBackwardCompatibleTicketDecode() throws {
        let initial: [Int: TaskStatusDto] = [
            11: TaskStatusDto(Id: 11, Name: "Доведена до СП"),
            25: TaskStatusDto(Id: 25, Name: "Починил", IsFixed: true)
        ]
        let merged = IntraDomainLogic.mergeStatusCatalog(
            existing: initial,
            incoming: [TaskStatusDto(Id: 11, Name: "Доведена до СП")]
        )
        XCTAssertEqual(merged.count, 2)
        XCTAssertNotNil(IntraDomainLogic.findBestRepairedTarget(in: merged.values.map { ($0.Id, $0.Name) }))

        let legacyJson = Data("""
        {"id":77,"name":"Тест","descriptionPreview":"d","statusName":"В работе","priorityName":"Норм","serviceName":"ТО","creatorName":"Иванов","createdText":"02.12.2026","changedText":"02.12.2026","changedRaw":"2026-12-02","deadlineText":"03.12.2026","isOverdue":false,"attachmentCount":0,"hasHadRepairedStatus":false,"isLifetimeChecked":true}
        """.utf8)
        let decoded = try JSONDecoder().decode(TicketItem.self, from: legacyJson)
        XCTAssertEqual(decoded.executors, "")
        XCTAssertNil(decoded.creatorPhone)
    }

    func testCartridgeCategoryAndNoAccessSkipTestListAndCounter() {
        XCTAssertTrue(TaskSaveValidator.isCartridgeCategory(categories: "Замена картриджа", serviceName: "ТО"))
        XCTAssertTrue(TaskSaveValidator.isCartridgeCategory(categories: nil, serviceName: "Картриджи для МФУ"))
        XCTAssertFalse(TaskSaveValidator.isCartridgeCategory(categories: "Ремонт принтера", serviceName: "Выездной сервис"))

        let avrOnly = [
            PendingPhoto(id: "1", fileURL: URL(fileURLWithPath: "/tmp/a.jpg"), nameWithoutExt: "AVR_1", sizeBytes: 100, documentType: .avr, createdAtEpochMs: 1)
        ]
        let blocked = TaskSaveValidator.evaluate(
            pendingPhotos: avrOnly,
            existingAttachments: [],
            counterValue: "",
            hasChanges: true,
            skipTestListAndCounter: false
        )
        XCTAssertFalse(blocked.isReadyToSave)
        XCTAssertEqual(blocked.missingItems(), ["Тест-лист", "Счётчик копий"])

        let allowed = TaskSaveValidator.evaluate(
            pendingPhotos: avrOnly,
            existingAttachments: [],
            counterValue: "",
            hasChanges: true,
            skipTestListAndCounter: true
        )
        XCTAssertTrue(allowed.isReadyToSave)
        XCTAssertTrue(allowed.missingItems().isEmpty)

        let noAccessComment = IntraDomainLogic.buildSubmissionComment(
            userComment: "",
            counterValue: "",
            serialNumber: "",
            photoCounts: [.avr: 1],
            geo: nil,
            noAccess: true
        ) ?? ""
        XCTAssertTrue(noAccessComment.contains("Нет доступа к оборудованию"))
    }

    func testDeadlineUrgencyDetectorAndFilterHelpers() {
        let docIds = IntraDomainLogic.findDocumentRequiredStatusIds([
            TaskStatusDto(Id: 1, Name: "В работе"),
            TaskStatusDto(Id: 9, Name: "Требуется документ"),
            TaskStatusDto(Id: 10, Name: "Закрыта", IsFinal: true)
        ])
        XCTAssertEqual(docIds, [9])

        let closedIds = IntraDomainLogic.findClosedStatusIds([
            TaskStatusDto(Id: 1, Name: "В работе"),
            TaskStatusDto(Id: 10, Name: "Закрыта", IsFinal: false),
            TaskStatusDto(Id: 11, Name: "Отменена", IsFinal: true)
        ])
        XCTAssertEqual(Set(closedIds), Set([10, 11]))

        let now = Date(timeIntervalSince1970: 1_765_000_000)
        let iso = ISO8601DateFormatter()
        let in45Min = iso.string(from: now.addingTimeInterval(45 * 60))
        let in120Min = iso.string(from: now.addingTimeInterval(120 * 60))

        let makeItem: (Int, String, Bool, Bool) -> TicketItem = { id, dl, rep, obs in
            TicketItem(
                id: id, name: "Заявка #\(id)", descriptionPreview: "", statusId: 2, statusName: "В работе",
                priorityId: nil, priorityName: "", serviceName: "", creatorName: "",
                createdText: "", changedText: "", changedRaw: "", deadlineText: dl, deadlineRaw: dl,
                isOverdue: false, attachmentCount: 0, hasHadRepairedStatus: rep, isLifetimeChecked: true,
                isObserverTicket: obs
            )
        }

        let tickets = [
            makeItem(101, in45Min, false, false),
            makeItem(102, in120Min, false, false),
            makeItem(103, in45Min, true, false),
            makeItem(104, in45Min, false, true)
        ]

        let newOnes = DeadlineUrgencyDetector.findNewTickets(previousSeenIds: [101], currentTickets: tickets)
        XCTAssertEqual(newOnes.map(\.id), [102])

        let urgent = DeadlineUrgencyDetector.findUrgentDeadlines(
            tickets: tickets,
            now: now,
            alreadyAlertedKeys: []
        )
        XCTAssertEqual(urgent.map(\.ticket.id), [101])
        XCTAssertEqual(urgent.first?.minutesLeft, 45)
    }
}
