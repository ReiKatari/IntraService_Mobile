package com.lantaservice.intra.ui.tasks

import android.content.res.Configuration
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Logout
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Inventory2
import androidx.compose.material.icons.rounded.LocationOn
import androidx.compose.material.icons.rounded.NotificationsOff
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material.icons.rounded.CloudUpload
import androidx.compose.material.icons.rounded.TaskAlt
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.lantaservice.intra.data.model.TicketFilter
import com.lantaservice.intra.data.model.TicketItem
import com.lantaservice.intra.data.model.UserSession
import com.lantaservice.intra.data.network.IntraConnectionManager
import com.lantaservice.intra.data.storage.PendingOutboxEntry
import com.lantaservice.intra.data.update.UpdateUiState
import com.lantaservice.intra.ui.components.IntraHeaderBanner
import com.lantaservice.intra.ui.components.intraHeaderInsetsPadding
import com.lantaservice.intra.ui.components.PriorityDotAndLabel
import com.lantaservice.intra.ui.components.ShimmerTicketCard
import com.lantaservice.intra.ui.components.StatusPill
import com.lantaservice.intra.ui.theme.IntraColors
import com.lantaservice.intra.util.DateAndTextFormatter
import kotlinx.coroutines.delay

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TaskListScreen(
    session: UserSession,
    viewModel: TaskListViewModel,
    hasAvailableUpdate: Boolean = false,
    updateState: UpdateUiState = UpdateUiState.Idle,
    notificationsEnabled: Boolean = true,
    onEnableNotifications: () -> Unit = {},
    onOpenUpdateDialog: () -> Unit = {},
    onCheckUpdate: () -> Unit = {},
    onOpenTicket: (Int) -> Unit,
    onExitApp: () -> Unit = {}
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current
    val context = LocalContext.current
    val isLandscape = LocalConfiguration.current.orientation == Configuration.ORIENTATION_LANDSCAPE
    var showLogoutConfirm by remember { mutableStateOf(false) }

    // Automatic 1-minute refresh while app is in foreground
    LaunchedEffect(lifecycleOwner) {
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                delay(60_000L)
                viewModel.silentAutoRefresh()
            }
        }
    }

    if (showLogoutConfirm) {
        AlertDialog(
            onDismissRequest = { showLogoutConfirm = false },
            title = { Text("Выйти из приложения?") },
            text = { Text("Текущая сессия будет завершена, а приложение полностью закрыто.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        showLogoutConfirm = false
                        onExitApp()
                    }
                ) {
                    Text("Выйти", color = IntraColors.ErrorRed)
                }
            },
            dismissButton = {
                TextButton(onClick = { showLogoutConfirm = false }) {
                    Text("Отмена")
                }
            }
        )
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(IntraColors.BackgroundIce)
            .navigationBarsPadding()
    ) {
        IntraHeaderBanner(modifier = Modifier.fillMaxWidth()) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .intraHeaderInsetsPadding()
                    .padding(
                        horizontal = if (isLandscape) 14.dp else 16.dp,
                        vertical = if (isLandscape) 5.dp else 12.dp
                    )
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(if (isLandscape) 8.dp else 10.dp)
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.weight(1f)
                    ) {
                        val avatarSize = if (isLandscape) 32.dp else 42.dp
                        Box(contentAlignment = Alignment.BottomEnd) {
                            Box(
                                modifier = Modifier
                                    .size(avatarSize)
                                    .clip(CircleShape)
                                    .background(Color.White.copy(alpha = 0.24f)),
                                contentAlignment = Alignment.Center
                            ) {
                                Text(
                                    text = DateAndTextFormatter.initialsOf(session.displayName),
                                    color = Color.White,
                                    style = if (isLandscape) {
                                        MaterialTheme.typography.labelLarge
                                    } else {
                                        MaterialTheme.typography.titleMedium
                                    },
                                    fontWeight = FontWeight.Bold
                                )
                            }
                            Box(
                                modifier = Modifier
                                    .size(if (isLandscape) 10.dp else 13.dp)
                                    .clip(CircleShape)
                                    .background(IntraColors.EmeraldSuccess)
                                    .padding(2.dp)
                            )
                        }
                        Spacer(modifier = Modifier.width(if (isLandscape) 10.dp else 12.dp))
                        if (isLandscape) {
                            Row(
                                modifier = Modifier.weight(1f),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Column(modifier = Modifier.weight(1f, fill = false)) {
                                    Text(
                                        text = session.displayName,
                                        color = Color.White,
                                        style = MaterialTheme.typography.titleSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    val roleLabel = session.position?.takeIf { it.isNotBlank() } ?: session.login
                                    Text(
                                        text = roleLabel,
                                        color = Color.White.copy(alpha = 0.86f),
                                        style = MaterialTheme.typography.labelSmall,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                                Surface(
                                    shape = RoundedCornerShape(50),
                                    color = Color.White.copy(alpha = 0.18f)
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.LocationOn,
                                            contentDescription = null,
                                            tint = Color(0xFF9AF5C6),
                                            modifier = Modifier.size(11.dp)
                                        )
                                        Spacer(modifier = Modifier.width(3.dp))
                                        Text(
                                            text = "GPS",
                                            color = Color.White,
                                            style = MaterialTheme.typography.labelSmall
                                        )
                                    }
                                }
                            }
                        } else {
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(3.dp)
                            ) {
                                Text(
                                    text = session.displayName,
                                    color = Color.White,
                                    style = MaterialTheme.typography.titleMedium,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis
                                )
                                Text(
                                    text = session.position?.takeIf { it.isNotBlank() } ?: session.login,
                                    color = Color.White.copy(alpha = 0.88f),
                                    style = MaterialTheme.typography.bodySmall,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis
                                )
                                Surface(
                                    shape = RoundedCornerShape(50),
                                    color = Color.White.copy(alpha = 0.18f)
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.LocationOn,
                                            contentDescription = null,
                                            tint = Color(0xFF9AF5C6),
                                            modifier = Modifier.size(11.dp)
                                        )
                                        Spacer(modifier = Modifier.width(3.dp))
                                        Text(
                                            text = "GPS",
                                            color = Color.White,
                                            style = MaterialTheme.typography.labelSmall
                                        )
                                    }
                                }
                            }
                        }
                    }

                    val btnSize = if (isLandscape) 34.dp else 38.dp
                    val iconSize = if (isLandscape) 18.dp else 20.dp
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        if (hasAvailableUpdate) {
                            IconButton(
                                onClick = onOpenUpdateDialog,
                                modifier = Modifier.size(btnSize),
                                colors = IconButtonDefaults.iconButtonColors(
                                    containerColor = Color.White.copy(alpha = 0.16f),
                                    contentColor = Color(0xFF9AF5C6)
                                )
                            ) {
                                Icon(
                                    Icons.Rounded.SystemUpdate,
                                    contentDescription = "Обновление",
                                    modifier = Modifier.size(iconSize)
                                )
                            }
                        }
                        IconButton(
                            onClick = {
                                viewModel.loadTickets(isPullToRefresh = true)
                                onCheckUpdate()
                            },
                            modifier = Modifier.size(btnSize),
                            colors = IconButtonDefaults.iconButtonColors(
                                containerColor = Color.White.copy(alpha = 0.16f),
                                contentColor = Color.White
                            )
                        ) {
                            Icon(
                                Icons.Rounded.Refresh,
                                contentDescription = "Обновить",
                                modifier = Modifier.size(iconSize)
                            )
                        }
                        IconButton(
                            onClick = { showLogoutConfirm = true },
                            modifier = Modifier.size(btnSize),
                            colors = IconButtonDefaults.iconButtonColors(
                                containerColor = Color.White.copy(alpha = 0.16f),
                                contentColor = Color.White
                            )
                        ) {
                            Icon(
                                Icons.AutoMirrored.Rounded.Logout,
                                contentDescription = "Выйти",
                                modifier = Modifier.size(iconSize)
                            )
                        }
                    }
                }
            }
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(IntraColors.SurfaceWhite)
                .padding(
                    horizontal = if (isLandscape) 14.dp else 16.dp,
                    vertical = if (isLandscape) 6.dp else 10.dp
                ),
            verticalArrangement = Arrangement.spacedBy(if (isLandscape) 4.dp else 10.dp)
        ) {
            if (isLandscape) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    CompactSearchField(
                        query = state.searchQuery,
                        onQueryChange = viewModel::onSearchQueryChange,
                        compact = true,
                        modifier = Modifier.weight(1.05f)
                    )
                    if (state.selectedFilter == TicketFilter.ALL) {
                        TicketTabSwitcher(
                            selectedTab = state.selectedTab,
                            countWithoutRepaired = state.countWithoutRepaired,
                            countHadRepaired = state.countHadRepaired,
                            compact = true,
                            onSelectTab = viewModel::selectTab,
                            modifier = Modifier.weight(1f)
                        )
                    }
                }
            } else {
                CompactSearchField(
                    query = state.searchQuery,
                    onQueryChange = viewModel::onSearchQueryChange,
                    compact = false,
                    modifier = Modifier.fillMaxWidth()
                )

                if (state.selectedFilter == TicketFilter.ALL) {
                    TicketTabSwitcher(
                        selectedTab = state.selectedTab,
                        countWithoutRepaired = state.countWithoutRepaired,
                        countHadRepaired = state.countHadRepaired,
                        compact = false,
                        onSelectTab = viewModel::selectTab,
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            }

            CompactFilterChipsRow(
                selectedFilter = state.selectedFilter,
                activeResultCount = state.visibleTickets.size,
                onSelectFilter = viewModel::selectFilter
            )

            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        modifier = Modifier
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(IntraColors.EmeraldSuccess)
                    )
                    Spacer(modifier = Modifier.width(6.dp))
                    Text(
                        text = "Автообновление: 1 мин",
                        style = MaterialTheme.typography.labelSmall,
                        color = IntraColors.TextTertiary
                    )
                }
                Spacer(modifier = Modifier.width(8.dp))
                Text(
                    text = when {
                        state.isAutoRefreshing -> "Синхронизация..."
                        state.lastUpdatedTime.isNotBlank() -> "Обновлено: ${state.lastUpdatedTime}"
                        else -> ""
                    },
                    style = MaterialTheme.typography.labelSmall,
                    color = if (state.isAutoRefreshing) IntraColors.BrandPrimary else IntraColors.TextTertiary
                )
            }
        }

        AnimatedVisibility(visible = !notificationsEnabled) {
            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 5.dp),
                shape = RoundedCornerShape(12.dp),
                color = IntraColors.WarningTint,
                border = BorderStroke(1.dp, IntraColors.WarningAmber.copy(alpha = 0.45f))
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Row(
                        modifier = Modifier.weight(1f),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.NotificationsOff,
                            contentDescription = null,
                            tint = IntraColors.WarningAmber,
                            modifier = Modifier.size(18.dp)
                        )
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(
                            text = "Уведомления о новых заявках и сроках отключены",
                            style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.Medium,
                            color = IntraColors.TextPrimary
                        )
                    }
                    Spacer(modifier = Modifier.width(8.dp))
                    TextButton(
                        onClick = onEnableNotifications,
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp)
                    ) {
                        Text(
                            text = "Включить",
                            color = IntraColors.BrandPrimary,
                            fontWeight = FontWeight.Bold,
                            style = MaterialTheme.typography.labelMedium
                        )
                    }
                }
            }
        }

        AnimatedVisibility(visible = updateState !is UpdateUiState.Idle) {
            UpdateAvailableBanner(
                state = updateState,
                onClick = onOpenUpdateDialog
            )
        }

        AnimatedVisibility(visible = state.outboxCount > 0) {
            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 6.dp),
                shape = RoundedCornerShape(14.dp),
                color = IntraColors.WarningTint,
                border = BorderStroke(1.dp, IntraColors.WarningAmber.copy(alpha = 0.45f))
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Row(
                        modifier = Modifier.weight(1f),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        if (state.isSyncingOutbox) {
                            CircularProgressIndicator(
                                color = IntraColors.WarningAmber,
                                strokeWidth = 2.dp,
                                modifier = Modifier.size(18.dp)
                            )
                        } else {
                            Icon(
                                imageVector = Icons.Rounded.CloudUpload,
                                contentDescription = null,
                                tint = IntraColors.WarningAmber,
                                modifier = Modifier.size(18.dp)
                            )
                        }
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(
                            text = if (state.isSyncingOutbox) {
                                "Отправка отложенных заявок (${state.outboxCount})..."
                            } else {
                                "Ожидают отправки в Интру: ${state.outboxCount}"
                            },
                            color = IntraColors.TextPrimary,
                            style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.Medium
                        )
                    }
                    if (!state.isSyncingOutbox) {
                        TextButton(onClick = viewModel::syncOutboxNow) {
                            Text("Отправить", color = IntraColors.WarningAmber, fontWeight = FontWeight.Bold)
                        }
                    }
                }
            }
        }

        AnimatedVisibility(visible = state.isResolvingHistory || state.isAutoRefreshing) {
            LinearProgressIndicator(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(2.dp),
                color = IntraColors.BrandCyan,
                trackColor = IntraColors.SubtleBorder
            )
        }

        AnimatedVisibility(visible = state.errorMessage != null) {
            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 8.dp),
                shape = RoundedCornerShape(14.dp),
                color = IntraColors.ErrorTint
            ) {
                Column(modifier = Modifier.padding(12.dp)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.weight(1f)
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.ErrorOutline,
                                contentDescription = null,
                                tint = IntraColors.ErrorRed,
                                modifier = Modifier.size(20.dp)
                            )
                            Spacer(modifier = Modifier.width(8.dp))
                            Text(
                                text = state.errorMessage.orEmpty(),
                                color = IntraColors.ErrorRed,
                                style = MaterialTheme.typography.bodySmall
                            )
                        }
                        TextButton(onClick = { viewModel.loadTickets(isPullToRefresh = false) }) {
                            Text("Повторить")
                        }
                    }
                    if (state.showVpnSettingsHint) {
                        TextButton(onClick = { IntraConnectionManager.openVpnSettings(context) }) {
                            Text("Открыть настройки VPN", color = IntraColors.ErrorRed)
                        }
                    }
                }
            }
        }

        PullToRefreshBox(
            isRefreshing = state.isRefreshing,
            onRefresh = {
                viewModel.loadTickets(isPullToRefresh = true)
                onCheckUpdate()
            },
            modifier = Modifier.fillMaxSize()
        ) {
            when {
                state.isLoading -> {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(16.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        items(5) { ShimmerTicketCard() }
                    }
                }
                state.visibleTickets.isEmpty() -> {
                    EmptyTicketsState(
                        selectedTab = state.selectedTab,
                        hasSearchQuery = state.searchQuery.isNotBlank(),
                        onRefresh = { viewModel.loadTickets(isPullToRefresh = false) }
                    )
                }
                else -> {
                    AnimatedContent(
                        targetState = state.selectedTab,
                        transitionSpec = {
                            fadeIn(tweenSpring()) togetherWith fadeOut(tweenSpring())
                        },
                        label = "tab_list_transition"
                    ) { tab ->
                        val itemsForTab = if (tab == TicketTab.WITHOUT_REPAIRED) {
                            state.withoutRepairedTickets
                        } else {
                            state.hadRepairedTickets
                        }
                        if (itemsForTab.isEmpty()) {
                            EmptyTicketsState(
                                selectedTab = tab,
                                hasSearchQuery = state.searchQuery.isNotBlank(),
                                onRefresh = { viewModel.loadTickets(isPullToRefresh = false) }
                            )
                        } else {
                            LazyColumn(
                                modifier = Modifier.fillMaxSize(),
                                contentPadding = PaddingValues(16.dp),
                                verticalArrangement = Arrangement.spacedBy(12.dp)
                            ) {
                                items(
                                    items = itemsForTab,
                                    key = { it.id },
                                    contentType = { "ticket_card" }
                                ) { ticket ->
                                    TicketCard(
                                        ticket = ticket,
                                        queuedEntry = state.outboxByTaskId[ticket.id],
                                        onClick = { onOpenTicket(ticket.id) },
                                        modifier = Modifier.animateItem()
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private fun <T> tweenSpring() = spring<T>(
    dampingRatio = Spring.DampingRatioNoBouncy,
    stiffness = Spring.StiffnessMedium
)

@Composable
private fun UpdateAvailableBanner(
    state: UpdateUiState,
    onClick: () -> Unit
) {
    val isError = state is UpdateUiState.Error
    val titleText = when (state) {
        is UpdateUiState.Available -> "Доступно обновление ${state.info.versionName}"
        is UpdateUiState.Downloading -> {
            val pct = if (state.progress >= 0f) " (${(state.progress * 100f).toInt()}%)" else ""
            "Загрузка обновления ${state.info.versionName}$pct"
        }
        is UpdateUiState.ReadyToInstall -> "Обновление ${state.info.versionName} готово"
        is UpdateUiState.Error -> "Ошибка загрузки ${state.info.versionName}"
        UpdateUiState.Idle -> return
    }
    val subtitleText = when (state) {
        is UpdateUiState.Available -> "Нажмите, чтобы посмотреть изменения и установить"
        is UpdateUiState.Downloading -> "Нажмите, чтобы открыть ход загрузки"
        is UpdateUiState.ReadyToInstall -> "Нажмите для запуска установки"
        is UpdateUiState.Error -> "Нажмите, чтобы повторить загрузку"
        UpdateUiState.Idle -> ""
    }
    val actionLabel = when (state) {
        is UpdateUiState.ReadyToInstall -> "Установить"
        is UpdateUiState.Downloading -> "Открыть"
        is UpdateUiState.Error -> "Повтор"
        else -> "Обновить"
    }

    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 6.dp)
            .clip(RoundedCornerShape(14.dp))
            .clickable(onClick = onClick),
        shape = RoundedCornerShape(14.dp),
        color = if (isError) IntraColors.ErrorTint else IntraColors.EmeraldTint,
        border = BorderStroke(
            1.dp,
            if (isError) IntraColors.ErrorRed.copy(alpha = 0.45f) else IntraColors.EmeraldSuccess.copy(alpha = 0.45f)
        )
    ) {
        Column(modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Row(
                    modifier = Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(
                        imageVector = if (isError) Icons.Rounded.ErrorOutline else Icons.Rounded.SystemUpdate,
                        contentDescription = null,
                        tint = if (isError) IntraColors.ErrorRed else IntraColors.EmeraldDeep,
                        modifier = Modifier.size(20.dp)
                    )
                    Spacer(modifier = Modifier.width(8.dp))
                    Column {
                        Text(
                            text = titleText,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.Bold,
                            color = IntraColors.TextPrimary
                        )
                        Text(
                            text = subtitleText,
                            style = MaterialTheme.typography.bodySmall,
                            color = IntraColors.TextSecondary
                        )
                    }
                }
                Spacer(modifier = Modifier.width(8.dp))
                Surface(
                    shape = RoundedCornerShape(50),
                    color = if (isError) IntraColors.ErrorRed else IntraColors.EmeraldSuccess
                ) {
                    Text(
                        text = actionLabel,
                        color = Color.White,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                    )
                }
            }
            if (state is UpdateUiState.Downloading && state.progress >= 0f) {
                Spacer(modifier = Modifier.height(6.dp))
                LinearProgressIndicator(
                    progress = { state.progress.coerceIn(0f, 1f) },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(4.dp)
                        .clip(RoundedCornerShape(4.dp)),
                    color = IntraColors.EmeraldSuccess,
                    trackColor = Color.White.copy(alpha = 0.6f)
                )
            }
        }
    }
}

@Composable
private fun CompactSearchField(
    query: String,
    onQueryChange: (String) -> Unit,
    compact: Boolean,
    modifier: Modifier = Modifier
) {
    var focused by remember { mutableStateOf(false) }
    val height = if (compact) 38.dp else 46.dp

    Surface(
        modifier = modifier.height(height),
        shape = RoundedCornerShape(if (compact) 12.dp else 14.dp),
        color = IntraColors.SurfaceMuted,
        border = BorderStroke(
            width = 1.dp,
            color = if (focused) IntraColors.BrandPrimary else IntraColors.SubtleBorder
        )
    ) {
        Row(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = if (compact) 10.dp else 12.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Icon(
                imageVector = Icons.Rounded.Search,
                contentDescription = null,
                tint = IntraColors.BrandPrimary,
                modifier = Modifier.size(if (compact) 18.dp else 20.dp)
            )
            Spacer(modifier = Modifier.width(8.dp))
            Box(
                modifier = Modifier.weight(1f),
                contentAlignment = Alignment.CenterStart
            ) {
                if (query.isEmpty()) {
                    Text(
                        text = "Поиск по номеру, названию, сервису...",
                        style = MaterialTheme.typography.bodyMedium,
                        color = IntraColors.TextTertiary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                BasicTextField(
                    value = query,
                    onValueChange = onQueryChange,
                    singleLine = true,
                    textStyle = MaterialTheme.typography.bodyMedium.copy(
                        color = IntraColors.TextPrimary
                    ),
                    cursorBrush = SolidColor(IntraColors.BrandPrimary),
                    modifier = Modifier
                        .fillMaxWidth()
                        .onFocusChanged { focused = it.isFocused }
                )
            }
            if (query.isNotEmpty()) {
                Spacer(modifier = Modifier.width(6.dp))
                IconButton(
                    onClick = { onQueryChange("") },
                    modifier = Modifier.size(28.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = "Очистить",
                        tint = IntraColors.TextSecondary,
                        modifier = Modifier.size(16.dp)
                    )
                }
            }
        }
    }
}

@Composable
private fun CompactFilterChipsRow(
    selectedFilter: TicketFilter,
    activeResultCount: Int,
    onSelectFilter: (TicketFilter) -> Unit
) {
    LazyRow(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(7.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        items(TicketFilter.entries, key = { it.name }) { filter ->
            val selected = selectedFilter == filter
            val bgColor by animateColorAsState(
                targetValue = if (selected) IntraColors.BrandPrimary else IntraColors.BackgroundIce,
                animationSpec = spring(stiffness = Spring.StiffnessMedium),
                label = "filter_chip_bg"
            )
            val icon = when (filter) {
                TicketFilter.ALL -> Icons.Rounded.TaskAlt
                TicketFilter.REQUIRES_DOCUMENT -> Icons.Rounded.Description
                TicketFilter.OBSERVER -> Icons.Rounded.Visibility
                TicketFilter.CLOSED -> Icons.Rounded.Inventory2
            }
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = bgColor,
                border = BorderStroke(
                    width = 1.dp,
                    color = if (selected) IntraColors.BrandPrimary else IntraColors.SubtleBorder
                ),
                modifier = Modifier
                    .clip(RoundedCornerShape(10.dp))
                    .clickable { onSelectFilter(filter) }
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp)
                ) {
                    Icon(
                        imageVector = icon,
                        contentDescription = null,
                        tint = if (selected) Color.White else IntraColors.TextSecondary,
                        modifier = Modifier.size(14.dp)
                    )
                    Text(
                        text = filter.label,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (selected) Color.White else IntraColors.TextSecondary,
                        maxLines = 1
                    )
                    if (selected && filter != TicketFilter.ALL) {
                        Surface(
                            shape = CircleShape,
                            color = Color.White.copy(alpha = 0.22f)
                        ) {
                            Text(
                                text = activeResultCount.toString(),
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.Bold,
                                color = Color.White,
                                modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp)
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TicketTabSwitcher(
    selectedTab: TicketTab,
    countWithoutRepaired: Int,
    countHadRepaired: Int,
    compact: Boolean = false,
    onSelectTab: (TicketTab) -> Unit,
    modifier: Modifier = Modifier
) {
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(if (compact) 12.dp else 16.dp),
        color = IntraColors.BackgroundIce,
        border = BorderStroke(1.dp, IntraColors.SubtleBorder)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(if (compact) 3.dp else 4.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            TabSegmentItem(
                title = "В работе",
                count = countWithoutRepaired,
                selected = selectedTab == TicketTab.WITHOUT_REPAIRED,
                activeColor = IntraColors.BrandPrimary,
                compact = compact,
                onClick = { onSelectTab(TicketTab.WITHOUT_REPAIRED) },
                modifier = Modifier.weight(1f)
            )
            TabSegmentItem(
                title = "Выполнено",
                count = countHadRepaired,
                selected = selectedTab == TicketTab.HAD_REPAIRED,
                activeColor = IntraColors.EmeraldSuccess,
                compact = compact,
                onClick = { onSelectTab(TicketTab.HAD_REPAIRED) },
                modifier = Modifier.weight(1f)
            )
        }
    }
}

@Composable
private fun TabSegmentItem(
    title: String,
    count: Int,
    selected: Boolean,
    activeColor: Color,
    compact: Boolean = false,
    onClick: () -> Unit,
    modifier: Modifier = Modifier
) {
    val bgColor by animateColorAsState(
        targetValue = if (selected) activeColor else Color.Transparent,
        animationSpec = spring(stiffness = Spring.StiffnessMedium),
        label = "tab_bg"
    )
    val textColor by animateColorAsState(
        targetValue = if (selected) Color.White else IntraColors.TextSecondary,
        animationSpec = spring(stiffness = Spring.StiffnessMedium),
        label = "tab_fg"
    )
    val badgeBg by animateColorAsState(
        targetValue = if (selected) Color.White.copy(alpha = 0.24f) else IntraColors.SubtleBorder,
        animationSpec = spring(stiffness = Spring.StiffnessMedium),
        label = "badge_bg"
    )

    Surface(
        modifier = modifier
            .clip(RoundedCornerShape(if (compact) 9.dp else 12.dp))
            .clickable(onClick = onClick),
        shape = RoundedCornerShape(if (compact) 9.dp else 12.dp),
        color = bgColor
    ) {
        Row(
            modifier = Modifier.padding(
                horizontal = 8.dp,
                vertical = if (compact) 6.dp else 10.dp
            ),
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                text = title,
                color = textColor,
                style = MaterialTheme.typography.labelLarge,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false)
            )
            Spacer(modifier = Modifier.width(5.dp))
            Surface(
                shape = RoundedCornerShape(50),
                color = badgeBg
            ) {
                Text(
                    text = count.toString(),
                    color = if (selected) Color.White else IntraColors.TextPrimary,
                    style = MaterialTheme.typography.labelSmall,
                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp)
                )
            }
        }
    }
}

@Composable
private fun TicketCard(
    ticket: TicketItem,
    queuedEntry: PendingOutboxEntry? = null,
    onClick: () -> Unit,
    modifier: Modifier = Modifier
) {
    val isCurrentlyRepaired = ticket.statusName.contains("починил", ignoreCase = true)

    Surface(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .clickable(onClick = onClick),
        shape = RoundedCornerShape(18.dp),
        color = IntraColors.SurfaceWhite,
        border = BorderStroke(
            1.dp,
            if (ticket.isOverdue) IntraColors.ErrorRed.copy(alpha = 0.35f) else IntraColors.SubtleBorder
        ),
        shadowElevation = 2.dp
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Row(
                    modifier = Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text(
                        text = "#${ticket.id}",
                        style = MaterialTheme.typography.titleSmall,
                        color = IntraColors.BrandPrimary,
                        fontWeight = FontWeight.Bold
                    )
                    PriorityDotAndLabel(ticket.priorityName)
                }
                Spacer(modifier = Modifier.width(8.dp))
                StatusPill(
                    text = ticket.statusName,
                    isRepaired = isCurrentlyRepaired,
                    isOverdue = ticket.isOverdue && !isCurrentlyRepaired
                )
            }

            Text(
                text = ticket.name,
                style = MaterialTheme.typography.titleMedium,
                color = IntraColors.TextPrimary,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis
            )

            if (ticket.descriptionPreview.isNotBlank()) {
                Text(
                    text = ticket.descriptionPreview,
                    style = MaterialTheme.typography.bodySmall,
                    color = IntraColors.TextSecondary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    if (ticket.serviceName.isNotBlank()) {
                        Text(
                            text = ticket.serviceName,
                            style = MaterialTheme.typography.labelMedium,
                            color = IntraColors.BrandSteelBorder,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    if (ticket.creatorName.isNotBlank()) {
                        Text(
                            text = "Заявитель: ${ticket.creatorName}",
                            style = MaterialTheme.typography.bodySmall,
                            color = IntraColors.TextTertiary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    if (ticket.attachmentCount > 0) {
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = IntraColors.BackgroundIce
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 3.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.AttachFile,
                                    contentDescription = null,
                                    tint = IntraColors.TextSecondary,
                                    modifier = Modifier.size(13.dp)
                                )
                                Text(
                                    text = ticket.attachmentCount.toString(),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = IntraColors.TextSecondary
                                )
                            }
                        }
                    }

                    if (queuedEntry != null) {
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = IntraColors.WarningTint
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 3.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.CloudUpload,
                                    contentDescription = null,
                                    tint = IntraColors.WarningAmber,
                                    modifier = Modifier.size(13.dp)
                                )
                                Spacer(modifier = Modifier.width(3.dp))
                                Text(
                                    text = "В очереди: ${queuedEntry.recordedAtText}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = IntraColors.WarningAmber
                                )
                            }
                        }
                    }

                    if (ticket.hasHadRepairedStatus && !isCurrentlyRepaired) {
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = IntraColors.EmeraldTint
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 3.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.CheckCircle,
                                    contentDescription = null,
                                    tint = IntraColors.EmeraldDeep,
                                    modifier = Modifier.size(13.dp)
                                )
                                Spacer(modifier = Modifier.width(3.dp))
                                Text(
                                    text = "Починил",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = IntraColors.EmeraldDeep
                                )
                            }
                        }
                    }
                }
            }

            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(
                        imageVector = Icons.Rounded.Schedule,
                        contentDescription = null,
                        tint = if (ticket.isOverdue) IntraColors.ErrorRed else IntraColors.TextTertiary,
                        modifier = Modifier.size(14.dp)
                    )
                    Spacer(modifier = Modifier.width(4.dp))
                    Text(
                        text = if (ticket.isOverdue) {
                            "Просрочено (${ticket.deadlineText})"
                        } else {
                            "Срок: ${ticket.deadlineText}"
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = if (ticket.isOverdue) IntraColors.ErrorRed else IntraColors.TextTertiary
                    )
                }
                if (ticket.changedText.isNotBlank()) {
                    Spacer(modifier = Modifier.width(8.dp))
                    Text(
                        text = ticket.changedText,
                        style = MaterialTheme.typography.labelSmall,
                        color = IntraColors.TextTertiary
                    )
                }
            }
        }
    }
}

@Composable
private fun EmptyTicketsState(
    selectedTab: TicketTab,
    hasSearchQuery: Boolean,
    onRefresh: () -> Unit
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(28.dp),
        contentAlignment = Alignment.Center
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Box(
                modifier = Modifier
                    .size(72.dp)
                    .clip(CircleShape)
                    .background(IntraColors.SkyTint),
                contentAlignment = Alignment.Center
            ) {
                Icon(
                    imageVector = Icons.Rounded.TaskAlt,
                    contentDescription = null,
                    tint = IntraColors.BrandPrimary,
                    modifier = Modifier.size(34.dp)
                )
            }
            Text(
                text = when {
                    hasSearchQuery -> "Ничего не найдено"
                    selectedTab == TicketTab.WITHOUT_REPAIRED -> "Нет заявок в работе"
                    else -> "Нет выполненных открытых заявок"
                },
                style = MaterialTheme.typography.titleMedium,
                color = IntraColors.TextPrimary
            )
            Text(
                text = if (hasSearchQuery) {
                    "Попробуйте изменить поисковый запрос."
                } else {
                    "Потяните список вниз или нажмите «Обновить» для проверки новых заявок."
                },
                style = MaterialTheme.typography.bodySmall,
                color = IntraColors.TextSecondary
            )
            Button(
                onClick = onRefresh,
                shape = RoundedCornerShape(12.dp),
                colors = ButtonDefaults.buttonColors(containerColor = IntraColors.BrandPrimary)
            ) {
                Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(modifier = Modifier.width(6.dp))
                Text("Обновить")
            }
        }
    }
}
