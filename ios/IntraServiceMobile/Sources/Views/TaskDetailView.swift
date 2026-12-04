import PhotosUI
import SwiftUI
import UIKit
import VisionKit

struct TaskDetailView: View {
    let taskId: Int
    @ObservedObject var repository: IntraRepository
    @ObservedObject var locationService: LocationService
    let onSavedSwitchToCompleted: (Bool) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var detail: TicketDetail?
    @State private var isLoading = true
    @State private var loadError: String?

    @State private var markAsRepaired = false
    @State private var commentText = ""
    @State private var pendingPhotos: [PendingPhoto] = []
    @State private var counterValue = ""
    @State private var counterSourceLabel = ""
    @State private var colorCounterValue = ""
    @State private var showColorCounter = false
    @State private var detectedCounterRoi: NormalizedCounterRect?
    @State private var serialNumber = ""
    @State private var noAccess = false
    @State private var geoSnapshot: GeoAddressSnapshot?

    @State private var partItems: [TicketPartItemRow] = [TicketPartItemRow()]
    @State private var isPartsExpanded = false
    @State private var partsEdited = false
    @State private var isWarehouseExpanded = true
    @State private var otherWarehouse = false
    @State private var selectedWarehouseOption: TaskTypeComboBoxOption?
    @State private var warehouseSelectionState = WarehouseSelectionState()
    @State private var warehouseAutoSelected = false
    @State private var warehouseManualOverride = false
    @State private var showWarehousePicker = false
    @State private var warehouseSearch = ""

    @State private var isInfoExpanded = true
    @State private var isStatusExpanded = true
    @State private var isDocsExpanded = true
    @State private var isHistoryExpanded = false
    @State private var isGeoExpanded = false
    @State private var isTransitioningStatus = false
    @State private var pendingTransitionTarget: AvailableStatusTransition?
    @State private var isSaving = false
    @State private var actionError: String?

    // Modals & pickers
    @State private var showDocScanner = false
    @State private var showFallbackCamera = false
    @State private var showPhotoPicker = false
    @State private var selectedPhotoItem: PhotosPickerItem?
    @State private var preselectedDocType: PhotoDocumentType?
    @State private var capturedRawImage: UIImage?
    @State private var showReviewSheet = false

    @State private var showManualCounterAlert = false
    @State private var manualCounterDraft = ""
    @State private var showManualColorCounterAlert = false
    @State private var manualColorCounterDraft = ""
    @State private var showCropSheet = false
    @State private var showSerialScanner = false
    @State private var showManualSerialAlert = false
    @State private var manualSerialDraft = ""
    @State private var previewImage: UIImage?
    @State private var showPreviewSheet = false

    @State private var nowEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    private let lockTimer = Timer.publish(every: 1, on: .main, in: .common).autoconnect()

    private var hasChanges: Bool {
        let initialWh = detail?.customFieldsMeta.warehouseField.flatMap {
            detail?.customFieldsMeta.initialFieldValues[$0.id]
        } ?? ""
        let whChanged = warehouseManualOverride ||
            (warehouseAutoSelected && selectedWarehouseOption != nil && initialWh.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        return !pendingPhotos.isEmpty ||
            !commentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
            markAsRepaired ||
            noAccess ||
            partsEdited ||
            whChanged ||
            TaskSaveValidator.isValidCounter(counterValue) ||
            TaskSaveValidator.isValidCounter(colorCounterValue) ||
            !serialNumber.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func isSkipTestListAndCounter(_ d: TicketDetail?) -> Bool {
        noAccess
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            VStack(spacing: 0) {
                topBar
                if isLoading {
                    ProgressView("Загрузка заявки #\(taskId)...")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let loadError {
                    VStack(spacing: 12) {
                        Text(loadError).foregroundColor(IntraColors.errorRed)
                        Button("Повторить") { Task { await loadDetailAsync() } }
                            .buttonStyle(.borderedProminent)
                    }
                    .padding(24)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let d = detail {
                    detailScroll(d)
                }
            }
            .background(IntraColors.backgroundIce.ignoresSafeArea())

            if let d = detail {
                bottomStickyBar(d)
            }
        }
        .navigationBarHidden(true)
        .task {
            await loadDetailAsync()
        }
        .onReceive(lockTimer) { _ in
            nowEpochMs = Int64(Date().timeIntervalSince1970 * 1000)
        }
        .sheet(isPresented: $showDocScanner) {
            VisionDocumentScannerView { img in
                if let img {
                    capturedRawImage = img
                    showReviewSheet = true
                }
            }
        }
        .sheet(isPresented: $showFallbackCamera) {
            SystemCameraPickerView(sourceType: .camera) { img in
                if let img {
                    capturedRawImage = img
                    showReviewSheet = true
                }
            }
        }
        .photosPicker(isPresented: $showPhotoPicker, selection: $selectedPhotoItem, matching: .images)
        .onChange(of: selectedPhotoItem) { item in
            guard let item else { return }
            Task {
                if let data = try? await item.loadTransferable(type: Data.self),
                   let img = UIImage(data: data) {
                    await MainActor.run {
                        capturedRawImage = img
                        selectedPhotoItem = nil
                        showReviewSheet = true
                    }
                }
            }
        }
        .sheet(isPresented: $showReviewSheet) {
            if let img = capturedRawImage {
                PhotoReviewSheet(
                    rawImage: img,
                    preselectedDocType: preselectedDocType,
                    onAttach: { processedImg, _, docType in
                        showReviewSheet = false
                        attachProcessedPhoto(processedImg, docType: docType)
                    },
                    onCancel: {
                        showReviewSheet = false
                    }
                )
            }
        }
        .sheet(isPresented: $showCropSheet) {
            if let avrPhoto = pendingPhotos.first(where: { $0.documentType == .avr }),
               let uiImg = UIImage(contentsOfFile: avrPhoto.fileURL.path) {
                CounterCropSheet(
                    image: uiImg,
                    initialNormalizedRect: detectedCounterRoi,
                    onRecognized: { digits in
                        counterValue = digits
                        counterSourceLabel = "CROP"
                        showCropSheet = false
                    },
                    onCancel: { showCropSheet = false }
                )
            }
        }
        .sheet(isPresented: $showSerialScanner) {
            SerialScannerView(
                initialSerial: serialNumber,
                onConfirm: { norm in
                    serialNumber = norm
                    showSerialScanner = false
                },
                onCancel: { showSerialScanner = false }
            )
        }
        .sheet(isPresented: $showPreviewSheet) {
            if let img = previewImage {
                NavigationStack {
                    Image(uiImage: img)
                        .resizable()
                        .scaledToFit()
                        .background(Color.black)
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("Закрыть") { showPreviewSheet = false }
                            }
                        }
                }
            }
        }
        .alert("Счётчик копий (АВР)", isPresented: $showManualCounterAlert) {
            TextField("Например: 2320", text: $manualCounterDraft)
                .keyboardType(.numberPad)
            Button("Сохранить") {
                counterValue = TaskSaveValidator.normalizeCounterDigits(manualCounterDraft)
                counterSourceLabel = counterValue.isEmpty ? "" : "MANUAL"
            }
            Button("Отмена", role: .cancel) {}
        }
        .alert("Цветной счётчик копий", isPresented: $showManualColorCounterAlert) {
            TextField("Например: 42150", text: $manualColorCounterDraft)
                .keyboardType(.numberPad)
            Button("Сохранить") {
                colorCounterValue = TaskSaveValidator.normalizeCounterDigits(manualColorCounterDraft)
                if !colorCounterValue.isEmpty { showColorCounter = true }
            }
            Button("Отмена", role: .cancel) {}
        }
        .alert("Серийный номер (S/N)", isPresented: $showManualSerialAlert) {
            TextField("Например: CNG9D4V0G3", text: $manualSerialDraft)
                .textInputAutocapitalization(.characters)
            Button("Сохранить") {
                serialNumber = EquipmentScanParser.normalizePrinterSerial(manualSerialDraft)
            }
            Button("Отмена", role: .cancel) {}
        }
        .alert(
            "Перевести статус?",
            isPresented: Binding(
                get: { pendingTransitionTarget != nil },
                set: { presented in if !presented { pendingTransitionTarget = nil } }
            ),
            presenting: pendingTransitionTarget
        ) { target in
            Button("Перевести в «\(target.name)»") {
                pendingTransitionTarget = nil
                transitionToStatus(target)
            }
            Button("Отмена", role: .cancel) {
                pendingTransitionTarget = nil
            }
        } message: { target in
            Text("Заявка будет переведена в статус «\(target.name)», после чего станет доступен статус «Починил».")
        }
        .sheet(isPresented: $showWarehousePicker) {
            warehousePickerSheet
        }
    }

    private var topBar: some View {
        HStack(spacing: 10) {
            Button { dismiss() } label: {
                Image(systemName: "chevron.left")
                    .font(.headline)
                    .foregroundColor(.white)
                    .frame(width: 36, height: 36)
                    .background(Color.white.opacity(0.16))
                    .clipShape(RoundedRectangle(cornerRadius: 10))
            }
            VStack(alignment: .leading, spacing: 2) {
                Text("Заявка #\(taskId)").font(.headline).foregroundColor(.white)
                Text(detail?.statusName ?? "Загрузка...").font(.caption).foregroundColor(.white.opacity(0.9))
            }
            Spacer()
            Button {
                Task { await loadDetailAsync() }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.body.weight(.semibold))
                    .foregroundColor(.white)
                    .frame(width: 36, height: 36)
                    .background(Color.white.opacity(0.16))
                    .clipShape(RoundedRectangle(cornerRadius: 10))
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(IntraColors.headerGradient.ignoresSafeArea(edges: .top))
    }

    private func detailScroll(_ d: TicketDetail) -> some View {
        let queued = repository.outboxEntries.first { $0.taskId == taskId }
        return ScrollView {
            VStack(spacing: 12) {
                if let q = queued {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("В очереди отложенной отправки (\(q.recordedAtText))")
                            .font(.subheadline.bold())
                        Text("Попыток: \(q.attemptCount). \(q.lastError ?? "")")
                            .font(.caption)
                        HStack {
                            Button("Отправить сейчас") {
                                Task {
                                    await repository.syncPendingOutboxNow()
                                    await loadDetailAsync()
                                }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(IntraColors.warningAmber)

                            Button("Отменить") {
                                if let uid = repository.currentSession?.userId {
                                    OfflineStore.shared.removeOutboxEntry(userId: uid, taskId: taskId)
                                    repository.refreshOutboxState()
                                    markAsRepaired = false
                                    noAccess = false
                                }
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(IntraColors.warningTint)
                    .clipShape(RoundedRectangle(cornerRadius: 16))
                }

                ticketInfoCard(d)
                quickRepairedStatusCard(d)
                warehouseSelectorCard(d)
                partsItemsCard()
                attachmentsCard(d)

                if !d.history.isEmpty {
                    historyCard(d)
                }
                geolocationCard()
            }
            .padding(14)
            .padding(.bottom, 120)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private func ticketInfoCard(_ d: TicketDetail) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                isInfoExpanded.toggle()
            } label: {
                HStack {
                    Image(systemName: "info.circle.fill").foregroundColor(IntraColors.brandPrimary)
                    Text(isInfoExpanded ? "Информация о заявке" : d.name)
                        .font(.headline)
                        .foregroundColor(IntraColors.textPrimary)
                        .lineLimit(1)
                    Spacer()
                    Image(systemName: isInfoExpanded ? "chevron.up" : "chevron.down")
                        .foregroundColor(IntraColors.textSecondary)
                }
            }
            .buttonStyle(.plain)

            if isInfoExpanded {
                HStack {
                    IntraPill(text: d.statusName)
                    if !d.priorityName.isEmpty {
                        IntraPill(text: d.priorityName, fg: IntraColors.textSecondary, bg: IntraColors.backgroundIce)
                    }
                }
                Text(d.name).font(.headline).foregroundColor(IntraColors.textPrimary)
                if !d.description.isEmpty {
                    Text(d.description).font(.subheadline).foregroundColor(IntraColors.textSecondary)
                }
                Divider()
                if !d.addressText.isEmpty {
                    HStack(alignment: .center) {
                        Text("Адрес").font(.caption).foregroundColor(IntraColors.textTertiary)
                        Spacer()
                        Text(d.addressText).font(.caption.weight(.semibold)).multilineTextAlignment(.trailing)
                        Button("На карте") {
                            let enc = d.addressText.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
                            if let url = URL(string: "http://maps.apple.com/?q=\(enc)") {
                                UIApplication.shared.open(url)
                            }
                        }
                        .font(.caption.bold())
                        .buttonStyle(.bordered)
                    }
                }
                kvRow("Категория", d.categories)
                kvRow("Сервис", d.serviceName)
                kvRow("Заявитель", d.creatorName)
                if let phone = d.creatorPhone, !phone.isEmpty {
                    kvRow("Телефон", phone)
                }
                kvRow("Создана", d.createdText)
                kvRow("Изменена", d.changedText)
                kvRow("Срок", d.deadlineText, highlightRed: d.isOverdue)
                kvRow("Исполнители", d.executors)
            }
        }
        .intraCard(borderColor: d.isOverdue ? IntraColors.errorRed.opacity(0.6) : IntraColors.subtleBorder)
    }

    @ViewBuilder
    private func kvRow(_ key: String, _ value: String, highlightRed: Bool = false) -> some View {
        if !value.isEmpty {
            HStack(alignment: .top) {
                Text(key).font(.caption).foregroundColor(IntraColors.textTertiary).frame(width: 92, alignment: .leading)
                Spacer()
                Text(value)
                    .font(.caption.weight(highlightRed ? .bold : .regular))
                    .foregroundColor(highlightRed ? IntraColors.errorRed : IntraColors.textPrimary)
                    .multilineTextAlignment(.trailing)
            }
        }
    }

    private func quickRepairedStatusCard(_ d: TicketDetail) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                isStatusExpanded.toggle()
            } label: {
                HStack {
                    Image(systemName: "wrench.and.screwdriver.fill").foregroundColor(IntraColors.brandPrimary)
                    Text("Выполнение и статус").font(.headline).foregroundColor(IntraColors.textPrimary)
                    Spacer()
                    Image(systemName: isStatusExpanded ? "chevron.up" : "chevron.down")
                        .foregroundColor(IntraColors.textSecondary)
                }
            }
            .buttonStyle(.plain)

            if isStatusExpanded {
                if d.isCurrentlyRepaired {
                    Text("Статус «\(d.repairedStatusName)» уже установлен")
                        .font(.subheadline.weight(.medium))
                        .foregroundColor(IntraColors.emeraldDeep)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(IntraColors.emeraldTint)
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                } else if d.canSetRepaired {
                    Button {
                        markAsRepaired.toggle()
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(markAsRepaired ? "Выбран статус: \(d.repairedStatusName)" : "Поставить статус «\(d.repairedStatusName)»")
                                    .font(.subheadline.bold())
                                Text(markAsRepaired ? "После сохранения заявка перейдёт на вкладку «Выполнено»" : "Нажмите, чтобы отметить работу выполненной")
                                    .font(.caption)
                                    .opacity(0.88)
                            }
                            Spacer()
                            if markAsRepaired {
                                Image(systemName: "checkmark.circle.fill").font(.title3)
                            }
                        }
                        .foregroundColor(markAsRepaired ? .white : IntraColors.textPrimary)
                        .padding(14)
                        .background(markAsRepaired ? IntraColors.emeraldSuccess : IntraColors.backgroundIce)
                        .clipShape(RoundedRectangle(cornerRadius: 16))
                        .overlay(
                            RoundedRectangle(cornerRadius: 16)
                                .stroke(markAsRepaired ? IntraColors.emeraldDeep : IntraColors.subtleBorder, lineWidth: 1.5)
                        )
                    }
                    .buttonStyle(.plain)
                } else if let reason = d.repairedUnavailableReason {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(reason)
                            .font(.caption.bold())
                        if !d.availableTransitions.isEmpty {
                            Text("Переведите заявку в «В работе» или «Направлен СИ», чтобы открыть статус «Починил»:")
                                .font(.caption)
                                .foregroundColor(IntraColors.textSecondary)
                            ForEach(d.availableTransitions) { st in
                                Button {
                                    pendingTransitionTarget = st
                                } label: {
                                    Text(isTransitioningStatus ? "Перевод..." : "Перевести в «\(st.name)»")
                                        .font(.caption.bold())
                                }
                                .buttonStyle(.bordered)
                                .disabled(isTransitioningStatus || isSaving)
                            }
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(IntraColors.warningTint)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                }

                if d.canComment {
                    Text(markAsRepaired && d.isCommentRequiredForRepaired ? "Комментарий (обязательно)" : "Комментарий к заявке (необязательно)")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(IntraColors.textSecondary)
                    TextEditor(text: $commentText)
                        .frame(minHeight: 74)
                        .padding(6)
                        .background(IntraColors.surfaceMuted)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(IntraColors.subtleBorder))
                }
            }
        }
        .intraCard()
    }

    private func warehouseSelectorCard(_ d: TicketDetail) -> some View {
        let meta = d.customFieldsMeta
        let wf = meta.warehouseField
        let badgeText: String = {
            if let sel = selectedWarehouseOption {
                return warehouseAutoSelected && !warehouseManualOverride ? "Автоподбор" : sel.name
            }
            return "Не выбран"
        }()
        return VStack(alignment: .leading, spacing: 10) {
            Button {
                isWarehouseExpanded.toggle()
            } label: {
                HStack {
                    Image(systemName: "shippingbox").foregroundColor(IntraColors.brandPrimary)
                    Text("Склад (Инженер ОТС)").font(.headline).foregroundColor(IntraColors.textPrimary)
                    Spacer()
                    IntraPill(
                        text: badgeText.count > 22 ? String(badgeText.prefix(20)) + "..." : badgeText,
                        fg: selectedWarehouseOption != nil ? IntraColors.emeraldDeep : IntraColors.textSecondary,
                        bg: selectedWarehouseOption != nil ? IntraColors.emeraldTint : IntraColors.backgroundIce
                    )
                    Image(systemName: isWarehouseExpanded ? "chevron.up" : "chevron.down")
                        .foregroundColor(IntraColors.textSecondary)
                }
            }
            .buttonStyle(.plain)

            if isWarehouseExpanded {
                Button {
                    applyWarehouseFilterChange(!otherWarehouse, meta: meta)
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: otherWarehouse ? "checkmark.square.fill" : "square")
                            .font(.title3)
                            .foregroundColor(otherWarehouse ? IntraColors.brandPrimary : IntraColors.textSecondary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Другой склад")
                                .font(.subheadline.weight(.semibold))
                                .foregroundColor(IntraColors.textPrimary)
                            Text("Разблокировать выбор из всех складов в Интре")
                                .font(.caption2)
                                .foregroundColor(IntraColors.textSecondary)
                        }
                        Spacer()
                    }
                    .padding(10)
                    .background(IntraColors.surfaceMuted)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).stroke(IntraColors.subtleBorder))
                }
                .buttonStyle(.plain)

                if wf != nil && !warehouseSelectionState.visibleOptions.isEmpty {
                    Button {
                        warehouseSearch = ""
                        showWarehousePicker = true
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Выбранный склад")
                                    .font(.caption2)
                                    .foregroundColor(IntraColors.textTertiary)
                                Text(selectedWarehouseOption?.name ?? "Выберите склад из списка...")
                                    .font(.subheadline)
                                    .foregroundColor(selectedWarehouseOption != nil ? IntraColors.textPrimary : IntraColors.textSecondary)
                                    .multilineTextAlignment(.leading)
                            }
                            Spacer()
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.caption)
                                .foregroundColor(IntraColors.textSecondary)
                        }
                        .padding(12)
                        .background(IntraColors.surfaceMuted)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(IntraColors.subtleBorder))
                    }
                    .buttonStyle(.plain)

                    let hint: String = {
                        if otherWarehouse {
                            return "Показаны все доступные склады в Интре (\(warehouseSelectionState.visibleOptions.count))."
                        }
                        if warehouseAutoSelected && !warehouseManualOverride {
                            return "Склад определён автоматически по ФИО инженера."
                        }
                        if warehouseSelectionState.usingGeneralFallback {
                            return "Именной склад не найден - показаны общие склады без привязки к ФИО."
                        }
                        if warehouseSelectionState.visibleOptions.count > 1 {
                            return "Найдено несколько складов по вашему ФИО - выберите нужный из списка."
                        }
                        return "Доступно складов: \(warehouseSelectionState.visibleOptions.count)."
                    }()
                    Text(hint)
                        .font(.caption2)
                        .foregroundColor(IntraColors.textSecondary)
                } else {
                    Text(wf == nil
                        ? "Поле «Инженер ОТС» не передано сервером для этого типа заявки."
                        : "Список складов для поля «Инженер ОТС» пуст.")
                        .font(.caption2)
                        .foregroundColor(IntraColors.textSecondary)
                }
            }
        }
        .intraCard()
    }

    private func partsItemsCard() -> some View {
        let filledCount = partItems.filter { !$0.isBlankRow }.count
        return VStack(alignment: .leading, spacing: 10) {
            Button {
                isPartsExpanded.toggle()
            } label: {
                HStack {
                    Image(systemName: "wrench.and.screwdriver").foregroundColor(IntraColors.brandPrimary)
                    Text("Товары заявки").font(.headline).foregroundColor(IntraColors.textPrimary)
                    Spacer()
                    IntraPill(
                        text: filledCount > 0 ? "\(filledCount) шт." : "1 стр.",
                        fg: filledCount > 0 ? IntraColors.brandPrimary : IntraColors.textSecondary,
                        bg: filledCount > 0 ? IntraColors.skyTint : IntraColors.backgroundIce
                    )
                    Image(systemName: isPartsExpanded ? "chevron.up" : "chevron.down")
                        .foregroundColor(IntraColors.textSecondary)
                }
            }
            .buttonStyle(.plain)

            if isPartsExpanded {
                VStack(spacing: 10) {
                    ForEach(Array(partItems.enumerated()), id: \.element.id) { idx, row in
                        let incompleteRow = row.isIncompleteRow
                        let missingPartNumber = incompleteRow && row.partNumber.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        let missingUt = incompleteRow && row.ut.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        let missingQty = incompleteRow && !row.isQuantityPositive
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text("Строка \(idx + 1)")
                                    .font(.caption.bold())
                                    .foregroundColor(incompleteRow ? IntraColors.errorRed : IntraColors.textSecondary)
                                Spacer()
                                Button {
                                    partsEdited = true
                                    if partItems.count > 1 {
                                        partItems.remove(at: idx)
                                    } else {
                                        partItems[0] = TicketPartItemRow()
                                    }
                                } label: {
                                    Text("Удалить")
                                        .font(.caption.weight(.semibold))
                                        .foregroundColor(IntraColors.errorRed)
                                }
                                .buttonStyle(.plain)
                            }

                            VStack(alignment: .leading, spacing: 4) {
                                Text("Парт-номер (артикул) *")
                                    .font(.caption2)
                                    .foregroundColor(missingPartNumber ? IntraColors.errorRed : IntraColors.textSecondary)
                                TextField("Например: TK-1170 / 106R02773", text: Binding(
                                    get: { partItems.indices.contains(idx) ? partItems[idx].partNumber : "" },
                                    set: { val in
                                        guard partItems.indices.contains(idx) else { return }
                                        partItems[idx].partNumber = val
                                        partsEdited = true
                                    }
                                ))
                                .textFieldStyle(.roundedBorder)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 6)
                                        .stroke(missingPartNumber ? IntraColors.errorRed : Color.clear, lineWidth: 1)
                                )
                            }

                            HStack(spacing: 8) {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("УТ *")
                                        .font(.caption2)
                                        .foregroundColor(missingUt ? IntraColors.errorRed : IntraColors.textSecondary)
                                    TextField("УТ", text: Binding(
                                        get: { partItems.indices.contains(idx) ? partItems[idx].ut : "" },
                                        set: { val in
                                            guard partItems.indices.contains(idx) else { return }
                                            partItems[idx].ut = val
                                            partsEdited = true
                                        }
                                    ))
                                    .textFieldStyle(.roundedBorder)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 6)
                                            .stroke(missingUt ? IntraColors.errorRed : Color.clear, lineWidth: 1)
                                    )
                                }

                                VStack(alignment: .leading, spacing: 4) {
                                    Text("Количество *")
                                        .font(.caption2)
                                        .foregroundColor(missingQty ? IntraColors.errorRed : IntraColors.textSecondary)
                                    TextField("1", text: Binding(
                                        get: { partItems.indices.contains(idx) ? partItems[idx].quantity : "" },
                                        set: { val in
                                            guard partItems.indices.contains(idx) else { return }
                                            partItems[idx].quantity = val
                                            partsEdited = true
                                        }
                                    ))
                                    .keyboardType(.numbersAndPunctuation)
                                    .textFieldStyle(.roundedBorder)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 6)
                                            .stroke(missingQty ? IntraColors.errorRed : Color.clear, lineWidth: 1)
                                    )
                                }
                                .frame(width: 110)
                            }

                            if incompleteRow {
                                Text("Заполните все 3 поля: Парт-номер (артикул), УТ и Количество (> 0)")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundColor(IntraColors.errorRed)
                            }
                        }
                        .padding(10)
                        .background(incompleteRow ? IntraColors.errorRed.opacity(0.06) : IntraColors.surfaceMuted)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12)
                                .stroke(incompleteRow ? IntraColors.errorRed : IntraColors.subtleBorder)
                        )
                    }

                    Button {
                        partItems.append(TicketPartItemRow())
                        partsEdited = true
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "plus.circle.fill")
                            Text("Добавить строку")
                        }
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                    }
                    .buttonStyle(.bordered)

                    Text("Чтобы записать товары и склад, нажмите «Сохранить» внизу карточки заявки.")
                        .font(.caption2)
                        .foregroundColor(IntraColors.textSecondary)
                }
            }
        }
        .intraCard()
    }

    private var warehousePickerSheet: some View {
        let q = warehouseSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = warehouseSelectionState.visibleOptions.filter {
            q.isEmpty || $0.name.lowercased().contains(q)
        }
        return NavigationStack {
            VStack(spacing: 0) {
                HStack {
                    Image(systemName: "magnifyingglass").foregroundColor(IntraColors.textTertiary)
                    TextField("Поиск склада...", text: $warehouseSearch)
                        .textInputAutocapitalization(.never)
                }
                .padding(10)
                .background(IntraColors.surfaceMuted)
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .padding(12)

                List {
                    Button {
                        selectedWarehouseOption = nil
                        warehouseManualOverride = true
                        warehouseAutoSelected = false
                        showWarehousePicker = false
                    } label: {
                        HStack {
                            Text("Не выбрано")
                                .foregroundColor(IntraColors.textSecondary)
                            Spacer()
                            if selectedWarehouseOption == nil {
                                Image(systemName: "checkmark").foregroundColor(IntraColors.brandPrimary)
                            }
                        }
                    }

                    ForEach(filtered) { opt in
                        Button {
                            selectedWarehouseOption = opt
                            warehouseManualOverride = true
                            warehouseAutoSelected = false
                            showWarehousePicker = false
                        } label: {
                            HStack {
                                Text(opt.name)
                                    .foregroundColor(IntraColors.textPrimary)
                                    .multilineTextAlignment(.leading)
                                Spacer()
                                if selectedWarehouseOption?.id == opt.id {
                                    Image(systemName: "checkmark").foregroundColor(IntraColors.brandPrimary)
                                }
                            }
                        }
                    }
                }
                .listStyle(.plain)
            }
            .navigationTitle("Выбор склада (Инженер ОТС)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Закрыть") { showWarehousePicker = false }
                }
            }
        }
    }

    private func attachmentsCard(_ d: TicketDetail) -> some View {
        let otherAtts = d.attachments.filter { PhotoDocumentTypeLock.detectTypeFromFileName($0.name) == nil }
        return VStack(alignment: .leading, spacing: 12) {
            Button {
                isDocsExpanded.toggle()
            } label: {
                HStack {
                    Image(systemName: "paperclip").foregroundColor(IntraColors.brandPrimary)
                    Text("Документы и фотоотчёт").font(.headline).foregroundColor(IntraColors.textPrimary)
                    Spacer()
                    IntraPill(text: "\(pendingPhotos.count + d.attachments.count)", fg: IntraColors.textSecondary, bg: IntraColors.backgroundIce)
                    Image(systemName: isDocsExpanded ? "chevron.up" : "chevron.down")
                        .foregroundColor(IntraColors.textSecondary)
                }
            }
            .buttonStyle(.plain)

            if isDocsExpanded {
                let skipTestListAndCounter = isSkipTestListAndCounter(d)

                Button {
                    noAccess.toggle()
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: noAccess ? "checkmark.square.fill" : "square")
                            .font(.title3)
                            .foregroundColor(noAccess ? IntraColors.brandPrimary : IntraColors.textSecondary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Нет доступа")
                                .font(.subheadline.weight(.semibold))
                                .foregroundColor(IntraColors.textPrimary)
                            Text("Тест-лист и счётчик не обязательны (АВР остаётся)")
                                .font(.caption2)
                                .foregroundColor(IntraColors.textSecondary)
                        }
                        Spacer()
                    }
                    .padding(10)
                    .background(noAccess ? IntraColors.skyTint : IntraColors.surfaceMuted)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12)
                            .stroke(noAccess ? IntraColors.brandPrimary.opacity(0.45) : IntraColors.subtleBorder, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)

                if d.canAttachFiles {
                    HStack(spacing: 8) {
                        Button {
                            openCapture(for: nil)
                        } label: {
                            Label("Сделать фото", systemImage: "camera.fill").frame(maxWidth: .infinity).frame(height: 44)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(IntraColors.brandPrimary)

                        Button {
                            preselectedDocType = nil
                            showPhotoPicker = true
                        } label: {
                            Label("Галерея", systemImage: "photo").frame(maxWidth: .infinity).frame(height: 44)
                        }
                        .buttonStyle(.bordered)
                    }
                }

                ForEach(PhotoDocumentType.allCases) { dt in
                    photoCategoryBox(dt, detail: d, skipTestListAndCounter: skipTestListAndCounter)
                }

                if !otherAtts.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Прочие вложения в заявке (\(otherAtts.count))").font(.caption.bold())
                        ForEach(otherAtts) { att in
                            Button {
                                openServerAttachment(att)
                            } label: {
                                Label(att.name, systemImage: "paperclip").font(.caption)
                            }
                        }
                    }
                }
            }
        }
        .intraCard()
    }

    private func photoCategoryBox(_ dt: PhotoDocumentType, detail: TicketDetail, skipTestListAndCounter: Bool) -> some View {
        let ofType = pendingPhotos.filter { $0.documentType == dt }
        let serverOfType = detail.attachments.filter { PhotoDocumentTypeLock.detectTypeFromFileName($0.name) == dt }
        let hasAny = !ofType.isEmpty || !serverOfType.isEmpty
        let dtRequired = dt.isRequired && !(dt == .testList && skipTestListAndCounter)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(dt.shortTitle).font(.subheadline.bold())
                        if hasAny {
                            IntraPill(text: "Приложено: \(ofType.count + serverOfType.count)", fg: IntraColors.emeraldDeep, bg: IntraColors.emeraldTint)
                        } else if dtRequired {
                            IntraPill(text: "Обязательно", fg: IntraColors.warningAmber, bg: IntraColors.warningTint)
                        } else {
                            IntraPill(text: "Необязательно", fg: IntraColors.textSecondary, bg: IntraColors.backgroundIce)
                        }
                    }
                    Text(dt == .testList && skipTestListAndCounter ? "Необязательно для этой заявки" : dt.descriptionText)
                        .font(.caption)
                        .foregroundColor(IntraColors.textSecondary)
                }
                Spacer()
                if detail.canAttachFiles {
                    Button {
                        openCapture(for: dt)
                    } label: {
                        Text(dt.captureButtonLabel).font(.caption.bold())
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(dtRequired ? IntraColors.emeraldSuccess : IntraColors.brandPrimary)
                }
            }

            if !ofType.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 10) {
                        ForEach(ofType) { p in
                            VStack(spacing: 6) {
                                ZStack(alignment: .topTrailing) {
                                    if let img = UIImage(contentsOfFile: p.fileURL.path) {
                                        Image(uiImage: img)
                                            .resizable()
                                            .scaledToFill()
                                            .frame(width: 112, height: 104)
                                            .clipShape(RoundedRectangle(cornerRadius: 8))
                                            .onTapGesture {
                                                previewImage = img
                                                showPreviewSheet = true
                                            }
                                    }
                                    Button {
                                        pendingPhotos.removeAll { $0.id == p.id }
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .foregroundColor(IntraColors.errorRed)
                                            .background(Color.white.clipShape(Circle()))
                                    }
                                    .padding(4)
                                }
                                if PhotoDocumentTypeLock.canChangeType(createdAtEpochMs: p.createdAtEpochMs, nowEpochMs: nowEpochMs) {
                                    Button {
                                        cyclePhotoType(photoId: p.id)
                                    } label: {
                                        Text("Сменить (\(PhotoDocumentTypeLock.formatRemainingMmSs(createdAtEpochMs: p.createdAtEpochMs, nowEpochMs: nowEpochMs)))")
                                            .font(.caption2.bold())
                                    }
                                    .buttonStyle(.bordered)
                                } else {
                                    Text("Зафиксировано").font(.caption2).foregroundColor(IntraColors.textTertiary)
                                }
                            }
                            .padding(6)
                            .background(Color.white)
                            .clipShape(RoundedRectangle(cornerRadius: 12))
                            .overlay(RoundedRectangle(cornerRadius: 12).stroke(IntraColors.subtleBorder))
                        }
                    }
                }
            }

            ForEach(serverOfType) { att in
                Button {
                    openServerAttachment(att)
                } label: {
                    IntraPill(text: "На сервере: \(att.name)", fg: IntraColors.skyText, bg: IntraColors.skyTint)
                }
            }

            if dt == .avr {
                avrCounterBanner(hasAvrPhoto: !ofType.isEmpty, isOptional: skipTestListAndCounter)
                if showColorCounter {
                    avrColorCounterBanner()
                } else {
                    Button {
                        showColorCounter = true
                        manualColorCounterDraft = ""
                        showManualColorCounterAlert = true
                    } label: {
                        Label("Добавить цветной счётчик", systemImage: "plus.circle")
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                    }
                    .buttonStyle(.bordered)
                    .tint(IntraColors.brandPrimary)
                    .disabled(isSaving)
                }
                avrSerialBanner()
            }
        }
        .padding(12)
        .background(IntraColors.surfaceMuted)
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(IntraColors.subtleBorder))
    }

    private func avrCounterBanner(hasAvrPhoto: Bool, isOptional: Bool) -> some View {
        let valid = TaskSaveValidator.isValidCounter(counterValue)
        let neutralBg = valid ? IntraColors.emeraldTint : (isOptional ? Color.white : IntraColors.warningTint)
        let subtitle = valid
            ? (counterSourceLabel == "AUTO" ? "Автоматически распознан на фото АВР" : "Указано инженером")
            : (isOptional ? "Необязательно (нет доступа)" : "Обязательно перед сохранением")
        return HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text(showColorCounter ? "Чёрно-белый счётчик" : "Счётчик копий")
                    .font(.caption.bold())
                    .foregroundColor(IntraColors.textSecondary)
                Text(valid ? IntraDomainLogic.groupThousands(counterValue) : (isOptional ? "Не требуется" : "Не распознан"))
                    .font(.title3.bold())
                    .lineLimit(1)
                    .foregroundColor(IntraColors.textPrimary)
                Text(subtitle)
                    .font(.caption)
                    .foregroundColor(IntraColors.textSecondary)
            }
            Spacer(minLength: 4)
            VStack(alignment: .trailing, spacing: 6) {
                Button(valid ? "Изменить" : "Ввести") {
                    manualCounterDraft = counterValue
                    showManualCounterAlert = true
                }
                .font(.caption.bold())
                .buttonStyle(.bordered)
                .fixedSize(horizontal: true, vertical: false)

                if hasAvrPhoto {
                    Button("Область") { showCropSheet = true }
                        .font(.caption.bold())
                        .buttonStyle(.bordered)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
        }
        .padding(10)
        .background(neutralBg)
        .clipShape(RoundedRectangle(cornerRadius: 12))
    }

    private func avrColorCounterBanner() -> some View {
        let valid = TaskSaveValidator.isValidCounter(colorCounterValue)
        let neutralBg = valid ? IntraColors.emeraldTint : Color.white
        return HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Цветной счётчик")
                    .font(.caption.bold())
                    .foregroundColor(valid ? IntraColors.emeraldDeep : IntraColors.brandPrimary)
                Text(valid ? IntraDomainLogic.groupThousands(colorCounterValue) : "Не указан")
                    .font(.title3.bold())
                    .lineLimit(1)
                    .foregroundColor(valid ? IntraColors.textPrimary : IntraColors.brandPrimary)
                Text(valid ? "Для цветного аппарата" : "Нажмите «Ввести» для указания")
                    .font(.caption)
                    .foregroundColor(IntraColors.textSecondary)
            }
            Spacer(minLength: 4)
            VStack(alignment: .trailing, spacing: 6) {
                Button(valid ? "Изменить" : "Ввести") {
                    manualColorCounterDraft = colorCounterValue
                    showManualColorCounterAlert = true
                }
                .font(.caption.bold())
                .buttonStyle(.bordered)
                .fixedSize(horizontal: true, vertical: false)

                Button("Убрать", role: .destructive) {
                    showColorCounter = false
                    colorCounterValue = ""
                }
                .font(.caption.bold())
                .buttonStyle(.bordered)
                .fixedSize(horizontal: true, vertical: false)
            }
        }
        .padding(10)
        .background(neutralBg)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(valid ? IntraColors.emeraldSuccess.opacity(0.45) : IntraColors.brandPrimary.opacity(0.35), lineWidth: 1)
        )
    }

    private func avrSerialBanner() -> some View {
        let hasSn = !serialNumber.trimmingCharacters(in: .whitespaces).isEmpty
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Серийный номер (S/N)").font(.caption.bold()).foregroundColor(IntraColors.textSecondary)
                Spacer()
                Button("Сканировать") { showSerialScanner = true }.font(.caption.bold()).buttonStyle(.bordered)
                Button(hasSn ? "Изменить" : "Ввести") {
                    manualSerialDraft = serialNumber
                    showManualSerialAlert = true
                }
                .font(.caption.bold())
                .buttonStyle(.bordered)
            }
            Text(hasSn ? serialNumber : "Не указан")
                .font(.title3.bold())
                .lineLimit(1)
                .foregroundColor(IntraColors.textPrimary)
            Text(hasSn ? "Считан с АВР / шильдика (O -> 0)" : "При необходимости отсканируйте шильдик или S/N")
                .font(.caption)
                .foregroundColor(IntraColors.textSecondary)
        }
        .padding(10)
        .background(hasSn ? IntraColors.emeraldTint : Color.white)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(IntraColors.subtleBorder))
    }

    private func historyCard(_ d: TicketDetail) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                isHistoryExpanded.toggle()
            } label: {
                HStack {
                    Text("История (\(d.history.count))").font(.headline).foregroundColor(IntraColors.textPrimary)
                    Spacer()
                    Image(systemName: isHistoryExpanded ? "chevron.up" : "chevron.down")
                        .foregroundColor(IntraColors.textSecondary)
                }
            }
            .buttonStyle(.plain)

            if isHistoryExpanded {
                ForEach(d.history) { h in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(h.editorName).font(.caption.bold())
                            Spacer()
                            Text(h.dateText).font(.caption2).foregroundColor(IntraColors.textTertiary)
                        }
                        if !h.statusName.isEmpty { IntraPill(text: h.statusName) }
                        if !h.comment.isEmpty { Text(h.comment).font(.caption) }
                        if !h.addedFiles.isEmpty {
                            Text("+ " + h.addedFiles.joined(separator: ", "))
                                .font(.caption2)
                                .foregroundColor(IntraColors.brandPrimary)
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(IntraColors.surfaceMuted)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                }
            }
        }
        .intraCard()
    }

    private func geolocationCard() -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Button {
                    isGeoExpanded.toggle()
                } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Геолокация на объекте").font(.headline).foregroundColor(IntraColors.textPrimary)
                            Text(locationService.isUpdating ? "Определение координат..." : (geoSnapshot?.fullAddress ?? "Нажмите для просмотра адреса"))
                                .font(.caption)
                                .foregroundColor(IntraColors.textSecondary)
                                .lineLimit(1)
                        }
                        Spacer()
                        Image(systemName: isGeoExpanded ? "chevron.up" : "chevron.down")
                            .foregroundColor(IntraColors.textSecondary)
                    }
                }
                .buttonStyle(.plain)

                Button {
                    Task { geoSnapshot = await locationService.captureFreshSnapshot() }
                } label: {
                    Image(systemName: "arrow.clockwise").font(.subheadline.bold())
                }
                .buttonStyle(.bordered)
            }

            if isGeoExpanded {
                if let g = geoSnapshot {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(g.placeName.isEmpty ? "Адрес объекта" : g.placeName).font(.caption.bold())
                        Text(g.fullAddress.isEmpty ? "Адрес не определён (координаты сохранены)" : g.fullAddress).font(.caption)
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(IntraColors.skyTint)
                    .clipShape(RoundedRectangle(cornerRadius: 12))

                    LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 8) {
                        geoTile("Координаты", g.formatCoordinates())
                        geoTile("Точность", "±\(Int(g.accuracyMeters.rounded())) м - \(g.accuracyQualityLabel())")
                        geoTile("Время фиксации", g.capturedAtText)
                        geoTile("Подъезд / дом", [g.houseNumber, g.entrance.isEmpty ? "" : "подъезд \(g.entrance)"].filter { !$0.isEmpty }.joined(separator: ", "))
                    }
                    geoTile("Источник сигнала", g.sourceLabel + (g.geocoderProvider.isEmpty ? "" : " (\(g.geocoderProvider))"))
                } else {
                    Text("Геолокация ещё не получена").font(.caption).foregroundColor(IntraColors.textSecondary)
                }
            }
        }
        .intraCard()
    }

    private func geoTile(_ k: String, _ v: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(k).font(.caption2).foregroundColor(IntraColors.textTertiary)
            Text(v.isEmpty ? "Уточняется" : v).font(.caption.bold())
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(IntraColors.backgroundIce)
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }

    private func bottomStickyBar(_ d: TicketDetail) -> some View {
        let skipTestListAndCounter = isSkipTestListAndCounter(d)
        let readiness = TaskSaveValidator.evaluate(
            pendingPhotos: pendingPhotos,
            existingAttachments: d.attachments,
            counterValue: counterValue,
            hasChanges: hasChanges,
            skipTestListAndCounter: skipTestListAndCounter,
            requireRepaired: !d.isCurrentlyRepaired,
            isRepairedSelected: markAsRepaired || d.isCurrentlyRepaired,
            hasIncompletePartRows: partItems.contains(where: \.isIncompleteRow)
        )
        return VStack(spacing: 8) {
            if let actionError {
                let errContent = Text(actionError)
                    .font(.caption.bold())
                    .foregroundColor(IntraColors.errorRed)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                ViewThatFits(in: .vertical) {
                    errContent
                    ScrollView(.vertical) {
                        errContent
                    }
                    .frame(maxHeight: 120)
                }
                .padding(8)
                .background(IntraColors.errorTint)
                .clipShape(RoundedRectangle(cornerRadius: 10))
            }
            let repairedPill = IntraPill(
                text: (readiness.isRepairedSelected ? "✓ " : "! ") + "Починил",
                fg: readiness.isRepairedSelected ? IntraColors.emeraldDeep : IntraColors.warningAmber,
                bg: readiness.isRepairedSelected ? IntraColors.emeraldTint : IntraColors.warningTint
            )
            let avrPill = IntraPill(
                text: (readiness.hasAvr ? "✓ " : "! ") + "АВР",
                fg: readiness.hasAvr ? IntraColors.emeraldDeep : IntraColors.warningAmber,
                bg: readiness.hasAvr ? IntraColors.emeraldTint : IntraColors.warningTint
            )
            let testPill = IntraPill(
                text: (readiness.hasTestList ? "✓ " : "! ") + "Тест-лист",
                fg: readiness.hasTestList ? IntraColors.emeraldDeep : IntraColors.warningAmber,
                bg: readiness.hasTestList ? IntraColors.emeraldTint : IntraColors.warningTint
            )
            let counterPillText: String = {
                guard readiness.hasValidCounter else { return "! Счётчик" }
                if TaskSaveValidator.isValidCounter(colorCounterValue) {
                    return "✓ Счётчик: \(IntraDomainLogic.groupThousands(counterValue)) / \(IntraDomainLogic.groupThousands(colorCounterValue))"
                }
                return "✓ Счётчик: \(IntraDomainLogic.groupThousands(counterValue))"
            }()
            let counterPill = IntraPill(
                text: counterPillText,
                fg: readiness.hasValidCounter ? IntraColors.emeraldDeep : IntraColors.warningAmber,
                bg: readiness.hasValidCounter ? IntraColors.emeraldTint : IntraColors.warningTint
            )
            if readiness.requireRepaired && !readiness.skipTestListAndCounter {
                VStack(spacing: 6) {
                    HStack(spacing: 8) {
                        repairedPill
                        avrPill
                    }
                    HStack(spacing: 8) {
                        testPill
                        counterPill
                    }
                }
                .frame(maxWidth: .infinity, alignment: .center)
            } else {
                HStack(spacing: 8) {
                    if readiness.requireRepaired {
                        repairedPill
                    }
                    avrPill
                    if !readiness.skipTestListAndCounter {
                        testPill
                        counterPill
                    }
                }
                .frame(maxWidth: .infinity, alignment: .center)
            }
            if readiness.hasIncompletePartRows {
                IntraPill(text: "! Товары", fg: IntraColors.warningAmber, bg: IntraColors.warningTint)
                    .frame(maxWidth: .infinity, alignment: .center)
            }
            Button {
                saveTicket(d)
            } label: {
                Text(isSaving ? "Сохранение..." : "Сохранить")
                    .font(.headline)
                    .frame(maxWidth: .infinity)
                    .frame(height: 50)
            }
            .buttonStyle(.borderedProminent)
            .tint(markAsRepaired ? IntraColors.emeraldSuccess : IntraColors.brandPrimary)
            .disabled(!readiness.isReadyToSave || isSaving)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.ultraThinMaterial)
        .overlay(Divider(), alignment: .top)
    }

    // MARK: - Actions

    private func loadDetailAsync() async {
        if detail == nil, let preview = repository.getCachedDetailPreview(taskId: taskId) {
            detail = preview
        }
        isLoading = (detail == nil)
        loadError = nil
        Task {
            geoSnapshot = await locationService.captureFreshSnapshot()
        }
        async let fastTask = repository.loadTicketDetailFast(taskId: taskId)
        async let histTask = repository.loadTicketHistory(taskId: taskId)
        do {
            let loaded = try await fastTask
            detail = loaded
            applyLoadedCustomFields(loaded)
            if let queued = repository.outboxEntries.first(where: { $0.taskId == taskId }),
               pendingPhotos.isEmpty {
                commentText = queued.userComment
                counterValue = queued.counterValue
                counterSourceLabel = queued.counterValue.isEmpty ? "" : "MANUAL"
                colorCounterValue = queued.colorCounterValue
                showColorCounter = !queued.colorCounterValue.isEmpty
                serialNumber = queued.serialNumber
                markAsRepaired = queued.newStatusId != nil
                noAccess = queued.noAccess
                pendingPhotos = queued.photos.map { ref in
                    let url = OfflineStore.shared.outboxPhotoURL(taskId: taskId, fileName: ref.fileName)
                    let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int64) ?? 0
                    return PendingPhoto(
                        id: ref.id,
                        fileURL: url,
                        nameWithoutExt: ref.nameWithoutExt,
                        sizeBytes: size,
                        documentType: ref.documentType,
                        createdAtEpochMs: queued.recordedAtEpochMs
                    )
                }
            }
            isLoading = false
            let hist = await histTask
            if let cur = detail {
                detail = repository.mergeHistoryIntoDetail(cur, history: hist)
            }
        } catch {
            loadError = error.localizedDescription
            isLoading = false
        }
    }

    private func openCapture(for docType: PhotoDocumentType?) {
        preselectedDocType = docType
        if VNDocumentCameraViewController.isSupported {
            showDocScanner = true
        } else {
            showFallbackCamera = true
        }
    }

    private func attachProcessedPhoto(_ image: UIImage, docType: PhotoDocumentType) {
        let name = IntraDomainLogic.buildPhotoNameWithoutExt(docType: docType, taskId: taskId, index: pendingPhotos.count)
        guard let saved = ImageProcessor.saveJpegTemp(image: image, nameWithoutExt: name) else { return }
        let entry = PendingPhoto(
            id: UUID().uuidString,
            fileURL: saved.url,
            nameWithoutExt: name,
            sizeBytes: saved.sizeBytes,
            documentType: docType,
            createdAtEpochMs: Int64(Date().timeIntervalSince1970 * 1000)
        )
        pendingPhotos.append(entry)
        if docType == .avr {
            runAvrOcr(on: image)
        }
    }

    private func runAvrOcr(on image: UIImage) {
        Task {
            let res = await AvrVisionRecognizer.recognizeAvrDocument(image: image)
            await MainActor.run {
                detectedCounterRoi = res.roi
                if let val = res.counter.value, counterValue.isEmpty {
                    counterValue = TaskSaveValidator.normalizeCounterDigits(val)
                    counterSourceLabel = "AUTO"
                }
                if let sn = res.serial?.serialNumber, serialNumber.isEmpty {
                    serialNumber = sn
                }
                if counterValue.isEmpty && !isSkipTestListAndCounter(detail) {
                    manualCounterDraft = ""
                    showManualCounterAlert = true
                }
            }
        }
    }

    private func cyclePhotoType(photoId: String) {
        guard let idx = pendingPhotos.firstIndex(where: { $0.id == photoId }) else { return }
        let all = PhotoDocumentType.allCases
        guard let curIdx = all.firstIndex(of: pendingPhotos[idx].documentType) else { return }
        let nextType = all[(curIdx + 1) % all.count]
        pendingPhotos[idx].documentType = nextType
        pendingPhotos[idx].nameWithoutExt = PhotoDocumentTypeLock.renamePrefix(pendingPhotos[idx].nameWithoutExt, to: nextType)
        if nextType == .avr, let img = UIImage(contentsOfFile: pendingPhotos[idx].fileURL.path) {
            runAvrOcr(on: img)
        }
    }

    private func openServerAttachment(_ att: TaskAttachment) {
        guard att.isImage else { return }
        Task {
            if let data = try? await repository.api.downloadTaskFile(fileId: att.id),
               let img = UIImage(data: data) {
                await MainActor.run {
                    previewImage = img
                    showPreviewSheet = true
                }
            }
        }
    }

    private func saveTicket(_ d: TicketDetail) {
        if markAsRepaired && d.isCommentRequiredForRepaired && commentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            actionError = "Для статуса «\(d.repairedStatusName)» обязателен комментарий"
            return
        }
        isSaving = true
        actionError = nil
        Task {
            do {
                var targetId: Int? = markAsRepaired ? d.repairedStatusId : nil
                if markAsRepaired && targetId == nil {
                    targetId = await repository.resolveRepairedStatusIdForSave(taskId: d.id)
                }
                if markAsRepaired && targetId == nil {
                    await MainActor.run {
                        isSaving = false
                        actionError = "В системе не найден статус «Починил»"
                    }
                    return
                }
                let initialWh = d.customFieldsMeta.warehouseField.flatMap {
                    d.customFieldsMeta.initialFieldValues[$0.id]
                } ?? ""
                let includeWarehouse = selectedWarehouseOption != nil && (
                    warehouseManualOverride ||
                    warehouseAutoSelected ||
                    initialWh.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                )
                let cfPayload = IntraCustomFieldsLogic.buildCustomFieldsUpdatePayload(
                    meta: d.customFieldsMeta,
                    partRows: partItems,
                    warehouseOption: selectedWarehouseOption,
                    includeWarehouse: includeWarehouse,
                    counterValue: counterValue,
                    colorCounterValue: colorCounterValue
                )
                let baseComment = commentText.trimmingCharacters(in: .whitespacesAndNewlines)
                let extraFallback = cfPayload.fallbackCommentLines.joined(separator: "\n\n")
                let effectiveComment: String = {
                    if extraFallback.isEmpty { return commentText }
                    if baseComment.isEmpty { return extraFallback }
                    return "\(baseComment)\n\n\(extraFallback)"
                }()
                let res = try await repository.saveTicketChanges(
                    detail: d,
                    newStatusId: targetId,
                    userComment: effectiveComment,
                    counterValue: counterValue,
                    colorCounterValue: colorCounterValue,
                    serialNumber: serialNumber,
                    pendingPhotos: pendingPhotos,
                    geoSnapshot: geoSnapshot,
                    noAccess: noAccess,
                    customFields: cfPayload.fieldValues,
                    customFieldFallbackNames: cfPayload.comboNameFallbacks,
                    numericCustomFieldKeys: cfPayload.numericFieldKeys,
                    extraCustomFieldsCommentLines: cfPayload.humanFallbackLines
                )
                await MainActor.run {
                    isSaving = false
                    onSavedSwitchToCompleted(res.movedToRepairedTab)
                    dismiss()
                }
            } catch {
                await MainActor.run {
                    isSaving = false
                    actionError = error.localizedDescription
                }
            }
        }
    }

    private func applyLoadedCustomFields(_ loaded: TicketDetail) {
        let meta = loaded.customFieldsMeta
        if !partsEdited {
            let rows = IntraCustomFieldsLogic.parsePartRowsFromFields(meta: meta)
            partItems = rows.isEmpty ? [TicketPartItemRow()] : rows
            if rows.contains(where: \.isIncompleteRow) {
                isPartsExpanded = true
            }
        }
        let wf = meta.warehouseField
        let currentRaw = wf.flatMap { meta.initialFieldValues[$0.id] }
        let ws = IntraCustomFieldsLogic.resolveWarehouseSelection(
            warehouseField: wf,
            currentRawValue: currentRaw,
            engineerDisplayName: repository.currentSession?.displayName,
            otherWarehouse: otherWarehouse,
            previousSelection: selectedWarehouseOption,
            manualOverride: warehouseManualOverride
        )
        warehouseSelectionState = ws
        if ws.shouldEnableOtherWarehouse && !otherWarehouse {
            otherWarehouse = true
            let unlocked = IntraCustomFieldsLogic.resolveWarehouseSelection(
                warehouseField: wf,
                currentRawValue: currentRaw,
                engineerDisplayName: repository.currentSession?.displayName,
                otherWarehouse: true,
                previousSelection: selectedWarehouseOption,
                manualOverride: warehouseManualOverride
            )
            warehouseSelectionState = unlocked
        }
        if !warehouseManualOverride {
            selectedWarehouseOption = warehouseSelectionState.selectedOption
            warehouseAutoSelected = warehouseSelectionState.autoSelected
        }
    }

    private func applyWarehouseFilterChange(_ newOther: Bool, meta: TicketCustomFieldsMeta) {
        otherWarehouse = newOther
        let wf = meta.warehouseField
        let currentRaw = wf.flatMap { meta.initialFieldValues[$0.id] }
        let ws = IntraCustomFieldsLogic.resolveWarehouseSelection(
            warehouseField: wf,
            currentRawValue: currentRaw,
            engineerDisplayName: repository.currentSession?.displayName,
            otherWarehouse: newOther,
            previousSelection: selectedWarehouseOption,
            manualOverride: warehouseManualOverride
        )
        warehouseSelectionState = ws
        if !newOther,
           let cur = selectedWarehouseOption,
           !ws.visibleOptions.contains(where: { $0.id == cur.id }) {
            selectedWarehouseOption = ws.selectedOption
            warehouseAutoSelected = ws.autoSelected
            warehouseManualOverride = false
        } else if !warehouseManualOverride {
            selectedWarehouseOption = ws.selectedOption
            warehouseAutoSelected = ws.autoSelected
        }
    }

    private func transitionToStatus(_ target: AvailableStatusTransition) {
        isTransitioningStatus = true
        actionError = nil
        Task {
            do {
                try await repository.transitionTicketStatus(taskId: taskId, targetStatusId: target.id)
                await loadDetailAsync()
                await MainActor.run { isTransitioningStatus = false }
            } catch {
                await MainActor.run {
                    isTransitioningStatus = false
                    actionError = error.localizedDescription
                }
            }
        }
    }
}
