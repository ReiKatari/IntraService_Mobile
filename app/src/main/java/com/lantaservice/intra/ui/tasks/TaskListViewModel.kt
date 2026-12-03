package com.lantaservice.intra.ui.tasks

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.lantaservice.intra.data.model.TicketBucketsSnapshot
import com.lantaservice.intra.data.model.TicketItem
import com.lantaservice.intra.data.repository.IntraNetworkException
import com.lantaservice.intra.data.repository.IntraRepository
import com.lantaservice.intra.data.storage.PendingOutboxEntry
import com.lantaservice.intra.util.DateAndTextFormatter
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.time.LocalDateTime
import java.util.EnumMap

enum class TicketTab(val label: String) {
    IN_WORK("В работе"),
    COMPLETED("Выполнено"),
    REQUIRES_DOCUMENT("Требуется документ"),
    OBSERVER("В наблюдателях"),
    CLOSED("Закрытые"),
    REJECTED("Отклонена")
}

@Immutable
data class TaskListUiState(
    val isLoading: Boolean = true,
    val isRefreshing: Boolean = false,
    val isAutoRefreshing: Boolean = false,
    val isResolvingHistory: Boolean = false,
    val lastUpdatedTime: String = "",
    val buckets: Map<TicketTab, List<TicketItem>> = emptyMap(),
    val tabCounts: Map<TicketTab, Int> = TicketTab.entries.associateWith { 0 },
    val visibleTickets: List<TicketItem> = emptyList(),
    val outboxByTaskId: Map<Int, PendingOutboxEntry> = emptyMap(),
    val outboxCount: Int = 0,
    val isSyncingOutbox: Boolean = false,
    val selectedTab: TicketTab = TicketTab.IN_WORK,
    val searchQuery: String = "",
    val searchScopedToTab: Boolean = false,
    val totalSearchMatches: Int = 0,
    val selectedTabMatchCount: Int = 0,
    val errorMessage: String? = null,
    val showVpnSettingsHint: Boolean = false
) {
    fun countOf(tab: TicketTab): Int = tabCounts[tab] ?: 0

    companion object {
        fun matchesSearch(t: TicketItem, q: String): Boolean {
            if (q.isEmpty()) return true
            return t.id.toString().contains(q) ||
                t.name.lowercase().contains(q) ||
                t.serviceName.lowercase().contains(q) ||
                t.categories.lowercase().contains(q) ||
                t.creatorName.lowercase().contains(q) ||
                t.statusName.lowercase().contains(q) ||
                t.descriptionPreview.lowercase().contains(q) ||
                t.executors.lowercase().contains(q)
        }

        fun bucketsFromSnapshot(snap: TicketBucketsSnapshot): Map<TicketTab, List<TicketItem>> = mapOf(
            TicketTab.IN_WORK to snap.inWork,
            TicketTab.COMPLETED to snap.completed,
            TicketTab.REQUIRES_DOCUMENT to snap.requiresDocument,
            TicketTab.OBSERVER to snap.observer,
            TicketTab.CLOSED to snap.closed,
            TicketTab.REJECTED to snap.rejected
        )

        fun bucketsFromCachedList(cached: List<TicketItem>): Map<TicketTab, List<TicketItem>> = mapOf(
            TicketTab.IN_WORK to cached.filter { !it.hasHadRepairedStatus && !it.isClosed && !it.isRejected },
            TicketTab.COMPLETED to cached.filter { (it.hasHadRepairedStatus || it.isClosed) && !it.isRejected },
            TicketTab.REQUIRES_DOCUMENT to emptyList(),
            TicketTab.OBSERVER to emptyList(),
            TicketTab.CLOSED to emptyList(),
            TicketTab.REJECTED to emptyList()
        )

        fun recompute(state: TaskListUiState): TaskListUiState {
            val q = state.searchQuery.trim().lowercase()
            val counts = EnumMap<TicketTab, Int>(TicketTab::class.java)
            val matchedByTab = EnumMap<TicketTab, List<TicketItem>>(TicketTab::class.java)

            for (tab in TicketTab.entries) {
                val list = state.buckets[tab].orEmpty()
                val matched = if (q.isEmpty()) list else list.filter { matchesSearch(it, q) }
                matchedByTab[tab] = matched
                counts[tab] = if (q.isEmpty()) list.size else matched.size
            }

            val selectedList = matchedByTab[state.selectedTab].orEmpty()
            if (q.isEmpty()) {
                return state.copy(
                    tabCounts = counts,
                    visibleTickets = selectedList,
                    totalSearchMatches = selectedList.size,
                    selectedTabMatchCount = selectedList.size
                )
            }

            val seen = HashSet<Int>()
            val allMatched = mutableListOf<TicketItem>()
            for (item in selectedList) {
                if (seen.add(item.id)) allMatched += item
            }
            for (tab in TicketTab.entries) {
                if (tab != state.selectedTab) {
                    for (item in matchedByTab[tab].orEmpty()) {
                        if (seen.add(item.id)) allMatched += item
                    }
                }
            }

            return state.copy(
                tabCounts = counts,
                visibleTickets = if (state.searchScopedToTab) selectedList else allMatched,
                totalSearchMatches = allMatched.size,
                selectedTabMatchCount = selectedList.size
            )
        }
    }
}

class TaskListViewModel(
    private val repository: IntraRepository
) : ViewModel() {

    private val initialBucketsSnap = repository.getCachedBucketsForCurrentUser()
    private val initialCached = repository.getCachedTicketsForCurrentUser()
    private val initialBucketsMap = initialBucketsSnap?.let { TaskListUiState.bucketsFromSnapshot(it) }
        ?: TaskListUiState.bucketsFromCachedList(initialCached)
    private val initialOutbox = repository.outboxEntries.value.associateBy { it.taskId }

    private val _uiState = MutableStateFlow(
        TaskListUiState.recompute(
            TaskListUiState(
                isLoading = initialBucketsMap.values.all { it.isEmpty() },
                buckets = initialBucketsMap,
                outboxByTaskId = initialOutbox,
                outboxCount = initialOutbox.size
            )
        )
    )
    val uiState: StateFlow<TaskListUiState> = _uiState.asStateFlow()

    private var loadJob: Job? = null

    init {
        viewModelScope.launch {
            repository.outboxEntries.collect { entries ->
                val map = entries.associateBy { it.taskId }
                _uiState.update { state ->
                    state.copy(outboxByTaskId = map, outboxCount = entries.size)
                }
            }
        }
        viewModelScope.launch {
            repository.isSyncingOutbox.collect { syncing ->
                _uiState.update { it.copy(isSyncingOutbox = syncing) }
            }
        }
        viewModelScope.launch {
            repository.outboxSyncedEvents.collect { notice ->
                if (notice.movedToRepairedTab) {
                    _uiState.update {
                        TaskListUiState.recompute(it.copy(selectedTab = TicketTab.COMPLETED))
                    }
                }
                silentAutoRefresh()
            }
        }
        loadTickets(isPullToRefresh = false)
    }

    fun selectTab(tab: TicketTab) {
        _uiState.update { state ->
            TaskListUiState.recompute(
                state.copy(
                    selectedTab = tab,
                    searchScopedToTab = state.searchQuery.isNotBlank()
                )
            )
        }
    }

    fun onSearchQueryChange(query: String) {
        _uiState.update { state ->
            TaskListUiState.recompute(
                state.copy(
                    searchQuery = query,
                    searchScopedToTab = false
                )
            )
        }
    }

    fun showAllSearchMatches() {
        _uiState.update { state ->
            TaskListUiState.recompute(state.copy(searchScopedToTab = false))
        }
    }

    fun syncOutboxNow() {
        viewModelScope.launch {
            repository.syncPendingOutboxNow()
        }
    }

    fun loadTickets(isPullToRefresh: Boolean = false) {
        loadJob?.cancel()
        loadJob = viewModelScope.launch {
            _uiState.update { state ->
                state.copy(
                    isLoading = state.visibleTickets.isEmpty() && !isPullToRefresh,
                    isRefreshing = isPullToRefresh,
                    isAutoRefreshing = false,
                    errorMessage = null,
                    showVpnSettingsHint = false
                )
            }
            if (_uiState.value.outboxCount > 0) {
                repository.triggerOutboxSyncAsync()
            }
            val result = repository.loadAllTicketBucketsProgressive { snap ->
                _uiState.update { state ->
                    TaskListUiState.recompute(
                        state.copy(
                            isLoading = false,
                            buckets = TaskListUiState.bucketsFromSnapshot(snap),
                            isResolvingHistory = snap.isResolvingHistory,
                            errorMessage = null,
                            showVpnSettingsHint = false
                        )
                    )
                }
            }
            result.onSuccess { snap ->
                _uiState.update { state ->
                    TaskListUiState.recompute(
                        state.copy(
                            isLoading = false,
                            isRefreshing = false,
                            isResolvingHistory = snap.isResolvingHistory,
                            buckets = TaskListUiState.bucketsFromSnapshot(snap),
                            lastUpdatedTime = DateAndTextFormatter.formatLocalDateTime(LocalDateTime.now()),
                            errorMessage = null,
                            showVpnSettingsHint = false
                        )
                    )
                }
            }.onFailure { err ->
                val isVpn = (err as? IntraNetworkException)?.isVpnBlocked == true
                _uiState.update { state ->
                    state.copy(
                        isLoading = false,
                        isRefreshing = false,
                        isResolvingHistory = false,
                        errorMessage = err.message ?: "Не удалось загрузить заявки",
                        showVpnSettingsHint = isVpn
                    )
                }
            }
        }
    }

    /**
     * Silent background refresh triggered every 60 seconds while screen is active.
     */
    fun silentAutoRefresh() {
        val cur = _uiState.value
        if (cur.isLoading || cur.isRefreshing || cur.isAutoRefreshing) return
        if (loadJob?.isActive == true) return

        loadJob = viewModelScope.launch {
            _uiState.update { it.copy(isAutoRefreshing = true) }
            if (_uiState.value.outboxCount > 0) {
                repository.triggerOutboxSyncAsync()
            }
            val result = repository.loadAllTicketBucketsProgressive { snap ->
                _uiState.update { state ->
                    TaskListUiState.recompute(
                        state.copy(
                            buckets = TaskListUiState.bucketsFromSnapshot(snap),
                            isResolvingHistory = snap.isResolvingHistory
                        )
                    )
                }
            }
            result.onSuccess { snap ->
                _uiState.update { state ->
                    TaskListUiState.recompute(
                        state.copy(
                            isAutoRefreshing = false,
                            isResolvingHistory = snap.isResolvingHistory,
                            buckets = TaskListUiState.bucketsFromSnapshot(snap),
                            lastUpdatedTime = DateAndTextFormatter.formatLocalDateTime(LocalDateTime.now()),
                            errorMessage = null
                        )
                    )
                }
            }.onFailure { err ->
                val isVpn = (err as? IntraNetworkException)?.isVpnBlocked == true
                _uiState.update { state ->
                    val allEmpty = state.buckets.values.all { it.isEmpty() }
                    state.copy(
                        isAutoRefreshing = false,
                        isResolvingHistory = false,
                        errorMessage = if (allEmpty) err.message else state.errorMessage,
                        showVpnSettingsHint = if (allEmpty) isVpn else state.showVpnSettingsHint
                    )
                }
            }
        }
    }

    fun onTicketSaved(movedToRepairedTab: Boolean) {
        val cached = repository.getCachedTicketsForCurrentUser()
        _uiState.update { state ->
            val updatedBuckets = state.buckets.toMutableMap()
            updatedBuckets[TicketTab.IN_WORK] = cached.filter { !it.hasHadRepairedStatus && !it.isClosed && !it.isRejected }
            updatedBuckets[TicketTab.COMPLETED] = cached.filter { (it.hasHadRepairedStatus || it.isClosed) && !it.isRejected }
            TaskListUiState.recompute(
                state.copy(
                    buckets = updatedBuckets,
                    selectedTab = if (movedToRepairedTab) TicketTab.COMPLETED else state.selectedTab
                )
            )
        }
        loadTickets(isPullToRefresh = false)
    }

    fun logoutImmediate() {
        repository.logoutImmediate()
    }

    class Factory(private val repository: IntraRepository) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T {
            return TaskListViewModel(repository) as T
        }
    }
}
