import SwiftUI

struct TaskListView: View {
    @ObservedObject var repository: IntraRepository
    @ObservedObject var locationService: LocationService
    @ObservedObject private var notificationManager = NotificationManager.shared

    @State private var selectedTab: TicketTab = .inWork
    @State private var searchQuery: String = ""
    @State private var searchScopedToTab: Bool = false
    @State private var isLoading: Bool = false
    @State private var errorMessage: String?
    @State private var showVpnHint: Bool = false
    @State private var showLogoutConfirm = false
    @State private var selectedTaskId: Int?

    private let autoRefreshTimer = Timer.publish(every: 60, on: .main, in: .common).autoconnect()

    private var filteredTickets: (counts: [TicketTab: Int], selectedTabMatchCount: Int, totalSearchMatches: Int, visible: [TicketItem]) {
        IntraCustomFieldsLogic.computeUnifiedBucketsAndSearch(
            buckets: repository.bucketTickets,
            selectedTab: selectedTab,
            searchQuery: searchQuery,
            searchScopedToTab: searchScopedToTab
        )
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                headerBanner
                controlsSection
                listBody
            }
            .background(IntraColors.backgroundIce.ignoresSafeArea())
            .navigationDestination(isPresented: Binding(
                get: { selectedTaskId != nil },
                set: { presented in if !presented { selectedTaskId = nil } }
            )) {
                if let taskId = selectedTaskId {
                    TaskDetailView(
                        taskId: taskId,
                        repository: repository,
                        locationService: locationService,
                        onSavedSwitchToCompleted: { movedToRepaired in
                            if movedToRepaired {
                                selectedTab = .completed
                            }
                            refresh()
                        }
                    )
                }
            }
            .alert("Выйти из аккаунта?", isPresented: $showLogoutConfirm) {
                Button("Выйти", role: .destructive) { repository.logoutImmediate() }
                Button("Отмена", role: .cancel) {}
            }
            .task {
                if let deepLinkId = notificationManager.pendingOpenTaskId {
                    selectedTaskId = deepLinkId
                    notificationManager.pendingOpenTaskId = nil
                }
                if repository.tickets.isEmpty || repository.lastUpdatedTime.isEmpty {
                    await reloadAsync()
                }
            }
            .onChange(of: notificationManager.pendingOpenTaskId) { newId in
                if let newId {
                    selectedTaskId = newId
                    notificationManager.pendingOpenTaskId = nil
                }
            }
            .onReceive(autoRefreshTimer) { _ in
                if !isLoading {
                    Task { await reloadAsync() }
                }
            }
        }
    }

    private var headerBanner: some View {
        let user = repository.currentSession
        return HStack(spacing: 10) {
            Circle()
                .fill(Color.white.opacity(0.22))
                .frame(width: 40, height: 40)
                .overlay(Text(initials(user?.displayName)).font(.subheadline.bold()).foregroundColor(.white))
                .overlay(
                    Circle()
                        .fill(Color.green)
                        .frame(width: 10, height: 10)
                        .overlay(Circle().stroke(IntraColors.brandBlueDeep, lineWidth: 2)),
                    alignment: .bottomTrailing
                )

            VStack(alignment: .leading, spacing: 2) {
                Text(user?.displayName ?? "Инженер")
                    .font(.headline)
                    .foregroundColor(.white)
                    .lineLimit(1)
                Text(user?.position ?? user?.login ?? "")
                    .font(.caption)
                    .foregroundColor(.white.opacity(0.9))
                    .lineLimit(1)
            }

            Spacer()

            Text("GPS")
                .font(.caption2.bold())
                .foregroundColor(.white)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(locationService.accessStatus == .ready ? Color.green.opacity(0.35) : IntraColors.warningAmber.opacity(0.6))
                .clipShape(Capsule())

            Button {
                refresh()
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.body.weight(.semibold))
                    .foregroundColor(.white)
                    .frame(width: 36, height: 36)
                    .background(Color.white.opacity(0.16))
                    .clipShape(RoundedRectangle(cornerRadius: 10))
            }

            Button {
                showLogoutConfirm = true
            } label: {
                Image(systemName: "rectangle.portrait.and.arrow.right")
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

    private var controlsSection: some View {
        let stats = filteredTickets
        let hasSearch = !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(spacing: 10) {
            HStack {
                Image(systemName: "magnifyingglass").foregroundColor(IntraColors.textTertiary)
                TextField("Поиск по всем разделам...", text: $searchQuery)
                    .textInputAutocapitalization(.never)
                if !searchQuery.isEmpty {
                    Button {
                        searchQuery = ""
                        searchScopedToTab = false
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundColor(IntraColors.textTertiary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .onChange(of: searchQuery) { _ in
                searchScopedToTab = false
            }
            .padding(.horizontal, 12)
            .frame(height: 44)
            .background(IntraColors.surfaceMuted)
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(IntraColors.subtleBorder))

            LazyVGrid(
                columns: [
                    GridItem(.flexible(), spacing: 6),
                    GridItem(.flexible(), spacing: 6)
                ],
                spacing: 6
            ) {
                ForEach(TicketTab.allCases) { tab in
                    tabButton(tab: tab, count: stats.counts[tab] ?? 0)
                }
            }
            .padding(6)
            .background(IntraColors.backgroundIce)
            .clipShape(RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(IntraColors.subtleBorder))

            if hasSearch {
                HStack(spacing: 8) {
                    Text(searchScopedToTab
                        ? "Раздел «\(selectedTab.label)»: найдено \(stats.selectedTabMatchCount)"
                        : "Поиск по всем разделам: найдено \(stats.totalSearchMatches)")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(IntraColors.brandBlueDeep)
                    Spacer()
                    if searchScopedToTab && stats.totalSearchMatches > stats.selectedTabMatchCount {
                        Button("Показать все (\(stats.totalSearchMatches))") {
                            searchScopedToTab = false
                        }
                        .font(.caption.bold())
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(IntraColors.skyTint)
                .clipShape(RoundedRectangle(cornerRadius: 10))
            }

            HStack {
                Text("Автообновление: 1 мин")
                Spacer()
                Text(isLoading ? "Синхронизация..." : (repository.lastUpdatedTime.isEmpty ? "Ожидание..." : "Обновлено: \(repository.lastUpdatedTime)"))
            }
            .font(.caption2)
            .foregroundColor(IntraColors.textTertiary)
        }
        .padding(12)
        .background(IntraColors.surfaceWhite)
        .overlay(Divider(), alignment: .bottom)
    }

    private func tabAccentColor(_ tab: TicketTab) -> Color {
        switch tab {
        case .inWork: return IntraColors.brandPrimary
        case .completed: return IntraColors.emeraldSuccess
        case .requiresDocument: return IntraColors.warningAmber
        case .observer: return IntraColors.brandPrimary
        case .closed: return Color(red: 0.28, green: 0.33, blue: 0.41)
        case .rejected: return IntraColors.errorRed
        }
    }

    private func tabButton(tab: TicketTab, count: Int) -> some View {
        let active = selectedTab == tab
        let accent = tabAccentColor(tab)
        return Button {
            selectedTab = tab
            if !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                searchScopedToTab = true
            }
        } label: {
            HStack(spacing: 6) {
                Text(tab.label)
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                Spacer(minLength: 2)
                Text("\(count)")
                    .font(.caption2.bold())
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(active ? Color.white.opacity(0.24) : IntraColors.backgroundIce)
                    .clipShape(Capsule())
            }
            .foregroundColor(active ? .white : IntraColors.textPrimary)
            .padding(.horizontal, 10)
            .frame(maxWidth: .infinity)
            .frame(height: 44)
            .background(active ? accent : IntraColors.surfaceWhite)
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .overlay(
                RoundedRectangle(cornerRadius: 12)
                    .stroke(active ? accent : IntraColors.subtleBorder, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
    }

    private var listBody: some View {
        let stats = filteredTickets
        let outboxMap = Dictionary(uniqueKeysWithValues: repository.outboxEntries.map { ($0.taskId, $0) })

        return ScrollView {
            LazyVStack(spacing: 10) {
                if !notificationManager.isAuthorized {
                    HStack(spacing: 8) {
                        Image(systemName: "bell.slash.fill")
                            .font(.subheadline)
                            .foregroundColor(IntraColors.warningAmber)
                        Text("Уведомления о заявках и сроках отключены")
                            .font(.caption.weight(.medium))
                            .foregroundColor(IntraColors.textPrimary)
                        Spacer()
                        Button("Включить") {
                            Task {
                                await notificationManager.requestOrOpenSettings()
                                if let uid = repository.currentSession?.userId, notificationManager.isAuthorized {
                                    await notificationManager.processTicketsAndSchedule(userId: uid, tickets: repository.tickets)
                                }
                            }
                        }
                        .font(.caption.bold())
                        .buttonStyle(.borderedProminent)
                        .tint(IntraColors.warningAmber)
                    }
                    .padding(10)
                    .background(IntraColors.warningTint)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                }

                if !repository.outboxEntries.isEmpty {
                    HStack {
                        Text("Ожидают отправки в Интру: \(repository.outboxEntries.count)")
                            .font(.footnote.bold())
                        Spacer()
                        Button(repository.isSyncingOutbox ? "Отправка..." : "Отправить") {
                            Task { await repository.syncPendingOutboxNow() }
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(IntraColors.warningAmber)
                        .disabled(repository.isSyncingOutbox)
                    }
                    .padding(12)
                    .background(IntraColors.warningTint)
                    .clipShape(RoundedRectangle(cornerRadius: 14))
                }

                if let errorMessage {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(errorMessage).font(.footnote).foregroundColor(IntraColors.errorRed)
                            Spacer()
                            Button("Повторить") { refresh() }.font(.footnote.bold())
                        }
                        if showVpnHint {
                            Button("Скопировать \(IntraConfig.serverDisplayHost) для исключений VPN") {
                                UIPasteboard.general.string = IntraConfig.serverDisplayHost
                            }
                            .font(.caption.bold())
                            .buttonStyle(.bordered)
                        }
                    }
                    .padding(12)
                    .background(IntraColors.errorTint)
                    .clipShape(RoundedRectangle(cornerRadius: 14))
                }

                if stats.visible.isEmpty {
                    Text(isLoading ? "Загрузка списка заявок..." : "Нет заявок в выбранной вкладке")
                        .font(.subheadline)
                        .foregroundColor(IntraColors.textSecondary)
                        .frame(maxWidth: .infinity)
                        .padding(32)
                        .intraCard()
                } else {
                    ForEach(stats.visible) { t in
                        let queued = outboxMap[t.id]
                        Button {
                            selectedTaskId = t.id
                        } label: {
                            ticketRow(t, queued: queued)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(14)
        }
        .refreshable {
            await reloadAsync()
        }
    }

    private func ticketRow(_ t: TicketItem, queued: PendingOutboxEntry?) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("#\(t.id)")
                    .font(.subheadline.bold())
                    .foregroundColor(IntraColors.brandBlueDeep)
                if !t.priorityName.isEmpty {
                    IntraPill(text: t.priorityName, fg: IntraColors.textSecondary, bg: IntraColors.backgroundIce)
                }
                Spacer()
                IntraPill(text: t.statusName)
            }

            Text(t.name)
                .font(.subheadline.weight(.semibold))
                .foregroundColor(IntraColors.textPrimary)
                .multilineTextAlignment(.leading)

            if !t.descriptionPreview.isEmpty {
                Text(t.descriptionPreview)
                    .font(.caption)
                    .foregroundColor(IntraColors.textSecondary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
            }

            HStack(alignment: .bottom) {
                VStack(alignment: .leading, spacing: 2) {
                    if !t.serviceName.isEmpty { Text(t.serviceName) }
                    if !t.creatorName.isEmpty { Text("Заявитель: \(t.creatorName)") }
                }
                .font(.caption2)
                .foregroundColor(IntraColors.textSecondary)

                Spacer()

                HStack(spacing: 6) {
                    if t.attachmentCount > 0 {
                        IntraPill(text: "📎 \(t.attachmentCount)", fg: IntraColors.textSecondary, bg: IntraColors.backgroundIce)
                    }
                    if let q = queued {
                        IntraPill(text: "Очередь: \(q.recordedAtText)", fg: IntraColors.warningAmber, bg: IntraColors.warningTint)
                    }
                    if t.hasHadRepairedStatus {
                        IntraPill(text: IntraConfig.repairedStatusName, fg: IntraColors.emeraldDeep, bg: IntraColors.emeraldTint)
                    }
                }
            }

            Divider()

            HStack {
                Text(t.deadlineText.isEmpty ? "Без срока" : (t.isOverdue ? "Просрочено (\(t.deadlineText))" : "Срок: \(t.deadlineText)"))
                    .font(.caption2.weight(t.isOverdue ? .bold : .regular))
                    .foregroundColor(t.isOverdue ? IntraColors.errorRed : IntraColors.textTertiary)
                Spacer()
                Text(t.changedText)
                    .font(.caption2)
                    .foregroundColor(IntraColors.textTertiary)
            }
        }
        .intraCard(borderColor: t.isOverdue ? IntraColors.errorRed.opacity(0.6) : IntraColors.subtleBorder, cornerRadius: 18)
    }

    private func refresh() {
        Task { await reloadAsync() }
    }

    private func reloadAsync() async {
        let hasCachedAny = repository.bucketTickets.values.contains { !$0.isEmpty }
        isLoading = !hasCachedAny
        errorMessage = nil
        showVpnHint = false
        if !repository.outboxEntries.isEmpty {
            await repository.syncPendingOutboxNow()
        }
        do {
            try await repository.loadAllTicketBuckets()
        } catch {
            if !hasCachedAny {
                errorMessage = error.localizedDescription
                showVpnHint = (error as? IntraApiError)?.isVpnBlocked == true
            }
        }
        isLoading = false
    }

    private func initials(_ name: String?) -> String {
        let parts = (name ?? "И").split(separator: " ").filter { !$0.isEmpty }
        if parts.count >= 2 {
            return String(parts[0].prefix(1) + parts[1].prefix(1)).uppercased()
        }
        return String((parts.first ?? "И").prefix(1)).uppercased()
    }
}
