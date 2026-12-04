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

    func testCartridgeCategoryRequiresTestListByDefaultAndOnlyNoAccessSkipsIt() {
        XCTAssertTrue(TaskSaveValidator.isCartridgeCategory(categories: "Замена картриджа", serviceName: "ТО"))
        XCTAssertTrue(TaskSaveValidator.isCartridgeCategory(categories: nil, serviceName: "Картриджи для МФУ"))
        XCTAssertFalse(TaskSaveValidator.isCartridgeCategory(categories: "Ремонт принтера", serviceName: "Выездной сервис"))

        let avrOnly = [
            PendingPhoto(id: "1", fileURL: URL(fileURLWithPath: "/tmp/a.jpg"), nameWithoutExt: "AVR_1", sizeBytes: 100, documentType: .avr, createdAtEpochMs: 1)
        ]
        // By default (even for cartridges without "Нет доступа"), Test-List and Counter are required
        let blocked = TaskSaveValidator.evaluate(
            pendingPhotos: avrOnly,
            existingAttachments: [],
            counterValue: "",
            hasChanges: true,
            skipTestListAndCounter: false
        )
        XCTAssertFalse(blocked.isReadyToSave)
        XCTAssertEqual(blocked.missingItems(), ["Тест-лист", "Счётчик копий"])

        // Only checking "Нет доступа" (skipTestListAndCounter: true) allows AVR-only
        let allowed = TaskSaveValidator.evaluate(
            pendingPhotos: avrOnly,
            existingAttachments: [],
            counterValue: "",
            hasChanges: true,
            skipTestListAndCounter: true
        )
        XCTAssertTrue(allowed.isReadyToSave)
        XCTAssertTrue(allowed.missingItems().isEmpty)

        let missingAvr = TaskSaveValidator.evaluate(
            pendingPhotos: [],
            existingAttachments: [],
            counterValue: "",
            hasChanges: true,
            skipTestListAndCounter: true
        )
        XCTAssertFalse(missingAvr.isReadyToSave)
        XCTAssertEqual(missingAvr.missingItems(), ["АВР"])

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
        XCTAssertEqual(Set(closedIds), Set([10]))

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

    func testWarehouseFilteringAll22OptionsAndCustomFields() {
        let realWarehouses: [TaskTypeComboBoxOption] = [
            "Даулеткалиев Ерлан Сагидулаевич (Оренбург) УТ0000114",
            "Самара СЦ оборудование для сдачи в аренду УТ0000151",
            "Согаз (СЦ МСК, Москва, Академика Сахарова, д. 10) УТ0000086",
            "Склад УСИ РусГидро Власова 51 УТ0000250",
            "Согаз Мед (СЦ МСК, Москва, 2й Южнопортовый проезд УТ0000087",
            "Промсвязьбанк (Москва ,Балчуг 3/2 /Садовническая) УТ0000228",
            "Согаз (г.Москва,Доброслободская 19) УТ0000243",
            "Промсвязьбанк (Москва, Нижегородская, д. 70) УТ0000326",
            "Р-Климат (СЦ МСК, Киржач, ул. Первомайская, д.1) УТ0000092",
            "Промсвязьбанк (СЦ МСК, Славянская пл 2/5) УТ0000213",
            "Коденко Сергей Евгеньевич - Ростов-на-Дону (УСИ) УТ0000321",
            "Шарапов Павел Алексеевич (УСИ) УТ0000288",
            "Качалов Иван (ОТC Сыктывкар) УТ0000245",
            "Хакасия ОТС УТ0000170",
            "Аврамович Эдуард Валерьевич (ОТС) УТ0000229",
            "Заблоцкий Андрей Николаевич (УСИ) УТ0000301",
            "Белоусов Анатолий Алексеевич (ОТС) УТ0000227",
            "Мельников Анатолий Викторович (Екатеринбург) УТ0000100",
            "Краснодар оборудование для сдачи в аренду УТ0000056",
            "Низамутдинов Ренат Сагетдинович (СЦ Краснодар ) УТ0000255",
            "Максименко Владислав Иванович (УСИ) УТ0000265",
            "Р-Климат (СЦ МСК, Москва, ул.Нарвская, д.21) УТ0000091"
        ].enumerated().map { idx, name in
            TaskTypeComboBoxOption(id: 1000 + idx, name: name)
        }
        let multiField = TaskTypeFieldDef(
            id: 42,
            name: "Инженер ОТС",
            fieldTypeId: 5,
            options: realWarehouses + [TaskTypeComboBoxOption(id: 2001, name: "Иванов Иван Петрович (ОТС 2) УТ0000999")]
        )
        let exactField = TaskTypeFieldDef(id: 42, name: "Инженер ОТС", fieldTypeId: 5, options: realWarehouses)

        // 1 personal match -> auto-selected
        let singleState = IntraCustomFieldsLogic.resolveWarehouseSelection(
            warehouseField: exactField,
            currentRawValue: nil,
            engineerDisplayName: "Шарапов Павел Алексеевич",
            otherWarehouse: false
        )
        XCTAssertTrue(singleState.autoSelected)
        XCTAssertEqual(singleState.selectedOption?.name, "Шарапов Павел Алексеевич (УСИ) УТ0000288")
        XCTAssertEqual(singleState.visibleOptions.count, 1)

        // Multiple personal matches -> no auto-select, list limited to personal matches
        let multiWithSameName = realWarehouses + [
            TaskTypeComboBoxOption(id: 3001, name: "Аврамович Эдуард Резерв (ОТС) УТ0000888")
        ]
        let multiFieldSame = TaskTypeFieldDef(id: 42, name: "Инженер ОТС", fieldTypeId: 5, options: multiWithSameName)
        let multiState = IntraCustomFieldsLogic.resolveWarehouseSelection(
            warehouseField: multiFieldSame,
            currentRawValue: nil,
            engineerDisplayName: "Аврамович Эдуард Валерьевич",
            otherWarehouse: false
        )
        XCTAssertFalse(multiState.autoSelected)
        XCTAssertNil(multiState.selectedOption)
        XCTAssertEqual(multiState.visibleOptions.count, 2)

        // 0 personal matches -> general warehouses only (no personal engineer warehouses)
        let generalState = IntraCustomFieldsLogic.resolveWarehouseSelection(
            warehouseField: multiField,
            currentRawValue: nil,
            engineerDisplayName: "Петров Алексей",
            otherWarehouse: false
        )
        XCTAssertTrue(generalState.usingGeneralFallback)
        XCTAssertNil(generalState.selectedOption)
        XCTAssertTrue(generalState.visibleOptions.contains { $0.name.contains("Хакасия ОТС") })
        XCTAssertTrue(generalState.visibleOptions.contains { $0.name.contains("Самара СЦ") })
        XCTAssertTrue(generalState.visibleOptions.contains { $0.name.contains("Промсвязьбанк") })
        XCTAssertFalse(generalState.visibleOptions.contains { $0.name.contains("Даулеткалиев Ерлан") })
        XCTAssertFalse(generalState.visibleOptions.contains { $0.name.contains("Иванов Иван") })

        // "Другой склад" unlocks all options
        let unlockedState = IntraCustomFieldsLogic.resolveWarehouseSelection(
            warehouseField: exactField,
            currentRawValue: nil,
            engineerDisplayName: "Петров Алексей",
            otherWarehouse: true
        )
        XCTAssertFalse(unlockedState.usingGeneralFallback)
        XCTAssertEqual(unlockedState.visibleOptions.count, 22)

        // Saved warehouse outside filtered list enables shouldEnableOtherWarehouse
        let savedOther = IntraCustomFieldsLogic.resolveWarehouseSelection(
            warehouseField: exactField,
            currentRawValue: String(realWarehouses[0].id),
            engineerDisplayName: "Шарапов Павел Алексеевич",
            otherWarehouse: false
        )
        XCTAssertTrue(savedOther.shouldEnableOtherWarehouse)
        XCTAssertEqual(savedOther.selectedOption?.id, realWarehouses[0].id)
    }

    func testCustomFieldsParsingPayload30DaysAndFilterTabSwitching() {
        let rootJson: [String: Any] = [
            "Task": [
                "Id": 555,
                "Data": "<Data><field id=\"10\">TK-1170; 106R02773</field><field id=\"11\">УТ001; УТ002</field><field id=\"12\">2; 1</field><field id=\"42\">1001</field></Data>"
            ],
            "TaskType": [
                "TaskTypeFields": [
                    ["Id": 9, "Name": "ОТС", "FieldTypeId": 5, "TaskTypeComboBoxes": [["Id": 999, "Name": "Чужой ОТС"]]],
                    ["Id": 10, "Name": "Парт-номер (артикул)", "FieldTypeId": 1],
                    ["Id": 11, "Name": "УТ", "FieldTypeId": 1],
                    ["Id": 12, "Name": "Количество", "FieldTypeId": 1],
                    ["Id": 42, "Name": "Инженер ОТС", "FieldTypeId": 5, "TaskTypeComboBoxes": [["Id": 1001, "Name": "Хакасия ОТС УТ0000170"]]]
                ]
            ]
        ]
        let defs = IntraCustomFieldsLogic.parseTaskTypeFields(rootJson: rootJson)
        let vals = IntraCustomFieldsLogic.extractCustomFieldValues(rootJson: rootJson)
        let meta = IntraCustomFieldsLogic.resolveCustomFieldsMeta(
            typeId: 7,
            serviceId: 3,
            typeName: "Выезд",
            fieldDefs: defs,
            fieldValues: vals
        )
        XCTAssertEqual(meta.warehouseField?.id, 42)
        XCTAssertEqual(meta.partNumberField?.id, 10)
        XCTAssertEqual(meta.utField?.id, 11)
        XCTAssertEqual(meta.quantityField?.id, 12)

        let parsedRows = IntraCustomFieldsLogic.parsePartRowsFromFields(meta: meta)
        XCTAssertEqual(parsedRows.count, 2)
        XCTAssertEqual(parsedRows[0].partNumber, "TK-1170")
        XCTAssertEqual(parsedRows[1].ut, "УТ002")

        let payload = IntraCustomFieldsLogic.buildCustomFieldsUpdatePayload(
            meta: meta,
            partRows: parsedRows,
            warehouseOption: meta.warehouseField?.options.first,
            includeWarehouse: true
        )
        XCTAssertEqual(payload.fieldValues["Field10"], "TK-1170; 106R02773")
        XCTAssertEqual(payload.fieldValues["Field11"], "УТ001; УТ002")
        XCTAssertEqual(payload.fieldValues["Field12"], "2; 1")
        XCTAssertEqual(payload.fieldValues["Field42"], "1001")
        XCTAssertEqual(payload.comboNameFallbacks["Field42"], "Хакасия ОТС УТ0000170")

        // 30-day retention checks
        let now = Date(timeIntervalSince1970: 1_765_000_000)
        let iso = ISO8601DateFormatter()
        let recent = iso.string(from: now.addingTimeInterval(-10 * 24 * 3600))
        let stale = iso.string(from: now.addingTimeInterval(-45 * 24 * 3600))
        XCTAssertTrue(IntraCustomFieldsLogic.isWithinLast30Days(rawDate: recent, now: now))
        XCTAssertFalse(IntraCustomFieldsLogic.isWithinLast30Days(rawDate: stale, now: now))
        XCTAssertEqual(IntraCustomFieldsLogic.thirtyDaysAgoIsoDate(now: now).count, 10)

        // Smart tab auto-switching checks
        XCTAssertTrue(IntraCustomFieldsLogic.resolveTabForFilter(filter: .closed, currentTabIsDone: false))
        XCTAssertFalse(IntraCustomFieldsLogic.resolveTabForFilter(filter: .requiresDocument, currentTabIsDone: true))
        XCTAssertTrue(IntraCustomFieldsLogic.resolveTabForFilter(filter: .observer, currentTabIsDone: false, observerOpenCount: 0, observerDoneCount: 3))
        XCTAssertFalse(IntraCustomFieldsLogic.resolveTabForFilter(filter: .observer, currentTabIsDone: true, observerOpenCount: 2, observerDoneCount: 0))
    }

    func testRejectedStatusSeparationAndGlobalSearchAcrossSixTabs() {
        XCTAssertTrue(IntraDomainLogic.isRejectedStatusName("Отклонена"))
        XCTAssertTrue(IntraDomainLogic.isRejectedStatusName("Отменена"))
        XCTAssertFalse(IntraDomainLogic.isRejectedStatusName("Закрыта"))

        let catalog = [
            TaskStatusDto(Id: 1, Name: "В работе", IsInitial: nil, IsCommentRequired: nil, IsFinal: false),
            TaskStatusDto(Id: 2, Name: "Закрыта", IsInitial: nil, IsCommentRequired: nil, IsFinal: true),
            TaskStatusDto(Id: 3, Name: "Отклонена", IsInitial: nil, IsCommentRequired: nil, IsFinal: true),
            TaskStatusDto(Id: 4, Name: "Отменена", IsInitial: nil, IsCommentRequired: nil, IsFinal: false)
        ]
        XCTAssertEqual(IntraDomainLogic.findClosedStatusIds(catalog), [2])
        XCTAssertEqual(Set(IntraDomainLogic.findRejectedStatusIds(catalog)), Set([3, 4]))

        func mkItem(_ id: Int, _ name: String, _ st: String, isRejected: Bool = false) -> TicketItem {
            TicketItem(
                id: id, name: name, descriptionPreview: "", statusId: 1, statusName: st,
                priorityId: nil, priorityName: "", serviceName: "МФУ", creatorName: "Клиент",
                createdText: "", changedText: "", changedRaw: "", deadlineText: "",
                isOverdue: false, attachmentCount: 0, hasHadRepairedStatus: false, isLifetimeChecked: true,
                isRejected: isRejected
            )
        }

        let buckets: [TicketTab: [TicketItem]] = [
            .inWork: [mkItem(10, "Термопленка", "В работе")],
            .completed: [mkItem(20, "Картридж", "Починил")],
            .requiresDocument: [mkItem(30, "Русклимат АВР", "Требуется документ")],
            .observer: [mkItem(40, "Контроль МФУ", "Направлен СИ")],
            .closed: [mkItem(50, "Архивное ТО", "Закрыта")],
            .rejected: [mkItem(60, "Русклимат отказ", "Отклонена", isRejected: true)]
        ]
        let global = IntraCustomFieldsLogic.computeUnifiedBucketsAndSearch(
            buckets: buckets,
            selectedTab: .inWork,
            searchQuery: "русклимат",
            searchScopedToTab: false
        )
        XCTAssertEqual(global.counts[.inWork], 0)
        XCTAssertEqual(global.counts[.requiresDocument], 1)
        XCTAssertEqual(global.counts[.rejected], 1)
        XCTAssertEqual(global.totalSearchMatches, 2)
        XCTAssertEqual(global.visible.map(\.id), [30, 60])

        let scoped = IntraCustomFieldsLogic.computeUnifiedBucketsAndSearch(
            buckets: buckets,
            selectedTab: .rejected,
            searchQuery: "русклимат",
            searchScopedToTab: true
        )
        XCTAssertEqual(scoped.visible.map(\.id), [60])
    }

    func testDetailedApiErrorAndDualCounters() {
        let rawErr = """
        {
          "Message": "Произошла одна или несколько ошибок.",
          "InnerException": {
            "ExceptionMessage": "Не указан Инженер ОТС"
          },
          "ModelState": {
            "Field105": ["Неверный формат числа"]
          }
        }
        """
        let formatted = IntraDomainLogic.formatDetailedApiError(
            status: 500,
            rawBody: rawErr,
            stage: "основное сохранение",
            sentKeys: ["StatusId", "Field105"]
        )
        XCTAssertTrue(formatted.contains("HTTP 500"))
        XCTAssertTrue(formatted.contains("Не указан Инженер ОТС"))
        XCTAssertTrue(formatted.contains("Field105: Неверный формат числа"))
        XCTAssertFalse(formatted.contains("Произошла одна или несколько ошибок."))

        let single = IntraDomainLogic.buildSubmissionComment(
            userComment: "Готово",
            counterValue: "358",
            serialNumber: "",
            photoCounts: [:],
            geo: nil
        ) ?? ""
        XCTAssertTrue(single.contains("Счётчик копий (АВР): 358"))

        let dual = IntraDomainLogic.buildSubmissionComment(
            userComment: "Цветное МФУ",
            counterValue: "14250",
            colorCounterValue: "6300",
            serialNumber: "",
            photoCounts: [:],
            geo: nil
        ) ?? ""
        XCTAssertTrue(dual.contains("Счётчик копий (чёрно-белый): 14 250"))
        XCTAssertTrue(dual.contains("Счётчик копий (цветной): 6 300"))

        let defs = [
            TaskTypeFieldDef(id: 201, name: "Счётчик ч/б", fieldTypeId: 2, options: []),
            TaskTypeFieldDef(id: 202, name: "Цветной счётчик", fieldTypeId: 2, options: []),
            TaskTypeFieldDef(
                id: 105,
                name: "Инженер ОТС",
                fieldTypeId: 5,
                options: [TaskTypeComboBoxOption(id: 100, name: "Склад 1")]
            )
        ]
        let meta = IntraCustomFieldsLogic.resolveCustomFieldsMeta(
            typeId: 1,
            serviceId: 2,
            typeName: "МФУ",
            fieldDefs: defs,
            fieldValues: [:]
        )
        XCTAssertEqual(meta.bwCounterField?.id, 201)
        XCTAssertEqual(meta.colorCounterField?.id, 202)

        let payload = IntraCustomFieldsLogic.buildCustomFieldsUpdatePayload(
            meta: meta,
            partRows: [],
            warehouseOption: TaskTypeComboBoxOption(id: 100, name: "Склад 1"),
            includeWarehouse: true,
            counterValue: "14 250",
            colorCounterValue: "6300"
        )
        XCTAssertEqual(payload.fieldValues["Field201"], "14250")
        XCTAssertEqual(payload.fieldValues["Field202"], "6300")
        XCTAssertTrue(payload.numericFieldKeys.contains("Field201"))
        XCTAssertTrue(payload.numericFieldKeys.contains("Field202"))
        XCTAssertTrue(payload.numericFieldKeys.contains("Field105"))
        XCTAssertTrue(payload.humanFallbackLines.contains(where: { $0.contains("Склад (Инженер ОТС): Склад 1") }))

        let avrPhoto = PendingPhoto(
            id: "1",
            fileURL: URL(fileURLWithPath: "/tmp/avr.jpg"),
            nameWithoutExt: "AVR_test",
            sizeBytes: 100,
            documentType: .avr,
            createdAtEpochMs: 1
        )
        let blockedNoRepaired = TaskSaveValidator.evaluate(
            pendingPhotos: [avrPhoto],
            existingAttachments: [],
            counterValue: "",
            hasChanges: true,
            skipTestListAndCounter: true,
            requireRepaired: true,
            isRepairedSelected: false
        )
        XCTAssertFalse(blockedNoRepaired.isReadyToSave)
        XCTAssertEqual(blockedNoRepaired.missingItems(), ["Починил"])

        let readyRepaired = TaskSaveValidator.evaluate(
            pendingPhotos: [avrPhoto],
            existingAttachments: [],
            counterValue: "",
            hasChanges: true,
            skipTestListAndCounter: true,
            requireRepaired: true,
            isRepairedSelected: true
        )
        XCTAssertTrue(readyRepaired.isReadyToSave)
        XCTAssertTrue(readyRepaired.missingItems().isEmpty)
    }

    func testIncompletePartRowsRequireAllThreeFieldsAndBlockSave() {
        let complete = TicketPartItemRow(partNumber: "Тестовый товар 1", ut: "УТ111111", quantity: "17")
        let missingQty = TicketPartItemRow(partNumber: "Тестовый товар 2", ut: "УТ222222", quantity: "")
        let zeroQty = TicketPartItemRow(partNumber: "Тестовый товар 3", ut: "УТ333333", quantity: "0")
        let blank = TicketPartItemRow()

        XCTAssertTrue(complete.isCompleteRow)
        XCTAssertFalse(complete.isIncompleteRow)
        XCTAssertFalse(missingQty.isCompleteRow)
        XCTAssertTrue(missingQty.isIncompleteRow)
        XCTAssertFalse(zeroQty.isCompleteRow)
        XCTAssertTrue(zeroQty.isIncompleteRow)
        XCTAssertTrue(blank.isBlankRow)
        XCTAssertFalse(blank.isIncompleteRow)

        let avrPhoto = PendingPhoto(
            id: "1",
            fileURL: URL(fileURLWithPath: "/tmp/avr.jpg"),
            nameWithoutExt: "AVR_test",
            sizeBytes: 100,
            documentType: .avr,
            createdAtEpochMs: 1
        )
        let blocked = TaskSaveValidator.evaluate(
            pendingPhotos: [avrPhoto],
            existingAttachments: [],
            counterValue: "",
            hasChanges: true,
            skipTestListAndCounter: true,
            requireRepaired: true,
            isRepairedSelected: true,
            hasIncompletePartRows: true
        )
        XCTAssertFalse(blocked.isReadyToSave)
        XCTAssertEqual(blocked.missingItems(), ["Товары (Парт-номер, УТ, Количество)"])

        let rootJson: [String: Any] = [
            "TaskType": [
                "TaskTypeFields": [
                    ["Id": 10, "Name": "Парт-номер (артикул)", "FieldTypeId": 1],
                    ["Id": 11, "Name": "УТ", "FieldTypeId": 1],
                    ["Id": 12, "Name": "Количество", "FieldTypeId": 1]
                ]
            ]
        ]
        let defs = IntraCustomFieldsLogic.parseTaskTypeFields(rootJson: rootJson)
        let meta = IntraCustomFieldsLogic.resolveCustomFieldsMeta(
            typeId: 7,
            serviceId: 3,
            typeName: "Выезд",
            fieldDefs: defs,
            fieldValues: [:]
        )
        let payload = IntraCustomFieldsLogic.buildCustomFieldsUpdatePayload(
            meta: meta,
            partRows: [complete, missingQty, zeroQty, blank],
            warehouseOption: nil,
            includeWarehouse: false
        )
        XCTAssertEqual(payload.fieldValues["Field10"], "Тестовый товар 1")
        XCTAssertEqual(payload.fieldValues["Field11"], "УТ111111")
        XCTAssertEqual(payload.fieldValues["Field12"], "17")
    }
}
