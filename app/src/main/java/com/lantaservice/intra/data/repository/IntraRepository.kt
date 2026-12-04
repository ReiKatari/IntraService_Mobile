package com.lantaservice.intra.data.repository

import android.content.Context
import android.net.Uri
import android.util.Log
import androidx.core.content.FileProvider
import com.lantaservice.intra.data.geo.GeoAddressSnapshot
import com.lantaservice.intra.data.geo.GeoLocationEngine
import com.lantaservice.intra.data.geo.ReverseGeocoderService
import com.lantaservice.intra.data.model.CurrentUserDto
import com.lantaservice.intra.data.model.IntraCustomFieldsLogic
import com.lantaservice.intra.data.model.IntraErrorDto
import com.lantaservice.intra.data.model.PendingPhoto
import com.lantaservice.intra.data.model.PhotoDocumentType
import com.lantaservice.intra.data.model.PhotoDocumentTypeLock
import com.lantaservice.intra.data.model.TaskAttachment
import com.lantaservice.intra.data.model.TaskFormDto
import com.lantaservice.intra.data.model.TaskPriorityDto
import com.lantaservice.intra.data.model.TaskSaveValidator
import com.lantaservice.intra.data.model.TaskStatusDto
import com.lantaservice.intra.data.model.TaskStatusSimpleViewDto
import com.lantaservice.intra.data.model.TaskSummaryDto
import com.lantaservice.intra.data.model.TaskTypeFieldDef
import com.lantaservice.intra.data.model.TicketBucketsSnapshot
import com.lantaservice.intra.data.model.TicketCustomFieldsMeta
import com.lantaservice.intra.data.model.TicketDetail
import com.lantaservice.intra.data.model.TicketFilter
import com.lantaservice.intra.data.model.TicketItem
import com.lantaservice.intra.data.model.TicketLifetimeEvent
import com.lantaservice.intra.data.model.TicketSaveResult
import com.lantaservice.intra.data.model.UserSession
import com.lantaservice.intra.data.model.extractFileTokensFromRaw
import com.lantaservice.intra.data.network.IntraApiService
import com.lantaservice.intra.data.network.IntraConnectionManager
import com.lantaservice.intra.data.network.SessionCredentialsProvider
import com.lantaservice.intra.data.network.VpnBlockedConnectionException
import com.lantaservice.intra.data.storage.OutboxSyncNotice
import com.lantaservice.intra.data.storage.PendingOutboxEntry
import com.lantaservice.intra.data.storage.PendingOutboxLogic
import com.lantaservice.intra.data.storage.PendingOutboxStorage
import com.lantaservice.intra.data.storage.SavedCredentials
import com.lantaservice.intra.data.storage.SecureSessionStorage
import com.lantaservice.intra.data.worker.TicketNotificationHelper
import com.lantaservice.intra.util.AvrCounterParser
import com.lantaservice.intra.util.DateAndTextFormatter
import com.lantaservice.intra.util.EquipmentScanResult
import com.lantaservice.intra.util.ImageCompressor
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import retrofit2.Response
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.cert.CertPathValidatorException
import java.security.cert.CertificateExpiredException
import java.security.cert.CertificateNotYetValidException
import java.time.LocalDateTime
import java.util.concurrent.ConcurrentHashMap
import javax.net.ssl.SSLException
import javax.net.ssl.SSLPeerUnverifiedException

class IntraHttpException(
    val httpCode: Int,
    message: String
) : IllegalStateException(message)

class IntraNetworkException(
    message: String,
    val isVpnBlocked: Boolean = false,
    cause: Throwable? = null
) : IllegalStateException(message, cause)

sealed interface AuthState {
    data object Checking : AuthState
    data object Unauthenticated : AuthState
    data class Authenticated(val session: UserSession) : AuthState
}

data class TicketListSnapshot(
    val tickets: List<TicketItem>,
    val isResolvingHistory: Boolean
)

/**
 * Central repository enforcing authenticated-user-only API calls against the locked
 * IntraService server, email + login authentication, and ticket status classification.
 */
class IntraRepository(
    private val context: Context,
    private val api: IntraApiService,
    private val json: Json,
    private val credentialsProvider: SessionCredentialsProvider,
    private val connectionManager: IntraConnectionManager,
    private val sessionStorage: SecureSessionStorage,
    private val outboxStorage: PendingOutboxStorage,
    private val geoLocationEngine: GeoLocationEngine? = null,
    private val reverseGeocoderService: ReverseGeocoderService? = null
) {

    // Always require explicit login screen when app process starts cleanly
    private val _authState = MutableStateFlow<AuthState>(AuthState.Unauthenticated)
    val authState: StateFlow<AuthState> = _authState.asStateFlow()

    val unauthorizedEvents: Flow<Unit> = credentialsProvider.unauthorizedEvents

    private val _outboxEntries = MutableStateFlow<List<PendingOutboxEntry>>(emptyList())
    val outboxEntries: StateFlow<List<PendingOutboxEntry>> = _outboxEntries.asStateFlow()

    private val _isSyncingOutbox = MutableStateFlow(false)
    val isSyncingOutbox: StateFlow<Boolean> = _isSyncingOutbox.asStateFlow()

    private val _outboxSyncedEvents = MutableSharedFlow<OutboxSyncNotice>(extraBufferCapacity = 16)
    val outboxSyncedEvents: SharedFlow<OutboxSyncNotice> = _outboxSyncedEvents.asSharedFlow()

    private val _forcedLogoutNotice = MutableStateFlow<String?>(null)
    val forcedLogoutNotice: StateFlow<String?> = _forcedLogoutNotice.asStateFlow()

    private class LivePrefetch(
        val userId: Int,
        val latestSnapshot: MutableStateFlow<TicketListSnapshot?>,
        val completion: Deferred<Result<TicketListSnapshot>>
    )

    private class LiveBucketsPrefetch(
        val userId: Int,
        val latestSnapshot: MutableStateFlow<TicketBucketsSnapshot?>,
        val completion: Deferred<Result<TicketBucketsSnapshot>>
    )

    private val repoScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val perfPrefs by lazy {
        context.getSharedPreferences("intra_perf_hints", Context.MODE_PRIVATE)
    }
    private val outboxSyncMutex = Mutex()
    private val statusesById = ConcurrentHashMap<Int, TaskStatusDto>()
    private val prioritiesById = ConcurrentHashMap<Int, TaskPriorityDto>()
    private val servicesById = ConcurrentHashMap<Int, String>()
    @Volatile
    private var statusesLastLoadedAtMs: Long = 0L
    @Volatile
    private var hasFullStatusCatalog: Boolean = false
    @Volatile
    private var prewarmedUserId: Int = -1
    @Volatile
    private var activePrefetchJob: LivePrefetch? = null
    @Volatile
    private var activeBucketsPrefetchJob: LiveBucketsPrefetch? = null
    private val cachedBucketsByUser = ConcurrentHashMap<Int, TicketBucketsSnapshot>()
    private val repairedHistoryCache = ConcurrentHashMap<String, Boolean>()
    private val locallyRepairedTaskIds = ConcurrentHashMap.newKeySet<Int>()
    private val appCompletedRepairedTickets = ConcurrentHashMap<Int, TicketItem>()
    private val ticketItemCache = ConcurrentHashMap<Int, TicketItem>()
    private val detailCache = ConcurrentHashMap<Int, TicketDetail>()
    private val taskTypeFieldsCache = ConcurrentHashMap<String, List<TaskTypeFieldDef>>()

    fun prewarmDiskCachesAsync() {
        repoScope.launch {
            runCatching {
                if (statusesById.isEmpty()) {
                    loadDiskStatusCatalog().forEach { statusesById[it.id] = it }
                }
                seedPersistedRepairedHintIntoCatalog()
                val lastUserId = perfPrefs.getInt("last_user_id", -1)
                if (lastUserId > 0) {
                    warmCachesFromDisk(lastUserId)
                }
            }
        }
    }

    fun serverDisplayHost(): String = SessionCredentialsProvider.FIXED_BASE_URL
        .removePrefix("https://")
        .removePrefix("http://")

    fun currentUserDisplayName(): String =
        (authState.value as? AuthState.Authenticated)?.session?.displayName
            ?: credentialsProvider.currentSession()?.displayName.orEmpty()

    fun loadPrefilledCredentials(): SavedCredentials? = sessionStorage.load()

    fun saveRememberedCredentials(
        login: String,
        password: String,
        rememberMe: Boolean
    ) {
        sessionStorage.save(
            SavedCredentials(
                baseUrl = SessionCredentialsProvider.FIXED_BASE_URL,
                login = login,
                password = password,
                rememberMe = rememberMe
            )
        )
    }

    private fun resetInMemoryCaches() {
        activePrefetchJob?.completion?.cancel()
        activePrefetchJob = null
        activeBucketsPrefetchJob?.completion?.cancel()
        activeBucketsPrefetchJob = null
        cachedBucketsByUser.clear()
        statusesById.clear()
        prioritiesById.clear()
        servicesById.clear()
        taskTypeFieldsCache.clear()
        statusesLastLoadedAtMs = 0L
        hasFullStatusCatalog = false
        prewarmedUserId = -1
        repairedHistoryCache.clear()
        locallyRepairedTaskIds.clear()
        appCompletedRepairedTickets.clear()
        ticketItemCache.clear()
        detailCache.clear()
        _outboxEntries.value = emptyList()
    }

    fun clearInMemorySession() {
        credentialsProvider.clearSession()
        resetInMemoryCaches()
        _authState.value = AuthState.Unauthenticated
    }

    /**
     * Clears active in-memory session immediately before Activity finishes and closes app,
     * while preserving encrypted login fields and durable offline outbox files on disk.
     */
    fun logoutImmediate() {
        credentialsProvider.clearSession()
        resetInMemoryCaches()
        repoScope.launch {
            ImageCompressor.cleanupCacheDirs(context)
        }
    }

    fun clearForcedLogoutNotice() {
        _forcedLogoutNotice.value = null
    }

    fun forceLogoutToLogin(reason: String) {
        credentialsProvider.clearSession()
        resetInMemoryCaches()
        _forcedLogoutNotice.value = reason
        _authState.value = AuthState.Unauthenticated
    }

    fun handleUnauthorized() {
        credentialsProvider.clearSession()
        resetInMemoryCaches()
        _authState.value = AuthState.Unauthenticated
    }

    fun getCachedTicketsForUser(userId: Int): List<TicketItem> {
        if (prewarmedUserId == userId &&
            (ticketItemCache.isNotEmpty() || appCompletedRepairedTickets.isNotEmpty())
        ) {
            val activeCached = ticketItemCache.values
                .filter { isAllowedListStatusName(it.statusName) }
                .sortedByDescending { it.id }
            return mergeActiveWithAppCompletedRepaired(activeCached, appCompletedRepairedTickets.values)
        }
        warmCachesFromDisk(userId)
        if (ticketItemCache.isNotEmpty() || appCompletedRepairedTickets.isNotEmpty()) {
            val activeCached = ticketItemCache.values
                .filter { isAllowedListStatusName(it.statusName) }
                .sortedByDescending { it.id }
            return mergeActiveWithAppCompletedRepaired(activeCached, appCompletedRepairedTickets.values)
        }
        return emptyList()
    }

    fun getCachedTicketsForCurrentUser(): List<TicketItem> {
        val session = credentialsProvider.currentSession() ?: return emptyList()
        return getCachedTicketsForUser(session.userId)
    }

    fun getCachedBucketsForCurrentUser(): TicketBucketsSnapshot? {
        val session = credentialsProvider.currentSession() ?: return null
        warmCachesFromDisk(session.userId)
        return cachedBucketsByUser[session.userId]
    }

    fun notifyForCurrentUserTicketsAsync() {
        val session = credentialsProvider.currentSession() ?: return
        val items = getCachedTicketsForUser(session.userId)
        if (items.isNotEmpty()) {
            repoScope.launch {
                runCatching {
                    TicketNotificationHelper.processTicketsAndNotify(context, session.userId, items)
                }
            }
        }
    }

    fun getCachedDetailPreview(taskId: Int): TicketDetail? {
        detailCache[taskId]?.let { return it }
        val item = ticketItemCache[taskId] ?: return null
        val statuses = statusesById.values.toList()
        val repairedStatus = findCatalogRepairedStatus(statuses) ?: loadPersistedRepairedHint()
        val repairedIds = findRepairedStatusIds(statuses) + listOfNotNull(repairedStatus?.id)
        val isCurrRepaired = isRepairedStatus(item.statusId, item.statusName, repairedIds)
        val isEligible = isDirectRepairedEligibleStatus(item.statusName)
        return TicketDetail(
            id = item.id,
            name = item.name,
            description = item.descriptionPreview.ifBlank { "Загрузка подробного описания..." },
            statusId = item.statusId,
            statusName = item.statusName,
            priorityName = item.priorityName,
            serviceName = item.serviceName,
            creatorName = item.creatorName.ifBlank { "Не указан" },
            creatorPhone = item.creatorPhone,
            executors = item.executors.ifBlank {
                credentialsProvider.currentSession()?.displayName.orEmpty().ifBlank { "Текущий исполнитель" }
            },
            createdText = item.createdText,
            changedText = item.changedText,
            deadlineText = item.deadlineText,
            isOverdue = item.isOverdue,
            isCurrentlyRepaired = isCurrRepaired,
            hasHadRepairedStatus = item.hasHadRepairedStatus,
            canSetRepaired = !isCurrRepaired && (repairedStatus != null || isEligible),
            repairedStatusId = repairedStatus?.id,
            repairedStatusName = repairedStatus?.name ?: REPAIRED_STATUS_NAME,
            isCommentRequiredForRepaired = repairedStatus?.isCommentRequired ?: false,
            repairedUnavailableReason = null,
            canAttachFiles = true,
            canComment = true,
            attachments = emptyList(),
            history = emptyList(),
            addressText = DateAndTextFormatter.extractTicketAddress(
                title = item.name,
                description = item.descriptionPreview,
                explicitAddress = null
            ),
            categories = item.categories,
            typeName = item.typeName,
            isCartridgeCategory = TaskSaveValidator.isCartridgeCategory(
                categories = item.categories,
                serviceName = item.serviceName,
                typeName = item.typeName
            )
        )
    }

    fun getOutboxEntry(taskId: Int): PendingOutboxEntry? {
        val userId = credentialsProvider.currentSession()?.userId ?: return null
        return _outboxEntries.value.firstOrNull { it.taskId == taskId && it.userId == userId }
    }

    fun isTemporaryPhotoFile(file: File): Boolean = ImageCompressor.isInCacheUploads(context, file)

    fun cleanupTemporaryPhotos(photos: List<PendingPhoto>) =
        ImageCompressor.cleanupTemporaryUploadFiles(context, photos)

    fun cancelOutboxEntry(taskId: Int) {
        val userId = credentialsProvider.currentSession()?.userId ?: return
        val updated = PendingOutboxLogic.remove(outboxStorage.loadAll(), taskId, userId)
        outboxStorage.saveAll(updated)
        outboxStorage.deleteTaskPhotos(taskId)
        refreshOutboxFlowForUser(userId)
    }

    fun triggerOutboxSyncAsync() {
        val session = credentialsProvider.currentSession() ?: return
        if (_outboxEntries.value.isEmpty()) {
            refreshOutboxFlowForUser(session.userId)
            if (_outboxEntries.value.isEmpty()) return
        }
        repoScope.launch {
            syncPendingOutboxNow()
        }
    }

    private fun refreshOutboxFlowForUser(userId: Int) {
        _outboxEntries.value = PendingOutboxLogic.filterForUser(outboxStorage.loadAll(), userId)
    }

    suspend fun login(
        login: String,
        password: String,
        rememberMe: Boolean
    ): Result<UserSession> = withContext(Dispatchers.IO) {
        try {
            _forcedLogoutNotice.value = null
            val cleanInput = login.trim()
            if (cleanInput.isEmpty() || password.isEmpty()) {
                return@withContext Result.failure(IllegalArgumentException("Введите логин или E-mail и пароль"))
            }

            val fixedUrl = SessionCredentialsProvider.FIXED_BASE_URL
            val authHintKey = "auth_hint_${cleanInput.lowercase()}"
            val hintedLogin = perfPrefs.getString(authHintKey, null)?.takeIf { it.isNotBlank() }

            // Fast path: if we already resolved the server login for this input/email before, try it in 1 round-trip
            if (!hintedLogin.isNullOrBlank() && !hintedLogin.equals(cleanInput, ignoreCase = true)) {
                val hintedHeader = SessionCredentialsProvider.buildBasicAuthHeader(hintedLogin, password)
                val hintedResp = api.getCurrentUserInfo(
                    getCurrentUserInfo = true,
                    explicitAuthHeader = hintedHeader
                )
                if (hintedResp.isSuccessful) {
                    val user = hintedResp.body()
                    if (user != null) {
                        return@withContext completeLoginSession(
                            user = user,
                            authLogin = user.login?.takeIf { it.isNotBlank() } ?: hintedLogin,
                            storedLoginInput = cleanInput,
                            password = password,
                            cookieHeader = null,
                            fixedUrl = fixedUrl,
                            rememberMe = rememberMe
                        )
                    }
                }
            }

            // Stage 1: Direct Basic Auth with user input
            val directHeader = SessionCredentialsProvider.buildBasicAuthHeader(cleanInput, password)
            val directResp = api.getCurrentUserInfo(
                getCurrentUserInfo = true,
                explicitAuthHeader = directHeader
            )
            if (directResp.isSuccessful) {
                val user = directResp.body()
                    ?: return@withContext Result.failure(
                        IllegalStateException("Сервер вернул пустой профиль пользователя")
                    )
                return@withContext completeLoginSession(
                    user = user,
                    authLogin = user.login?.takeIf { it.isNotBlank() } ?: cleanInput,
                    storedLoginInput = cleanInput,
                    password = password,
                    cookieHeader = null,
                    fixedUrl = fixedUrl,
                    rememberMe = rememberMe
                )
            }

            if (directResp.code() !in setOf(401, 403)) {
                return@withContext Result.failure(IllegalStateException(parseErrorMessage(directResp)))
            }

            // Stage 2: If email entered (e.g. engineer@lantaservice.com), try Basic Auth with local-part
            val localPart = extractEmailLocalPart(cleanInput)
            if (!localPart.isNullOrBlank()) {
                val localHeader = SessionCredentialsProvider.buildBasicAuthHeader(localPart, password)
                val localResp = api.getCurrentUserInfo(
                    getCurrentUserInfo = true,
                    explicitAuthHeader = localHeader
                )
                if (localResp.isSuccessful) {
                    val user = localResp.body()
                    val emailMatches = user != null && (
                        user.email.isNullOrBlank() ||
                            user.email.trim().equals(cleanInput, ignoreCase = true)
                        )
                    if (user != null && emailMatches) {
                        return@withContext completeLoginSession(
                            user = user,
                            authLogin = user.login?.takeIf { it.isNotBlank() } ?: localPart,
                            storedLoginInput = cleanInput,
                            password = password,
                            cookieHeader = null,
                            fixedUrl = fixedUrl,
                            rememberMe = rememberMe
                        )
                    }
                }
            }

            // Stage 3: Web-form login resolving any email / domain login on server -> fetch user profile
            val cookieHeader = connectionManager.authenticateViaWebForm(cleanInput, password)
            if (!cookieHeader.isNullOrBlank()) {
                connectionManager.fetchCurrentUserWithCookie(cookieHeader).use { userResp ->
                    if (userResp.isSuccessful) {
                        val bodyText = userResp.body?.string().orEmpty()
                        val user = runCatching {
                            json.decodeFromString(CurrentUserDto.serializer(), bodyText)
                        }.getOrNull()
                        if (user != null) {
                            val resolvedLogin = user.login?.trim().orEmpty()
                            if (resolvedLogin.isNotEmpty()) {
                                val verifyBasic = api.getCurrentUserInfo(
                                    getCurrentUserInfo = true,
                                    explicitAuthHeader = SessionCredentialsProvider.buildBasicAuthHeader(
                                        resolvedLogin,
                                        password
                                    )
                                )
                                if (verifyBasic.isSuccessful) {
                                    return@withContext completeLoginSession(
                                        user = user,
                                        authLogin = resolvedLogin,
                                        storedLoginInput = cleanInput,
                                        password = password,
                                        cookieHeader = null,
                                        fixedUrl = fixedUrl,
                                        rememberMe = rememberMe
                                    )
                                }
                            }
                            return@withContext completeLoginSession(
                                user = user,
                                authLogin = resolvedLogin.ifBlank { cleanInput },
                                storedLoginInput = cleanInput,
                                password = password,
                                cookieHeader = cookieHeader,
                                fixedUrl = fixedUrl,
                                rememberMe = rememberMe
                            )
                        }
                    }
                }
            }

            Result.failure(IllegalStateException("Неверный логин, E-mail или пароль"))
        } catch (t: Throwable) {
            Result.failure(toIntraException(t))
        }
    }

    private fun completeLoginSession(
        user: CurrentUserDto,
        authLogin: String,
        storedLoginInput: String,
        password: String,
        cookieHeader: String?,
        fixedUrl: String,
        rememberMe: Boolean
    ): Result<UserSession> {
        if (user.isArchive == true) {
            return Result.failure(IllegalStateException("Учетная запись находится в архиве"))
        }

        val session = UserSession(
            baseUrl = fixedUrl,
            login = authLogin,
            password = password,
            authCookieHeader = cookieHeader,
            userId = user.id,
            displayName = user.name?.takeIf { it.isNotBlank() } ?: authLogin,
            email = user.email,
            phone = user.mobilePhone?.takeIf { it.isNotBlank() } ?: user.phone,
            position = user.position,
            roleType = user.roleType
        )

        credentialsProvider.setSession(session)
        warmCachesFromDisk(session.userId)
        refreshOutboxFlowForUser(session.userId)
        // Start two-wave 6-bucket prefetch immediately BEFORE switching Compose navigation gate
        startPrefetchBuckets(session.userId)
        _authState.value = AuthState.Authenticated(session)

        repoScope.launch {
            runCatching {
                sessionStorage.save(
                    SavedCredentials(
                        baseUrl = fixedUrl,
                        login = storedLoginInput,
                        password = password,
                        rememberMe = rememberMe
                    )
                )
            }
            runCatching {
                perfPrefs.edit()
                    .putInt("last_user_id", session.userId)
                    .putString("auth_hint_${storedLoginInput.lowercase()}", authLogin)
                    .apply()
            }
            if (_outboxEntries.value.isNotEmpty()) {
                syncPendingOutboxNow()
            }
        }
        return Result.success(session)
    }

    private fun warmCachesFromDisk(userId: Int) {
        if (statusesById.isEmpty()) {
            loadDiskStatusCatalog().forEach { statusesById[it.id] = it }
        }
        seedPersistedRepairedHintIntoCatalog()
        if (prewarmedUserId != userId) {
            repairedHistoryCache.clear()
            appCompletedRepairedTickets.clear()
            ticketItemCache.clear()
            prewarmedUserId = userId
        }
        if (repairedHistoryCache.isEmpty()) {
            loadRepairedHistoryDiskCache(userId).forEach { (k, v) -> repairedHistoryCache[k] = v }
        }
        if (appCompletedRepairedTickets.isEmpty()) {
            loadAppCompletedRepairedDiskCache(userId).forEach { item ->
                if (IntraCustomFieldsLogic.isWithinLast30Days(item.changedRaw, item.changedText)) {
                    appCompletedRepairedTickets[item.id] = item
                    locallyRepairedTaskIds.add(item.id)
                }
            }
        }
        if (ticketItemCache.isEmpty()) {
            loadTicketListCacheFromDisk(userId)
                .filter { isAllowedListStatusName(it.statusName) }
                .forEach { ticketItemCache[it.id] = it }
            appCompletedRepairedTickets.values.forEach { completed ->
                ticketItemCache.putIfAbsent(completed.id, completed)
            }
        }
        if (!cachedBucketsByUser.containsKey(userId)) {
            loadBucketCacheFromDisk(userId)?.let { snap ->
                cachedBucketsByUser[userId] = snap
                (snap.inWork + snap.completed + snap.requiresDocument + snap.observer + snap.closed + snap.rejected)
                    .forEach { ticketItemCache.putIfAbsent(it.id, it) }
            }
        }
    }

    /**
     * Authenticates without mutating _authState; shared by background sync worker and alert polling.
     */
    suspend fun refreshTicketsForBackgroundAlerts(): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            val currentSession = credentialsProvider.currentSession()
            if (currentSession != null) {
                val res = executeOpenTicketsFetch { }
                return@withContext res.map { }
            }

            val saved = sessionStorage.load() ?: return@withContext Result.success(Unit)
            if (!saved.rememberMe || saved.login.isBlank() || saved.password.isEmpty()) {
                return@withContext Result.success(Unit)
            }
            val resolved = authenticateTemporarySession(saved.login.trim(), saved.password)
                ?: return@withContext Result.success(Unit)
            if (resolved.isArchive == true) return@withContext Result.success(Unit)

            val tempSession = UserSession(
                baseUrl = SessionCredentialsProvider.FIXED_BASE_URL,
                login = resolved.resolvedLogin,
                password = saved.password,
                authCookieHeader = resolved.cookieHeader,
                userId = resolved.user.id,
                displayName = resolved.user.name?.takeIf { it.isNotBlank() } ?: resolved.resolvedLogin,
                email = resolved.user.email,
                phone = resolved.user.mobilePhone?.takeIf { it.isNotBlank() } ?: resolved.user.phone,
                position = resolved.user.position,
                roleType = resolved.user.roleType
            )

            credentialsProvider.setSession(tempSession)
            try {
                val res = executeOpenTicketsFetch { }
                res.map { }
            } finally {
                if (_authState.value !is AuthState.Authenticated) {
                    credentialsProvider.clearSession()
                }
            }
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    private data class BackgroundAuthResult(
        val user: CurrentUserDto,
        val resolvedLogin: String,
        val cookieHeader: String?,
        val isArchive: Boolean?
    )

    private suspend fun authenticateTemporarySession(
        cleanInput: String,
        password: String
    ): BackgroundAuthResult? {
        val hintedLogin = perfPrefs.getString("auth_hint_${cleanInput.lowercase()}", null)?.takeIf { it.isNotBlank() }
        if (!hintedLogin.isNullOrBlank() && !hintedLogin.equals(cleanInput, ignoreCase = true)) {
            val resp = api.getCurrentUserInfo(
                getCurrentUserInfo = true,
                explicitAuthHeader = SessionCredentialsProvider.buildBasicAuthHeader(hintedLogin, password)
            )
            if (resp.isSuccessful && resp.body() != null) {
                val u = resp.body()!!
                return BackgroundAuthResult(u, u.login?.takeIf { it.isNotBlank() } ?: hintedLogin, null, u.isArchive)
            }
        }

        val directResp = api.getCurrentUserInfo(
            getCurrentUserInfo = true,
            explicitAuthHeader = SessionCredentialsProvider.buildBasicAuthHeader(cleanInput, password)
        )
        if (directResp.isSuccessful && directResp.body() != null) {
            val u = directResp.body()!!
            return BackgroundAuthResult(u, u.login?.takeIf { it.isNotBlank() } ?: cleanInput, null, u.isArchive)
        }

        val localPart = extractEmailLocalPart(cleanInput)
        if (!localPart.isNullOrBlank()) {
            val localResp = api.getCurrentUserInfo(
                getCurrentUserInfo = true,
                explicitAuthHeader = SessionCredentialsProvider.buildBasicAuthHeader(localPart, password)
            )
            val u = localResp.body()
            if (localResp.isSuccessful && u != null &&
                (u.email.isNullOrBlank() || u.email.trim().equals(cleanInput, ignoreCase = true))
            ) {
                return BackgroundAuthResult(u, u.login?.takeIf { it.isNotBlank() } ?: localPart, null, u.isArchive)
            }
        }

        val cookieHeader = connectionManager.authenticateViaWebForm(cleanInput, password)
        if (!cookieHeader.isNullOrBlank()) {
            connectionManager.fetchCurrentUserWithCookie(cookieHeader).use { userResp ->
                if (userResp.isSuccessful) {
                    val user = runCatching {
                        json.decodeFromString(CurrentUserDto.serializer(), userResp.body?.string().orEmpty())
                    }.getOrNull()
                    if (user != null) {
                        val resolvedLogin = user.login?.trim().orEmpty().ifBlank { cleanInput }
                        return BackgroundAuthResult(user, resolvedLogin, cookieHeader, user.isArchive)
                    }
                }
            }
        }
        return null
    }

    private fun startPrefetchBuckets(userId: Int) {
        val current = activeBucketsPrefetchJob
        if (current != null && current.userId == userId && current.completion.isActive) return
        val latestSnap = MutableStateFlow<TicketBucketsSnapshot?>(null)
        val deferred = repoScope.async {
            executeAllTicketBucketsProgressive { snap ->
                latestSnap.value = snap
            }
        }
        activeBucketsPrefetchJob = LiveBucketsPrefetch(userId, latestSnap, deferred)
    }

    private fun startPrefetchOpenTickets(userId: Int) {
        val current = activePrefetchJob
        if (current != null && current.userId == userId && current.completion.isActive) return
        val latestSnap = MutableStateFlow<TicketListSnapshot?>(null)
        val deferred = repoScope.async {
            executeOpenTicketsFetch { snap ->
                latestSnap.value = snap
            }
        }
        activePrefetchJob = LivePrefetch(userId, latestSnap, deferred)
    }

    suspend fun loadOpenTicketsProgressive(
        onProgress: suspend (TicketListSnapshot) -> Unit
    ): Result<TicketListSnapshot> = withContext(Dispatchers.IO) {
        val session = try {
            requireAuthenticatedSession()
        } catch (t: Throwable) {
            return@withContext Result.failure(toIntraException(t))
        }
        val inFlight = activePrefetchJob
        if (inFlight != null && inFlight.userId == session.userId) {
            activePrefetchJob = null
            val prefetched = coroutineScope {
                val forwarder = launch {
                    inFlight.latestSnapshot.filterNotNull().collect { snap ->
                        onProgress(snap)
                    }
                }
                val res = inFlight.completion.await()
                forwarder.cancel()
                res
            }
            if (prefetched.isSuccess) {
                prefetched.getOrNull()?.let { onProgress(it) }
                return@withContext prefetched
            }
        }
        executeOpenTicketsFetch(onProgress)
    }

    private suspend fun executeOpenTicketsFetch(
        onProgress: suspend (TicketListSnapshot) -> Unit
    ): Result<TicketListSnapshot> = withContext(Dispatchers.IO) {
        try {
            val session = requireAuthenticatedSession()
            warmCachesFromDisk(session.userId)

            val haveUsableStatusFilter = statusesById.isNotEmpty() && findAllowedListStatusIds(statusesById.values).isNotEmpty()
            val cachedStatuses = statusesById.values.toList()
            if (!hasFullStatusCatalog || (System.currentTimeMillis() - statusesLastLoadedAtMs) >= STATUS_CACHE_TTL_MS) {
                repoScope.launch { runCatching { refreshStatusCatalog(forceRefresh = true) } }
            }

            val allowedStatusIdsCsv = if (haveUsableStatusFilter) {
                findAllowedListStatusIds(cachedStatuses)
                    .takeIf { it.isNotEmpty() }
                    ?.joinToString(",")
            } else {
                null
            }

            val statuses: List<TaskStatusDto>
            val page1Resp: Response<com.lantaservice.intra.data.model.TaskListResponseDto>
            if (haveUsableStatusFilter && !allowedStatusIdsCsv.isNullOrBlank()) {
                statuses = cachedStatuses
                page1Resp = api.getTasks(
                    executorIds = session.userId.toString(),
                    statusIds = allowedStatusIdsCsv,
                    pageSize = 200,
                    page = 1
                )
            } else {
                val pair = coroutineScope {
                    val catDeferred = async { runCatching { refreshStatusCatalog(forceRefresh = true) }.getOrDefault(emptyList()) }
                    val tasksDeferred = async {
                        api.getTasks(
                            executorIds = session.userId.toString(),
                            statusIds = null,
                            pageSize = 200,
                            page = 1
                        )
                    }
                    catDeferred.await() to tasksDeferred.await()
                }
                statuses = pair.first
                page1Resp = pair.second
            }

            val repairedIds = findRepairedStatusIds(statuses)
            val effectiveStatusFilterCsv = allowedStatusIdsCsv
                ?: findAllowedListStatusIds(statuses).takeIf { it.isNotEmpty() }?.joinToString(",")

            val collectedTasks = mutableListOf<TaskSummaryDto>()
            val mergedStatuses = LinkedHashMap<Int, TaskStatusDto>(statusesById).apply {
                statuses.forEach { put(it.id, it) }
            }
            val mergedPriorities = LinkedHashMap<Int, TaskPriorityDto>(prioritiesById)
            val mergedServices = LinkedHashMap<Int, String>(servicesById)

            if (!page1Resp.isSuccessful) {
                throw IllegalStateException(parseErrorMessage(page1Resp))
            }
            val page1Body = page1Resp.body()
            if (page1Body != null) {
                collectedTasks += page1Body.tasks
                page1Body.statuses.forEach { mergedStatuses[it.id] = it }
                page1Body.priorities.forEach { mergedPriorities[it.id] = it }
                page1Body.services.forEach { mergedServices[it.id] = it.name }

                val totalPages = (page1Body.paginator?.pageCount ?: 1).coerceIn(1, 10)
                if (totalPages > 1 && page1Body.tasks.isNotEmpty()) {
                    val page1Preview = buildTicketItems(
                        collectedTasks = collectedTasks,
                        mergedStatuses = mergedStatuses,
                        mergedPriorities = mergedPriorities,
                        mergedServices = mergedServices,
                        allRepairedIds = findRepairedStatusIds(mergedStatuses.values) + repairedIds
                    )
                    if (page1Preview.isNotEmpty()) {
                        onProgress(TicketListSnapshot(page1Preview, isResolvingHistory = true))
                    }

                    val extraResponses = coroutineScope {
                        (2..totalPages).map { p ->
                            async {
                                api.getTasks(
                                    executorIds = session.userId.toString(),
                                    statusIds = effectiveStatusFilterCsv,
                                    pageSize = 200,
                                    page = p
                                )
                            }
                        }.awaitAll()
                    }
                    extraResponses.forEach { resp ->
                        if (resp.isSuccessful) {
                            val b = resp.body()
                            if (b != null) {
                                collectedTasks += b.tasks
                                b.statuses.forEach { mergedStatuses[it.id] = it }
                                b.priorities.forEach { mergedPriorities[it.id] = it }
                                b.services.forEach { mergedServices[it.id] = it.name }
                            }
                        }
                    }
                }
            }

            statusesById.putAll(mergeStatusCatalog(statusesById, mergedStatuses.values))
            persistRepairedHintIfPresent(statusesById.values)
            prioritiesById.putAll(mergedPriorities)
            servicesById.putAll(mergedServices)
            val allRepairedIds = findRepairedStatusIds(statusesById.values) + repairedIds
            val since30Iso = IntraCustomFieldsLogic.thirtyDaysAgoIsoDate()
            val serverCompletedIds = (allRepairedIds + findClosedStatusIds(statusesById.values))
                .takeIf { it.isNotEmpty() }
                ?.joinToString(",")
            val serverCompletedTasks = if (!serverCompletedIds.isNullOrBlank()) {
                coroutineScope {
                    val liveD = async {
                        runCatching {
                            fetchPagedFilteredTasks(
                                executorIds = session.userId.toString(),
                                observerIds = null,
                                statusIds = serverCompletedIds,
                                archive = false,
                                changedMoreThan = since30Iso,
                                maxPages = 3,
                                mergedStatuses = mergedStatuses,
                                mergedPriorities = mergedPriorities,
                                mergedServices = mergedServices
                            )
                        }.getOrDefault(emptyList())
                    }
                    val archD = async {
                        runCatching {
                            fetchPagedFilteredTasks(
                                executorIds = session.userId.toString(),
                                observerIds = null,
                                statusIds = serverCompletedIds,
                                archive = true,
                                changedMoreThan = since30Iso,
                                maxPages = 3,
                                mergedStatuses = mergedStatuses,
                                mergedPriorities = mergedPriorities,
                                mergedServices = mergedServices
                            )
                        }.getOrDefault(emptyList())
                    }
                    liveD.await() + archD.await()
                }
            } else {
                emptyList()
            }

            val serverCompletedItems = buildTicketItems(
                collectedTasks = serverCompletedTasks,
                mergedStatuses = mergedStatuses,
                mergedPriorities = mergedPriorities,
                mergedServices = mergedServices,
                allRepairedIds = allRepairedIds,
                applyAllowedStatusFilter = false,
                includeClosed = true,
                mergeAppCompleted = false
            ).filter { item ->
                IntraCustomFieldsLogic.isWithinLast30Days(item.changedRaw, item.changedText)
            }.map { item ->
                item.copy(hasHadRepairedStatus = true, isLifetimeChecked = true)
            }

            val activeItems = buildTicketItems(
                collectedTasks = collectedTasks,
                mergedStatuses = mergedStatuses,
                mergedPriorities = mergedPriorities,
                mergedServices = mergedServices,
                allRepairedIds = allRepairedIds,
                mergeAppCompleted = false
            )
            val initialItems = mergeActiveWithAppCompletedRepaired(
                activeItems = activeItems,
                appCompletedItems = serverCompletedItems + appCompletedRepairedTickets.values
                    .filter { IntraCustomFieldsLogic.isWithinLast30Days(it.changedRaw, it.changedText) }
            )
            saveTicketListCache(session.userId, initialItems)

            val needHistoryCheck = initialItems.filter { !it.isLifetimeChecked }
            if (needHistoryCheck.isEmpty()) {
                val finalSnap = TicketListSnapshot(initialItems, isResolvingHistory = false)
                onProgress(finalSnap)
                repoScope.launch {
                    runCatching {
                        TicketNotificationHelper.processTicketsAndNotify(context, session.userId, initialItems)
                    }
                }
                return@withContext Result.success(finalSnap)
            }

            onProgress(TicketListSnapshot(initialItems, isResolvingHistory = true))

            val semaphore = Semaphore(12)
            val resolvedMap = ConcurrentHashMap<Int, Boolean>()

            coroutineScope {
                needHistoryCheck.map { item ->
                    async {
                        semaphore.withPermit {
                            val hadRepaired = checkTaskHadRepairedInLifetime(item.id, allRepairedIds)
                            if (hadRepaired != null) {
                                repairedHistoryCache[lifetimeCacheKey(item.id, item.changedRaw)] = hadRepaired
                                resolvedMap[item.id] = hadRepaired
                            }
                        }
                    }
                }.awaitAll()
            }

            val updatedItems = initialItems.map { item ->
                val resolved = resolvedMap[item.id]
                if (resolved == null) {
                    item.copy(isLifetimeChecked = true)
                } else {
                    item.copy(
                        hasHadRepairedStatus = item.hasHadRepairedStatus || resolved,
                        isLifetimeChecked = true
                    )
                }
            }
            val finalSnap = TicketListSnapshot(updatedItems, isResolvingHistory = false)
            onProgress(finalSnap)
            saveTicketListCache(session.userId, updatedItems)
            if (resolvedMap.isNotEmpty()) {
                repoScope.launch { saveRepairedHistoryDiskCache(session.userId) }
            }
            repoScope.launch {
                runCatching {
                    TicketNotificationHelper.processTicketsAndNotify(context, session.userId, updatedItems)
                }
            }
            Result.success(finalSnap)
        } catch (t: Throwable) {
            Result.failure(toIntraException(t))
        }
    }

    suspend fun loadFilteredTickets(filter: TicketFilter): Result<TicketListSnapshot> = withContext(Dispatchers.IO) {
        if (filter == TicketFilter.ALL) {
            return@withContext executeOpenTicketsFetch { }
        }
        try {
            val session = requireAuthenticatedSession()
            warmCachesFromDisk(session.userId)
            if (statusesById.isEmpty() || !hasFullStatusCatalog) {
                runCatching { refreshStatusCatalog(forceRefresh = false) }
            }
            val mergedStatuses = LinkedHashMap<Int, TaskStatusDto>(statusesById)
            val mergedPriorities = LinkedHashMap<Int, TaskPriorityDto>(prioritiesById)
            val mergedServices = LinkedHashMap<Int, String>(servicesById)
            val catalogValues = mergedStatuses.values

            when (filter) {
                TicketFilter.REQUIRES_DOCUMENT -> {
                    val docStatusIds = findDocumentRequiredStatusIds(catalogValues)
                    if (docStatusIds.isNotEmpty()) {
                        val collected = fetchPagedFilteredTasks(
                            executorIds = session.userId.toString(),
                            observerIds = null,
                            statusIds = docStatusIds.joinToString(","),
                            archive = null,
                            maxPages = 5,
                            mergedStatuses = mergedStatuses,
                            mergedPriorities = mergedPriorities,
                            mergedServices = mergedServices
                        )
                        val items = buildTicketItems(
                            collectedTasks = collected,
                            mergedStatuses = mergedStatuses,
                            mergedPriorities = mergedPriorities,
                            mergedServices = mergedServices,
                            allRepairedIds = findRepairedStatusIds(mergedStatuses.values),
                            applyAllowedStatusFilter = false,
                            includeClosed = false,
                            mergeAppCompleted = false
                        )
                        return@withContext Result.success(TicketListSnapshot(items, isResolvingHistory = false))
                    }
                    val openRes = executeOpenTicketsFetch { }
                    return@withContext openRes.map { snap ->
                        TicketListSnapshot(
                            tickets = snap.tickets.filter { !it.hasAvrAttached && !it.hasHadRepairedStatus && !it.isClosed },
                            isResolvingHistory = false
                        )
                    }
                }

                TicketFilter.OBSERVER -> {
                    val collected = fetchPagedFilteredTasks(
                        executorIds = null,
                        observerIds = session.userId.toString(),
                        statusIds = null,
                        archive = null,
                        changedMoreThan = null,
                        maxPages = 5,
                        mergedStatuses = mergedStatuses,
                        mergedPriorities = mergedPriorities,
                        mergedServices = mergedServices
                    )
                    val items = buildTicketItems(
                        collectedTasks = collected,
                        mergedStatuses = mergedStatuses,
                        mergedPriorities = mergedPriorities,
                        mergedServices = mergedServices,
                        allRepairedIds = findRepairedStatusIds(mergedStatuses.values),
                        applyAllowedStatusFilter = false,
                        includeClosed = true,
                        isObserverFlag = true,
                        mergeAppCompleted = false
                    ).mapNotNull { item ->
                        if (item.isRejected || isRejectedStatusName(item.statusName)) return@mapNotNull null
                        val stKey = normalizeStatusKey(item.statusName)
                        val isDone = item.hasHadRepairedStatus || item.isClosed || stKey.contains("закрыт")
                        if (isDone) {
                            if (IntraCustomFieldsLogic.isWithinLast30Days(item.changedRaw, item.changedText)) {
                                item.copy(hasHadRepairedStatus = true, isLifetimeChecked = true)
                            } else {
                                null
                            }
                        } else {
                            item
                        }
                    }
                    return@withContext Result.success(TicketListSnapshot(items, isResolvingHistory = false))
                }

                TicketFilter.CLOSED -> {
                    val closedIdsCsv = findClosedStatusIds(catalogValues)
                        .takeIf { it.isNotEmpty() }
                        ?.joinToString(",")
                    val since30Iso = IntraCustomFieldsLogic.thirtyDaysAgoIsoDate()
                    val pair = coroutineScope {
                        val archDeferred = async {
                            runCatching {
                                fetchPagedFilteredTasks(
                                    executorIds = session.userId.toString(),
                                    observerIds = null,
                                    statusIds = closedIdsCsv,
                                    archive = true,
                                    changedMoreThan = since30Iso,
                                    maxPages = 3,
                                    mergedStatuses = mergedStatuses,
                                    mergedPriorities = mergedPriorities,
                                    mergedServices = mergedServices
                                )
                            }.getOrDefault(emptyList())
                        }
                        val liveDeferred = async {
                            runCatching {
                                fetchPagedFilteredTasks(
                                    executorIds = session.userId.toString(),
                                    observerIds = null,
                                    statusIds = closedIdsCsv,
                                    archive = false,
                                    changedMoreThan = since30Iso,
                                    maxPages = 3,
                                    mergedStatuses = mergedStatuses,
                                    mergedPriorities = mergedPriorities,
                                    mergedServices = mergedServices
                                )
                            }.getOrDefault(emptyList())
                        }
                        archDeferred.await() + liveDeferred.await()
                    }
                    val allItems = buildTicketItems(
                        collectedTasks = pair,
                        mergedStatuses = mergedStatuses,
                        mergedPriorities = mergedPriorities,
                        mergedServices = mergedServices,
                        allRepairedIds = findRepairedStatusIds(mergedStatuses.values),
                        applyAllowedStatusFilter = false,
                        includeClosed = true,
                        isClosedFlag = true,
                        mergeAppCompleted = false
                    ).filter { t ->
                        val stKey = normalizeStatusKey(t.statusName)
                        !t.isRejected &&
                            !isRejectedStatusName(t.statusName) &&
                            (t.isClosed || stKey.contains("закрыт")) &&
                            IntraCustomFieldsLogic.isWithinLast30Days(t.changedRaw, t.changedText)
                    }.map { t ->
                        t.copy(hasHadRepairedStatus = true, isClosed = true, isRejected = false, isLifetimeChecked = true)
                    }
                    return@withContext Result.success(TicketListSnapshot(allItems, isResolvingHistory = false))
                }

                TicketFilter.ALL -> return@withContext executeOpenTicketsFetch { }
            }
        } catch (t: Throwable) {
            Result.failure(toIntraException(t))
        }
    }

    /**
     * Two-Wave Progressive consolidated fetch for all 6 unified peer switchers:
     * Wave 1: 3 fast live (archive=false) queries -> emits immediately (~250ms).
     * Wave 2: 2 background archive (archive=true) queries -> merges & persists 6-bucket cache.
     */
    suspend fun loadAllTicketBucketsProgressive(
        onProgress: suspend (TicketBucketsSnapshot) -> Unit
    ): Result<TicketBucketsSnapshot> = withContext(Dispatchers.IO) {
        val session = try {
            requireAuthenticatedSession()
        } catch (t: Throwable) {
            return@withContext Result.failure(toIntraException(t))
        }
        val inFlight = activeBucketsPrefetchJob
        if (inFlight != null && inFlight.userId == session.userId) {
            activeBucketsPrefetchJob = null
            val prefetched = coroutineScope {
                val forwarder = launch {
                    inFlight.latestSnapshot.filterNotNull().collect { snap ->
                        onProgress(snap)
                    }
                }
                val res = inFlight.completion.await()
                forwarder.cancel()
                res
            }
            if (prefetched.isSuccess) {
                prefetched.getOrNull()?.let { onProgress(it) }
                return@withContext prefetched
            }
        }
        executeAllTicketBucketsProgressive(onProgress)
    }

    private suspend fun executeAllTicketBucketsProgressive(
        onProgress: suspend (TicketBucketsSnapshot) -> Unit
    ): Result<TicketBucketsSnapshot> = withContext(Dispatchers.IO) {
        try {
            val session = requireAuthenticatedSession()
            warmCachesFromDisk(session.userId)
            val isStaleCatalog = statusesById.isEmpty() || !hasFullStatusCatalog ||
                (System.currentTimeMillis() - statusesLastLoadedAtMs) >= STATUS_CACHE_TTL_MS
            if (statusesById.isEmpty()) {
                runCatching { refreshStatusCatalog(forceRefresh = true) }
            } else if (isStaleCatalog) {
                repoScope.launch { runCatching { refreshStatusCatalog(forceRefresh = true) } }
            }

            val mergedStatuses = LinkedHashMap<Int, TaskStatusDto>(statusesById)
            val mergedPriorities = LinkedHashMap<Int, TaskPriorityDto>(prioritiesById)
            val mergedServices = LinkedHashMap<Int, String>(servicesById)
            val catalog = mergedStatuses.values.toList()

            val targetIds = findAllowedListStatusIds(catalog)
            val docIds = findDocumentRequiredStatusIds(catalog)
            val repairedIds = findRepairedStatusIds(catalog)
            val closedIds = findClosedStatusIds(catalog)
            val rejectedIds = findRejectedStatusIds(catalog)

            val activeDocIdsCsv = (targetIds + docIds).takeIf { it.isNotEmpty() }?.joinToString(",")
            val doneRejIdsCsv = (repairedIds + closedIds + rejectedIds).takeIf { it.isNotEmpty() }?.joinToString(",")
            val since30Iso = IntraCustomFieldsLogic.thirtyDaysAgoIsoDate()

            // Wave 1: 3 fast non-archive queries (critical path)
            val (activeDocTasks, doneRejLiveTasks, obsLiveTasks) = coroutineScope {
                val activeDocD = async {
                    fetchPagedFilteredTasks(
                        executorIds = session.userId.toString(),
                        observerIds = null,
                        statusIds = activeDocIdsCsv,
                        archive = false,
                        changedMoreThan = null,
                        maxPages = 6,
                        mergedStatuses = mergedStatuses,
                        mergedPriorities = mergedPriorities,
                        mergedServices = mergedServices
                    )
                }
                val doneRejLiveD = async {
                    if (doneRejIdsCsv.isNullOrBlank()) emptyList() else runCatching {
                        fetchPagedFilteredTasks(
                            executorIds = session.userId.toString(),
                            observerIds = null,
                            statusIds = doneRejIdsCsv,
                            archive = false,
                            changedMoreThan = since30Iso,
                            maxPages = 3,
                            mergedStatuses = mergedStatuses,
                            mergedPriorities = mergedPriorities,
                            mergedServices = mergedServices
                        )
                    }.getOrDefault(emptyList())
                }
                val obsLiveD = async {
                    runCatching {
                        fetchPagedFilteredTasks(
                            executorIds = null,
                            observerIds = session.userId.toString(),
                            statusIds = null,
                            archive = false,
                            changedMoreThan = null,
                            maxPages = 5,
                            mergedStatuses = mergedStatuses,
                            mergedPriorities = mergedPriorities,
                            mergedServices = mergedServices
                        )
                    }.getOrDefault(emptyList())
                }
                Triple(activeDocD.await(), doneRejLiveD.await(), obsLiveD.await())
            }

            fun assembleBuckets(
                doneRejTasks: List<TaskSummaryDto>,
                obsTasks: List<TaskSummaryDto>,
                prevCached: TicketBucketsSnapshot?,
                isPartial: Boolean
            ): TicketBucketsSnapshot {
                val allRepairedIds = findRepairedStatusIds(mergedStatuses.values) + repairedIds
                val docIdSet = findDocumentRequiredStatusIds(mergedStatuses.values) + docIds
                val rejIdSet = findRejectedStatusIds(mergedStatuses.values) + rejectedIds

                val rawActive = buildTicketItems(
                    collectedTasks = activeDocTasks,
                    mergedStatuses = mergedStatuses,
                    mergedPriorities = mergedPriorities,
                    mergedServices = mergedServices,
                    allRepairedIds = allRepairedIds,
                    applyAllowedStatusFilter = true,
                    includeClosed = false,
                    mergeAppCompleted = false
                ).filter { !it.isRejected && !it.isClosed }
                val activeInWorkIds = rawActive.map { it.id }.toSet()
                if (!isPartial && activeInWorkIds.isNotEmpty()) {
                    locallyRepairedTaskIds.removeAll(activeInWorkIds)
                    activeInWorkIds.forEach { appCompletedRepairedTickets.remove(it) }
                }
                val inWorkList = rawActive.map { it.copy(hasHadRepairedStatus = false) }

                val builtDoneRej = buildTicketItems(
                    collectedTasks = doneRejTasks,
                    mergedStatuses = mergedStatuses,
                    mergedPriorities = mergedPriorities,
                    mergedServices = mergedServices,
                    allRepairedIds = allRepairedIds,
                    applyAllowedStatusFilter = false,
                    includeClosed = true,
                    mergeAppCompleted = false
                )
                val execRejected = builtDoneRej
                    .filter { item ->
                        (item.isRejected || isRejectedStatusName(item.statusName) || (item.statusId != null && item.statusId in rejIdSet)) &&
                            IntraCustomFieldsLogic.isWithinLast30Days(item.changedRaw, item.changedText)
                    }
                    .map { it.copy(isRejected = true) }

                val serverCompletedItems = builtDoneRej
                    .filter { item ->
                        item.id !in activeInWorkIds &&
                            !item.isRejected &&
                            !isRejectedStatusName(item.statusName) &&
                            (item.statusId == null || item.statusId !in rejIdSet) &&
                            IntraCustomFieldsLogic.isWithinLast30Days(item.changedRaw, item.changedText)
                    }
                    .map { it.copy(hasHadRepairedStatus = true, isLifetimeChecked = true) }

                val localCompleted30 = appCompletedRepairedTickets.values
                    .filter {
                        it.id !in activeInWorkIds &&
                            !isRejectedStatusName(it.statusName) &&
                            IntraCustomFieldsLogic.isWithinLast30Days(it.changedRaw, it.changedText)
                    }
                val cachedDone30 = prevCached?.completed.orEmpty()
                    .filter {
                        it.id !in activeInWorkIds &&
                            !isRejectedStatusName(it.statusName) &&
                            IntraCustomFieldsLogic.isWithinLast30Days(it.changedRaw, it.changedText)
                    }

                val completedMap = LinkedHashMap<Int, TicketItem>()
                for (c in (serverCompletedItems + localCompleted30 + cachedDone30)) {
                    if (c.id !in activeInWorkIds && !completedMap.containsKey(c.id)) completedMap[c.id] = c
                }
                if (!isPartial) {
                    appCompletedRepairedTickets.clear()
                    (serverCompletedItems + localCompleted30).distinctBy { it.id }.forEach {
                        appCompletedRepairedTickets[it.id] = it
                    }
                    saveAppCompletedRepairedDiskCache(session.userId)
                }
                val completedList = completedMap.values.sortedByDescending { it.id }

                val docsList = if (docIdSet.isNotEmpty()) {
                    val docTaskCandidates = activeDocTasks.filter { t -> t.statusId != null && t.statusId in docIdSet }
                    buildTicketItems(
                        collectedTasks = docTaskCandidates,
                        mergedStatuses = mergedStatuses,
                        mergedPriorities = mergedPriorities,
                        mergedServices = mergedServices,
                        allRepairedIds = allRepairedIds,
                        applyAllowedStatusFilter = false,
                        includeClosed = false,
                        mergeAppCompleted = false
                    ).filter { !it.isRejected && !it.isClosed }
                } else {
                    inWorkList.filter { !it.hasAvrAttached }
                }

                val obsBuilt = buildTicketItems(
                    collectedTasks = obsTasks,
                    mergedStatuses = mergedStatuses,
                    mergedPriorities = mergedPriorities,
                    mergedServices = mergedServices,
                    allRepairedIds = allRepairedIds,
                    applyAllowedStatusFilter = false,
                    includeClosed = true,
                    isObserverFlag = true,
                    mergeAppCompleted = false
                )
                val obsMap = LinkedHashMap<Int, TicketItem>()
                val obsRejectedList = mutableListOf<TicketItem>()
                for (item in obsBuilt) {
                    if (item.isRejected || isRejectedStatusName(item.statusName)) {
                        if (IntraCustomFieldsLogic.isWithinLast30Days(item.changedRaw, item.changedText)) {
                            obsRejectedList += item.copy(isRejected = true)
                        }
                        continue
                    }
                    val isDone = item.hasHadRepairedStatus || item.isClosed || normalizeStatusKey(item.statusName).contains("закрыт")
                    if (isDone) {
                        if (IntraCustomFieldsLogic.isWithinLast30Days(item.changedRaw, item.changedText)) {
                            obsMap.putIfAbsent(item.id, item.copy(hasHadRepairedStatus = true, isLifetimeChecked = true))
                        }
                    } else {
                        obsMap.putIfAbsent(item.id, item)
                    }
                }
                prevCached?.observer.orEmpty().forEach { item ->
                    if (!item.isRejected && !obsMap.containsKey(item.id)) {
                        val isDone = item.hasHadRepairedStatus || item.isClosed
                        if (!isDone || IntraCustomFieldsLogic.isWithinLast30Days(item.changedRaw, item.changedText)) {
                            obsMap[item.id] = item
                        }
                    }
                }
                val observerList = obsMap.values.sortedByDescending { it.id }

                val closedMap = LinkedHashMap<Int, TicketItem>()
                serverCompletedItems
                    .filter { t ->
                        t.isClosed || normalizeStatusKey(t.statusName).contains("закрыт")
                    }
                    .forEach { t ->
                        closedMap.putIfAbsent(t.id, t.copy(hasHadRepairedStatus = true, isClosed = true, isRejected = false, isLifetimeChecked = true))
                    }
                prevCached?.closed.orEmpty()
                    .filter { IntraCustomFieldsLogic.isWithinLast30Days(it.changedRaw, it.changedText) }
                    .forEach { closedMap.putIfAbsent(it.id, it) }
                val closedList = closedMap.values.sortedByDescending { it.id }

                val rejectedMap = LinkedHashMap<Int, TicketItem>()
                for (r in (execRejected + obsRejectedList + prevCached?.rejected.orEmpty().filter {
                    IntraCustomFieldsLogic.isWithinLast30Days(it.changedRaw, it.changedText)
                })) {
                    if (!rejectedMap.containsKey(r.id)) rejectedMap[r.id] = r.copy(isRejected = true)
                }
                val rejectedList = rejectedMap.values.sortedByDescending { it.id }

                return TicketBucketsSnapshot(
                    inWork = inWorkList,
                    completed = completedList,
                    requiresDocument = docsList,
                    observer = observerList,
                    closed = closedList,
                    rejected = rejectedList,
                    isResolvingHistory = isPartial
                )
            }

            // Emit Wave 1 immediately (all active + live completed/observer/rejected)
            val prevCached = cachedBucketsByUser[session.userId]
            val wave1Snap = assembleBuckets(doneRejLiveTasks, obsLiveTasks, prevCached, isPartial = true)
            onProgress(wave1Snap)

            // Wave 2: 2 background archive queries (last 30 days)
            val (doneRejArchTasks, obsArchTasks) = coroutineScope {
                val doneRejArchD = async {
                    if (doneRejIdsCsv.isNullOrBlank()) emptyList() else runCatching {
                        fetchPagedFilteredTasks(
                            executorIds = session.userId.toString(),
                            observerIds = null,
                            statusIds = doneRejIdsCsv,
                            archive = true,
                            changedMoreThan = since30Iso,
                            maxPages = 3,
                            mergedStatuses = mergedStatuses,
                            mergedPriorities = mergedPriorities,
                            mergedServices = mergedServices
                        )
                    }.getOrDefault(emptyList())
                }
                val obsArchD = async {
                    runCatching {
                        fetchPagedFilteredTasks(
                            executorIds = null,
                            observerIds = session.userId.toString(),
                            statusIds = null,
                            archive = true,
                            changedMoreThan = since30Iso,
                            maxPages = 3,
                            mergedStatuses = mergedStatuses,
                            mergedPriorities = mergedPriorities,
                            mergedServices = mergedServices
                        )
                    }.getOrDefault(emptyList())
                }
                Pair(doneRejArchD.await(), obsArchD.await())
            }

            statusesById.putAll(mergeStatusCatalog(statusesById, mergedStatuses.values))
            persistRepairedHintIfPresent(statusesById.values)
            prioritiesById.putAll(mergedPriorities)
            servicesById.putAll(mergedServices)

            val finalSnap = assembleBuckets(
                doneRejTasks = doneRejLiveTasks + doneRejArchTasks,
                obsTasks = obsLiveTasks + obsArchTasks,
                prevCached = null,
                isPartial = false
            )

            val allCached = finalSnap.inWork + finalSnap.completed + finalSnap.requiresDocument +
                finalSnap.observer + finalSnap.closed + finalSnap.rejected
            allCached.forEach { ticketItemCache[it.id] = it }
            cachedBucketsByUser[session.userId] = finalSnap
            saveBucketCacheToDisk(session.userId, finalSnap)
            saveTicketListCache(session.userId, finalSnap.inWork + finalSnap.completed)

            onProgress(finalSnap)
            repoScope.launch {
                runCatching {
                    TicketNotificationHelper.processTicketsAndNotify(context, session.userId, finalSnap.inWork)
                }
            }
            Result.success(finalSnap)
        } catch (t: Throwable) {
            Result.failure(toIntraException(t))
        }
    }

    private suspend fun fetchPagedFilteredTasks(
        executorIds: String?,
        observerIds: String?,
        statusIds: String?,
        archive: Boolean?,
        changedMoreThan: String? = null,
        maxPages: Int,
        mergedStatuses: LinkedHashMap<Int, TaskStatusDto>,
        mergedPriorities: LinkedHashMap<Int, TaskPriorityDto>,
        mergedServices: LinkedHashMap<Int, String>
    ): List<TaskSummaryDto> = coroutineScope {
        val resp1 = api.getTasks(
            executorIds = executorIds,
            observerIds = observerIds,
            statusIds = statusIds,
            archive = archive,
            changedMoreThan = changedMoreThan,
            pageSize = 200,
            page = 1
        )
        if (!resp1.isSuccessful) {
            throw IllegalStateException(parseErrorMessage(resp1))
        }
        val body1 = resp1.body() ?: return@coroutineScope emptyList()
        body1.statuses.forEach { mergedStatuses[it.id] = it }
        body1.priorities.forEach { mergedPriorities[it.id] = it }
        body1.services.forEach { mergedServices[it.id] = it.name }

        val collected = body1.tasks.toMutableList()
        val totalPages = (body1.paginator?.pageCount ?: 1).coerceIn(1, maxPages)
        if (totalPages > 1 && body1.tasks.isNotEmpty()) {
            val extra = (2..totalPages).map { p ->
                async {
                    api.getTasks(
                        executorIds = executorIds,
                        observerIds = observerIds,
                        statusIds = statusIds,
                        archive = archive,
                        changedMoreThan = changedMoreThan,
                        pageSize = 200,
                        page = p
                    )
                }
            }.awaitAll()
            extra.forEach { r ->
                if (r.isSuccessful) {
                    r.body()?.let { b ->
                        collected += b.tasks
                        b.statuses.forEach { mergedStatuses[it.id] = it }
                        b.priorities.forEach { mergedPriorities[it.id] = it }
                        b.services.forEach { mergedServices[it.id] = it.name }
                    }
                }
            }
        }
        collected
    }

    private fun buildTicketItems(
        collectedTasks: List<TaskSummaryDto>,
        mergedStatuses: Map<Int, TaskStatusDto>,
        mergedPriorities: Map<Int, TaskPriorityDto>,
        mergedServices: Map<Int, String>,
        allRepairedIds: Set<Int>,
        applyAllowedStatusFilter: Boolean = true,
        includeClosed: Boolean = false,
        isClosedFlag: Boolean = false,
        isObserverFlag: Boolean = false,
        mergeAppCompleted: Boolean = true
    ): List<TicketItem> {
        val filteredTasks = collectedTasks.distinctBy { it.id }.filter { task ->
            val status = task.statusId?.let { mergedStatuses[it] }
            val resolvedStatusName = task.statusName?.takeIf { it.isNotBlank() } ?: status?.name
            val isFinal = (status?.isFinal == true) || (task.statusIsFinal == true)
            val hasClosedDate = !task.closed.isNullOrBlank()
            val passOpen = includeClosed || (!isFinal && !hasClosedDate)
            val passStatus = !applyAllowedStatusFilter || isAllowedListStatusName(resolvedStatusName)
            passOpen && passStatus
        }

        val sessionBaseUrl = credentialsProvider.currentSession()?.baseUrl ?: SessionCredentialsProvider.FIXED_BASE_URL
        val activeItems = filteredTasks.map { task ->
            val status = task.statusId?.let { mergedStatuses[it] }
            val statusName = task.statusName?.takeIf { it.isNotBlank() }
                ?: status?.name
                ?: "Без статуса"
            val currentlyRepaired = isRepairedStatus(task.statusId, statusName, allRepairedIds)
            val cacheKey = lifetimeCacheKey(task.id, task.changed)
            val cachedHadRepaired = repairedHistoryCache[cacheKey]
            val hadRepaired = if (applyAllowedStatusFilter && isAllowedListStatusName(statusName)) {
                currentlyRepaired
            } else {
                currentlyRepaired ||
                    (cachedHadRepaired == true) ||
                    locallyRepairedTaskIds.contains(task.id) ||
                    appCompletedRepairedTickets.containsKey(task.id)
            }

            val parsedAtts = DateAndTextFormatter.parseAttachments(
                fileIdsRaw = task.fileIds,
                fileNamesRaw = task.fileNames,
                legacyFilesRaw = task.files,
                baseUrl = sessionBaseUrl
            )
            val hasAvr = parsedAtts.any {
                PhotoDocumentTypeLock.detectTypeFromFileName(it.name) == PhotoDocumentType.AVR
            }
            val fileCount = maxOf(DateAndTextFormatter.splitIds(task.fileIds).size, parsedAtts.size)
            val isFinal = (status?.isFinal == true) || (task.statusIsFinal == true)
            val hasClosedDate = !task.closed.isNullOrBlank()
            val isRejected = isRejectedStatusName(statusName)
            val isClosedResolved = !isRejected && (isClosedFlag || isFinal || hasClosedDate || normalizeStatusKey(statusName).contains("закрыт"))

            TicketItem(
                id = task.id,
                name = task.name?.takeIf { it.isNotBlank() } ?: "Заявка #${task.id}",
                descriptionPreview = DateAndTextFormatter.cleanHtmlText(task.description),
                statusId = task.statusId,
                statusName = statusName,
                priorityId = task.priorityId,
                priorityName = task.priorityName?.takeIf { it.isNotBlank() }
                    ?: task.priorityId?.let { mergedPriorities[it]?.name }
                    ?: "",
                serviceName = task.serviceName?.takeIf { it.isNotBlank() }
                    ?: task.serviceId?.let { mergedServices[it] }
                    ?: "",
                creatorName = task.creator?.takeIf { it.isNotBlank() } ?: "",
                createdText = DateAndTextFormatter.formatIntraDate(task.created),
                changedText = DateAndTextFormatter.formatIntraDate(task.changed),
                changedRaw = task.changed.orEmpty(),
                deadlineText = DateAndTextFormatter.formatDeadline(task.deadline),
                isOverdue = (task.resolutionOverdue == true),
                attachmentCount = fileCount,
                hasHadRepairedStatus = hadRepaired && !isRejected,
                isLifetimeChecked = currentlyRepaired || cachedHadRepaired != null,
                executors = task.executors?.trim().orEmpty(),
                creatorPhone = task.creatorMobilePhone?.takeIf { it.isNotBlank() }
                    ?: task.creatorPhone?.takeIf { it.isNotBlank() },
                deadlineRaw = task.deadline?.trim().orEmpty(),
                categories = task.categories?.trim().orEmpty(),
                typeName = task.typeName?.trim().orEmpty(),
                isClosed = isClosedResolved,
                isRejected = isRejected,
                hasAvrAttached = hasAvr,
                isObserverTicket = isObserverFlag
            )
        }
        return if (mergeAppCompleted) {
            mergeActiveWithAppCompletedRepaired(activeItems, appCompletedRepairedTickets.values)
        } else {
            activeItems
        }
    }

    /**
     * Loads ticket detail cleanly without blocking on slow TaskLifetime queries,
     * so Исполнители, status rights, and attachments appear immediately (~200ms).
     */
    suspend fun loadTicketDetailFast(taskId: Int): Result<TicketDetail> = withContext(Dispatchers.IO) {
        try {
            val session = requireAuthenticatedSession()
            if (statusesById.isEmpty()) {
                loadDiskStatusCatalog().forEach { statusesById[it.id] = it }
                seedPersistedRepairedHintIntoCatalog()
            }

            val detailResp = api.getTaskDetail(taskId)
            if (!detailResp.isSuccessful) {
                throw IllegalStateException(parseErrorMessage(detailResp))
            }
            val rawJson = detailResp.body()
                ?: throw IllegalStateException("Сервер не вернул данные заявки")

            val form = parseTaskForm(rawJson, json)
            val task = form.task
                ?: throw IllegalStateException("Заявка #$taskId не найдена")

            // Never overwrite full catalog with 1-element TaskForm.Statuses; always merge!
            statusesById.putAll(mergeStatusCatalog(statusesById, form.statuses))
            form.userTaskRights?.toStatuses?.let { rawTo ->
                val harvested = rawTo.filter { it.name.isNotBlank() }.map {
                    TaskStatusDto(id = it.id, name = it.name, isExternal = it.isExternal, isConcurrence = it.isConcurrence)
                }
                statusesById.putAll(mergeStatusCatalog(statusesById, harvested))
            }
            form.priorities.forEach { prioritiesById[it.id] = it }
            form.services.forEach { servicesById[it.id] = it.name }
            persistRepairedHintIfPresent(statusesById.values)

            // Ensure "Починил" is discovered via /api/taskstatus, ?IsFixed=true, or historical executor tasks
            if (findCatalogRepairedStatus(statusesById.values) == null) {
                runCatching { ensureRepairedStatusDiscovered(session.userId) }
            }

            val allStatuses = statusesById.values.toList()
            val allRepairedIds = findRepairedStatusIds(allStatuses)

            val currentStatusObj = task.statusId?.let { statusesById[it] }
                ?: form.statuses.firstOrNull { it.id == task.statusId }
            val currentStatusName = task.statusName?.takeIf { it.isNotBlank() }
                ?: currentStatusObj?.name
                ?: "Без статуса"

            val isCurrentlyRepaired = isRepairedStatus(task.statusId, currentStatusName, allRepairedIds)

            val prevDetail = detailCache[taskId]
            val cachedHistory = prevDetail?.history.orEmpty()
            val cachedHistKey = lifetimeCacheKey(task.id, task.changed.orEmpty())
            val hasHadRepaired = isCurrentlyRepaired ||
                locallyRepairedTaskIds.contains(taskId) ||
                repairedHistoryCache[cachedHistKey] == true ||
                (prevDetail?.hasHadRepairedStatus == true)

            if (isCurrentlyRepaired) {
                repairedHistoryCache[cachedHistKey] = true
            }

            val rights = form.userTaskRights
            val toStatuses = enrichToStatuses(rights?.toStatuses.orEmpty(), statusesById)
            val targetFromRights = findBestRepairedTarget(toStatuses)
            val targetFromCatalog = findCatalogRepairedStatus(allStatuses) ?: loadPersistedRepairedHint()

            val repairedTargetId = targetFromRights?.id ?: targetFromCatalog?.id
            val repairedTargetName = targetFromRights?.name?.takeIf { it.isNotBlank() }
                ?: targetFromCatalog?.name?.takeIf { it.isNotBlank() }
                ?: REPAIRED_STATUS_NAME

            val statusEditable = rights == null || (rights.status and 1) != 0
            val isEligibleForDirectRepaired = isDirectRepairedEligibleStatus(currentStatusName)
            val (canSetRepaired, unavailableReason) = when {
                isCurrentlyRepaired -> false to null
                repairedTargetId == null -> false to "В системе не найден статус «Починил»"
                !statusEditable -> false to "У текущего пользователя нет прав на смену статуса"
                rights != null && toStatuses.isNotEmpty() && targetFromRights == null && !isEligibleForDirectRepaired ->
                    false to "Перевод в статус «Починил» недоступен из текущего статуса «$currentStatusName»"
                else -> true to null
            }
            val availableTransitions = prioritizeTransitions(
                toStatuses.filter { st ->
                    st.id != task.statusId &&
                        !isRepairedStatus(st.id, st.name, allRepairedIds) &&
                        st.name.isNotBlank()
                }
            )

            val isCommentRequired = repairedTargetId?.let { statusesById[it]?.isCommentRequired } ?: false
            val canAttachFiles = rights == null || (rights.files and 1) != 0
            val canComment = rights == null || (rights.comment and 1) != 0 || rights.comment == 0

            val attachments = DateAndTextFormatter.parseAttachments(
                fileIdsRaw = task.fileIds,
                fileNamesRaw = task.fileNames,
                legacyFilesRaw = task.files,
                baseUrl = session.baseUrl
            )

            val priorityName = task.priorityName?.takeIf { it.isNotBlank() }
                ?: form.priorities.firstOrNull { it.id == task.priorityId }?.name
                ?: ""
            val serviceName = task.serviceName?.takeIf { it.isNotBlank() }
                ?: form.services.firstOrNull { it.id == task.serviceId }?.name
                ?: ""

            val cleanDescription = DateAndTextFormatter.cleanHtmlText(task.description)
                .ifBlank { "Описание не указано" }
            val explicitAddress = extractRawTaskAddress(rawJson)
            val resolvedTicketAddress = DateAndTextFormatter.extractTicketAddress(
                title = task.name,
                description = cleanDescription,
                explicitAddress = explicitAddress
            )
            val resolvedExecutors = task.executors?.takeIf { it.isNotBlank() }
                ?: ticketItemCache[taskId]?.executors?.takeIf { it.isNotBlank() }
                ?: session.displayName
            val resolvedCreatorPhone = task.creatorMobilePhone?.takeIf { it.isNotBlank() }
                ?: task.creatorPhone?.takeIf { it.isNotBlank() }
                ?: ticketItemCache[taskId]?.creatorPhone
            val resolvedCategories = task.categories?.trim().orEmpty()
                .ifBlank { ticketItemCache[taskId]?.categories.orEmpty() }
            val resolvedTypeName = task.typeName?.trim().orEmpty()
                .ifBlank { ticketItemCache[taskId]?.typeName.orEmpty() }
            val isCartridgeCat = TaskSaveValidator.isCartridgeCategory(
                categories = resolvedCategories,
                serviceName = serviceName,
                typeName = resolvedTypeName
            )
            val resolvedTypeId = task.typeId
                ?: task.taskTypeId
                ?: (rawJson as? JsonObject)?.let { root ->
                    val tObj = (root["Task"] as? JsonObject) ?: root
                    tObj.intField("TypeId") ?: tObj.intField("TaskTypeId")
                }
            val resolvedServiceId = task.serviceId
            var resolvedFieldDefs = IntraCustomFieldsLogic.parseTaskTypeFields(rawJson)
            if (resolvedFieldDefs.isEmpty() && resolvedTypeId != null && resolvedServiceId != null) {
                val ttKey = "$resolvedServiceId:$resolvedTypeId"
                resolvedFieldDefs = taskTypeFieldsCache[ttKey] ?: run {
                    val fetchedDefs = runCatching {
                        val ttResp = api.getTaskType(taskTypeId = resolvedTypeId, serviceId = resolvedServiceId)
                        if (ttResp.isSuccessful) {
                            ttResp.body()?.let(IntraCustomFieldsLogic::parseTaskTypeFields).orEmpty()
                        } else emptyList()
                    }.getOrDefault(emptyList())
                    if (fetchedDefs.isNotEmpty()) {
                        taskTypeFieldsCache[ttKey] = fetchedDefs
                    }
                    fetchedDefs
                }
            }
            val customFieldValues = IntraCustomFieldsLogic.extractCustomFieldValues(rawJson)
            val customFieldsMeta = IntraCustomFieldsLogic.resolveCustomFieldsMeta(
                typeId = resolvedTypeId,
                serviceId = resolvedServiceId,
                typeName = resolvedTypeName,
                fieldDefs = resolvedFieldDefs,
                fieldValues = customFieldValues
            )

            val detail = TicketDetail(
                id = task.id,
                name = task.name?.takeIf { it.isNotBlank() } ?: "Заявка #${task.id}",
                description = cleanDescription,
                statusId = task.statusId,
                statusName = currentStatusName,
                priorityName = priorityName,
                serviceName = serviceName,
                creatorName = task.creator?.takeIf { it.isNotBlank() } ?: "Не указан",
                creatorPhone = resolvedCreatorPhone,
                executors = resolvedExecutors,
                createdText = DateAndTextFormatter.formatIntraDate(task.created),
                changedText = DateAndTextFormatter.formatIntraDate(task.changed),
                deadlineText = DateAndTextFormatter.formatDeadline(task.deadline),
                isOverdue = (task.resolutionOverdue == true),
                isCurrentlyRepaired = isCurrentlyRepaired,
                hasHadRepairedStatus = hasHadRepaired,
                canSetRepaired = canSetRepaired,
                repairedStatusId = repairedTargetId,
                repairedStatusName = repairedTargetName,
                isCommentRequiredForRepaired = isCommentRequired,
                repairedUnavailableReason = unavailableReason,
                canAttachFiles = canAttachFiles,
                canComment = canComment,
                attachments = attachments,
                history = cachedHistory,
                addressText = resolvedTicketAddress,
                availableTransitions = availableTransitions,
                categories = resolvedCategories,
                typeName = resolvedTypeName,
                isCartridgeCategory = isCartridgeCat,
                typeId = resolvedTypeId,
                serviceId = resolvedServiceId,
                customFieldsMeta = customFieldsMeta
            )
            detailCache[task.id] = detail
            ticketItemCache[task.id]?.let { existingItem ->
                ticketItemCache[task.id] = existingItem.copy(
                    executors = resolvedExecutors,
                    creatorPhone = resolvedCreatorPhone ?: existingItem.creatorPhone
                )
            }
            appCompletedRepairedTickets[task.id]?.let { existingCompleted ->
                val refreshedCompleted = existingCompleted.copy(
                    name = detail.name,
                    descriptionPreview = cleanDescription,
                    statusId = task.statusId,
                    statusName = currentStatusName,
                    priorityId = task.priorityId,
                    priorityName = priorityName,
                    serviceName = serviceName,
                    creatorName = task.creator?.takeIf { it.isNotBlank() } ?: existingCompleted.creatorName,
                    createdText = detail.createdText.ifBlank { existingCompleted.createdText },
                    changedText = detail.changedText.ifBlank { existingCompleted.changedText },
                    changedRaw = task.changed.orEmpty(),
                    deadlineText = detail.deadlineText,
                    isOverdue = detail.isOverdue,
                    attachmentCount = attachments.size,
                    hasHadRepairedStatus = true,
                    isLifetimeChecked = true,
                    executors = resolvedExecutors,
                    creatorPhone = resolvedCreatorPhone ?: existingCompleted.creatorPhone
                )
                appCompletedRepairedTickets[task.id] = refreshedCompleted
                ticketItemCache[task.id] = refreshedCompleted
                saveAppCompletedRepairedDiskCache(session.userId)
            }
            Result.success(detail)
        } catch (t: Throwable) {
            if (isRecoverableOutboxFailure(t)) {
                val cached = getCachedDetailPreview(taskId)
                if (cached != null) {
                    return@withContext Result.success(cached)
                }
            }
            Result.failure(toIntraException(t))
        }
    }

    /**
     * Fetches ticket lifetime history asynchronously so it never blocks detail screen rendering.
     */
    suspend fun loadTicketHistory(taskId: Int): Result<List<TicketLifetimeEvent>> = withContext(Dispatchers.IO) {
        runCatching {
            requireAuthenticatedSession()
            val resp = api.getTaskLifetime(
                taskId = taskId,
                include = "status,priority,service",
                lastCommentsOnTop = true,
                pageSize = 100,
                page = 1
            )
            if (!resp.isSuccessful) {
                throw IllegalStateException(parseErrorMessage(resp))
            }
            val body = resp.body()
            body?.statuses?.let {
                statusesById.putAll(mergeStatusCatalog(statusesById, it))
                persistRepairedHintIfPresent(statusesById.values)
            }
            body?.priorities?.forEach { prioritiesById[it.id] = it }
            body?.services?.forEach { servicesById[it.id] = it.name }

            val allStatusesSnapshot = statusesById.toMap()
            val allRepairedIds = findRepairedStatusIds(allStatusesSnapshot.values)
            val lifetimes = body?.taskLifetimes.orEmpty()
            val historyEvents = lifetimes.map { ev ->
                parseLifetimeEvent(
                    obj = ev,
                    statusesById = allStatusesSnapshot,
                    prioritiesById = prioritiesById,
                    servicesById = servicesById
                )
            }
            val hadRepaired = historyEvents.any { ev ->
                isRepairedStatus(ev.statusId, ev.statusName, allRepairedIds)
            }
            if (hadRepaired) {
                ticketItemCache[taskId]?.let { item ->
                    repairedHistoryCache[lifetimeCacheKey(item.id, item.changedRaw)] = true
                }
            }
            detailCache[taskId]?.let { cached ->
                detailCache[taskId] = mergeHistoryIntoDetail(cached, historyEvents)
            }
            historyEvents
        }
    }

    fun mergeHistoryIntoDetail(
        detail: TicketDetail,
        historyEvents: List<TicketLifetimeEvent>
    ): TicketDetail {
        val allStatuses = statusesById.values.toList()
        val allRepairedIds = findRepairedStatusIds(allStatuses)
        val hadRepairedInHistory = historyEvents.any { ev ->
            isRepairedStatus(ev.statusId, ev.statusName, allRepairedIds)
        }
        val discoveredRepaired = detail.repairedStatusId?.let { id ->
            statusesById[id] ?: TaskStatusDto(id = id, name = detail.repairedStatusName)
        } ?: findCatalogRepairedStatus(allStatuses)
        ?: loadPersistedRepairedHint()

        val effectiveRepairedId = detail.repairedStatusId ?: discoveredRepaired?.id
        val effectiveRepairedName = if (detail.repairedStatusId != null) {
            detail.repairedStatusName
        } else {
            discoveredRepaired?.name?.takeIf { it.isNotBlank() } ?: detail.repairedStatusName
        }
        val canNowSet = if (detail.isCurrentlyRepaired) {
            false
        } else if (detail.canSetRepaired) {
            true
        } else {
            effectiveRepairedId != null &&
                isDirectRepairedEligibleStatus(detail.statusName) &&
                detail.repairedUnavailableReason?.contains("не найден", ignoreCase = true) == true
        }
        val nextReason = if (canNowSet) null else detail.repairedUnavailableReason
        return detail.copy(
            history = historyEvents,
            hasHadRepairedStatus = detail.hasHadRepairedStatus || hadRepairedInHistory,
            repairedStatusId = effectiveRepairedId,
            repairedStatusName = effectiveRepairedName,
            isCommentRequiredForRepaired = effectiveRepairedId?.let { statusesById[it]?.isCommentRequired }
                ?: detail.isCommentRequiredForRepaired,
            canSetRepaired = canNowSet,
            repairedUnavailableReason = nextReason
        )
    }

    suspend fun resolveRepairedStatusIdForSave(taskId: Int): Int? = withContext(Dispatchers.IO) {
        val session = credentialsProvider.currentSession() ?: return@withContext null
        val fromCache = findCatalogRepairedStatus(statusesById.values)?.id ?: loadPersistedRepairedHint()?.id
        if (fromCache != null) return@withContext fromCache
        val discovered = runCatching { ensureRepairedStatusDiscovered(session.userId) }.getOrNull()
        if (discovered != null) return@withContext discovered.id
        detailCache[taskId]?.repairedStatusId
    }

    suspend fun loadTicketDetail(taskId: Int): Result<TicketDetail> = withContext(Dispatchers.IO) {
        val fastRes = loadTicketDetailFast(taskId)
        val fastDetail = fastRes.getOrElse { return@withContext fastRes }
        val histRes = loadTicketHistory(taskId)
        val merged = histRes.getOrNull()?.let { hist ->
            mergeHistoryIntoDetail(fastDetail, hist)
        } ?: fastDetail
        detailCache[taskId] = merged
        Result.success(merged)
    }

    /**
     * Performs an immediate status transition (used to advance workflow into a state
     * from which "Починил" becomes allowed, e.g. В работе / Направлен СИ).
     */
    suspend fun transitionTicketStatus(
        taskId: Int,
        targetStatusId: Int,
        comment: String? = null
    ): Result<Unit> = withContext(Dispatchers.IO) {
        try {
            credentialsProvider.currentSession()
                ?: return@withContext Result.failure(IllegalStateException("Требуется авторизация"))
            val needComment = statusesById[targetStatusId]?.isCommentRequired == true
            val effectiveComment = comment?.trim()?.takeIf { it.isNotEmpty() }
                ?: if (needComment) "Перевод статуса инженером" else null
            val putResp = api.updateTask(
                taskId = taskId,
                body = buildTaskUpdateJsonObject(
                    statusId = targetStatusId,
                    fileTokens = null,
                    comment = effectiveComment
                ).toJsonRequestBody()
            )
            if (!putResp.isSuccessful) {
                throw IntraHttpException(putResp.code(), parseErrorMessage(putResp))
            }
            putResp.body()?.close()
            Result.success(Unit)
        } catch (t: Throwable) {
            Result.failure(toIntraException(t))
        }
    }

    fun getCachedGeoSnapshot(): GeoAddressSnapshot? = geoLocationEngine?.getCachedSnapshot()

    suspend fun captureCurrentGeo(exifHint: Pair<Double, Double>? = null): GeoAddressSnapshot? {
        return runCatching { geoLocationEngine?.captureCurrentLocation(exifHint = exifHint) }.getOrNull()
    }

    suspend fun captureCurrentGeoProgressive(
        exifHint: Pair<Double, Double>? = null,
        onPreliminary: suspend (GeoAddressSnapshot) -> Unit = {}
    ): GeoAddressSnapshot? {
        return runCatching {
            geoLocationEngine?.captureCurrentLocationProgressive(
                exifHint = exifHint,
                onPreliminary = onPreliminary
            )
        }.getOrNull()
    }

    suspend fun saveTicketChanges(
        taskId: Int,
        taskName: String = "",
        newStatusId: Int?,
        newStatusName: String? = null,
        pendingPhotos: List<PendingPhoto>,
        comment: String,
        counterValue: String = "",
        colorCounterValue: String = "",
        geoSnapshot: GeoAddressSnapshot? = null,
        equipmentScan: EquipmentScanResult? = null,
        noAccess: Boolean = false,
        customFields: Map<String, String> = emptyMap(),
        customFieldFallbackNames: Map<String, String> = emptyMap(),
        numericCustomFieldKeys: Set<String> = emptySet(),
        extraCustomFieldsCommentLines: List<String> = emptyList(),
        allowOfflineQueue: Boolean = true,
        forcedRecordedAtText: String? = null,
        onStageChange: (String) -> Unit
    ): Result<TicketSaveResult> = withContext(Dispatchers.IO) {
        val session = try {
            requireAuthenticatedSession()
        } catch (t: Throwable) {
            return@withContext Result.failure(toIntraException(t))
        }

        val nowEpochMs = System.currentTimeMillis()
        val recordedAtText = DateAndTextFormatter.formatLocalDateTime(LocalDateTime.now())
        val trimmedComment = comment.trim()
        val cleanCounter = counterValue.trim()
        val cleanColorCounter = colorCounterValue.trim()
        if (newStatusId == null && pendingPhotos.isEmpty() && trimmedComment.isEmpty() && cleanCounter.isEmpty() && cleanColorCounter.isEmpty() && equipmentScan == null && !noAccess && customFields.isEmpty()) {
            return@withContext Result.failure(IllegalArgumentException("Нет изменений для сохранения"))
        }

        val effectiveGeo = geoSnapshot ?: run {
            if (geoLocationEngine != null) {
                onStageChange("Определение геолокации...")
                runCatching { geoLocationEngine.captureCurrentLocation(timeoutMs = 3500L) }.getOrNull()
            } else {
                null
            }
        }

        val effectivePhotos = if (!forcedRecordedAtText.isNullOrBlank()) {
            pendingPhotos.mapIndexed { idx, p ->
                p.copy(
                    nameWithoutExt = buildDeferredPhotoName(
                        taskId = taskId,
                        recordedAtText = forcedRecordedAtText,
                        index = idx,
                        documentType = p.documentType
                    )
                )
            }
        } else {
            pendingPhotos
        }
        val effectiveComment = buildSubmissionComment(
            userComment = trimmedComment,
            counterValue = cleanCounter,
            colorCounterValue = cleanColorCounter,
            photos = effectivePhotos,
            geoSnapshot = effectiveGeo,
            equipmentScan = equipmentScan,
            noAccess = noAccess,
            deferredRecordedAtText = forcedRecordedAtText
        )

        try {
            uploadPhotosAndPutTask(
                taskId = taskId,
                newStatusId = newStatusId,
                photos = effectivePhotos,
                comment = effectiveComment,
                customFields = customFields,
                customFieldFallbackNames = customFieldFallbackNames,
                numericCustomFieldKeys = numericCustomFieldKeys,
                extraCustomFieldsCommentLines = extraCustomFieldsCommentLines,
                onStageChange = onStageChange
            )

            // Clean up temporary uploads & remove any superseded outbox item
            cancelOutboxEntry(taskId)
            ImageCompressor.cleanupTemporaryUploadFiles(context, pendingPhotos)
            val cachedDetailBeforeClear = detailCache.remove(taskId)

            val statusChangedToRepaired = markLocalRepairedIfNeeded(
                userId = session.userId,
                taskId = taskId,
                newStatusId = newStatusId,
                newStatusName = newStatusName,
                fallbackTaskName = taskName,
                attachedPhotosCount = pendingPhotos.size,
                recordedAtText = recordedAtText,
                cachedDetail = cachedDetailBeforeClear
            )

            Result.success(
                TicketSaveResult(
                    movedToRepairedTab = statusChangedToRepaired,
                    attachedCount = pendingPhotos.size,
                    statusChanged = newStatusId != null,
                    deferred = false
                )
            )
        } catch (t: Throwable) {
            Log.e(
                "IntraSave",
                "saveTicketChanges failed task=$taskId statusId=$newStatusId type=${t.javaClass.simpleName}: ${t.message}",
                t
            )
            val httpCode = (t as? IntraHttpException)?.httpCode
            if (allowOfflineQueue && isRecoverableOutboxFailure(t, httpCode)) {
                val stagedPhotos = outboxStorage.stagePhotosForTask(taskId, pendingPhotos)
                ImageCompressor.cleanupTemporaryUploadFiles(context, pendingPhotos)

                val entry = PendingOutboxEntry(
                    taskId = taskId,
                    userId = session.userId,
                    taskName = taskName.ifBlank { ticketItemCache[taskId]?.name ?: "Заявка #$taskId" },
                    newStatusId = newStatusId,
                    newStatusName = newStatusName ?: newStatusId?.let { statusesById[it]?.name },
                    comment = trimmedComment,
                    counterValue = cleanCounter,
                    colorCounterValue = cleanColorCounter,
                    geoSnapshot = effectiveGeo,
                    equipmentScan = equipmentScan,
                    photos = stagedPhotos,
                    recordedAtEpochMs = nowEpochMs,
                    recordedAtText = recordedAtText,
                    lastError = toIntraException(t).message,
                    attemptCount = (getOutboxEntry(taskId)?.attemptCount ?: 0) + 1,
                    noAccess = noAccess,
                    customFields = customFields,
                    customFieldFallbackNames = customFieldFallbackNames,
                    numericCustomFieldKeys = numericCustomFieldKeys,
                    extraCustomFieldsCommentLines = extraCustomFieldsCommentLines
                )
                val allUpdated = PendingOutboxLogic.upsert(outboxStorage.loadAll(), entry)
                outboxStorage.saveAll(allUpdated)
                refreshOutboxFlowForUser(session.userId)

                return@withContext Result.success(
                    TicketSaveResult(
                        movedToRepairedTab = false,
                        attachedCount = stagedPhotos.size,
                        statusChanged = newStatusId != null,
                        deferred = true,
                        deferredRecordedAt = recordedAtText
                    )
                )
            }
            Result.failure(toIntraException(t))
        }
    }

    suspend fun syncPendingOutboxNow(): Int = withContext(Dispatchers.IO) {
        val session = credentialsProvider.currentSession() ?: return@withContext 0
        outboxSyncMutex.withLock {
            val userEntries = PendingOutboxLogic.filterForUser(outboxStorage.loadAll(), session.userId)
            if (userEntries.isEmpty()) {
                refreshOutboxFlowForUser(session.userId)
                return@withLock 0
            }

            _isSyncingOutbox.value = true
            var syncedCount = 0
            try {
                for (entry in userEntries) {
                    val livePhotos = entry.photos.mapIndexedNotNull { idx, p ->
                        val f = File(p.filePath)
                        if (!f.exists()) null
                        else PendingPhoto(
                            id = p.id,
                            file = f,
                            nameWithoutExt = buildDeferredPhotoName(
                                taskId = entry.taskId,
                                recordedAtText = entry.recordedAtText,
                                index = idx,
                                documentType = p.documentType
                            ),
                            sizeBytes = f.length(),
                            isEnhanced = p.isEnhanced,
                            isBlurryWarning = p.isBlurryWarning,
                            sharpnessScore = p.sharpnessScore,
                            documentType = p.documentType,
                            createdAtEpochMs = p.createdAtEpochMs
                        )
                    }

                    // If geo address failed to resolve while offline, resolve it now that network is back
                    val resolvedGeo = entry.geoSnapshot?.let { snap ->
                        if (snap.addressResolved) {
                            snap
                        } else {
                            val parsed = runCatching {
                                reverseGeocoderService?.resolveAddress(snap.latitude, snap.longitude)
                            }.getOrNull()
                            if (parsed != null && parsed.fullAddress.isNotBlank()) {
                                snap.copy(
                                    postalCode = parsed.postalCode,
                                    country = parsed.country,
                                    region = parsed.region,
                                    district = parsed.district,
                                    locality = parsed.locality,
                                    street = parsed.street,
                                    houseNumber = parsed.houseNumber,
                                    fullAddress = parsed.fullAddress,
                                    suburb = parsed.suburb,
                                    placeName = parsed.placeName,
                                    geocoderProvider = parsed.providerName,
                                    entrance = parsed.entrance,
                                    addressResolved = true
                                )
                            } else {
                                snap
                            }
                        }
                    }

                    val deferredComment = buildSubmissionComment(
                        userComment = entry.comment,
                        counterValue = entry.counterValue,
                        colorCounterValue = entry.colorCounterValue,
                        photos = livePhotos,
                        geoSnapshot = resolvedGeo,
                        equipmentScan = entry.equipmentScan,
                        noAccess = entry.noAccess,
                        deferredRecordedAtText = entry.recordedAtText
                    )

                    try {
                        uploadPhotosAndPutTask(
                            taskId = entry.taskId,
                            newStatusId = entry.newStatusId,
                            photos = livePhotos,
                            comment = deferredComment,
                            customFields = entry.customFields,
                            customFieldFallbackNames = entry.customFieldFallbackNames,
                            numericCustomFieldKeys = entry.numericCustomFieldKeys,
                            extraCustomFieldsCommentLines = entry.extraCustomFieldsCommentLines,
                            onStageChange = {}
                        )

                        val remaining = PendingOutboxLogic.remove(outboxStorage.loadAll(), entry.taskId, session.userId)
                        outboxStorage.saveAll(remaining)
                        outboxStorage.deleteTaskPhotos(entry.taskId)
                        refreshOutboxFlowForUser(session.userId)
                        val cachedDetailBeforeClear = detailCache.remove(entry.taskId)

                        val movedToRepaired = markLocalRepairedIfNeeded(
                            userId = session.userId,
                            taskId = entry.taskId,
                            newStatusId = entry.newStatusId,
                            newStatusName = entry.newStatusName,
                            fallbackTaskName = entry.taskName,
                            attachedPhotosCount = livePhotos.size,
                            recordedAtText = entry.recordedAtText,
                            cachedDetail = cachedDetailBeforeClear
                        )
                        syncedCount++
                        _outboxSyncedEvents.tryEmit(
                            OutboxSyncNotice(
                                taskId = entry.taskId,
                                movedToRepairedTab = movedToRepaired,
                                recordedAtText = entry.recordedAtText,
                                attachedCount = livePhotos.size
                            )
                        )
                    } catch (t: Throwable) {
                        val httpCode = (t as? IntraHttpException)?.httpCode
                        val errMsg = toIntraException(t).message ?: "Ошибка синхронизации"
                        val updatedEntry = entry.copy(
                            lastError = errMsg,
                            attemptCount = entry.attemptCount + 1
                        )
                        val updatedAll = PendingOutboxLogic.upsert(outboxStorage.loadAll(), updatedEntry)
                        outboxStorage.saveAll(updatedAll)
                        refreshOutboxFlowForUser(session.userId)

                        if (isRecoverableOutboxFailure(t, httpCode)) {
                            // Intra is still unreachable, stop remaining queue items until recovery
                            break
                        }
                    }
                }
            } finally {
                _isSyncingOutbox.value = false
            }
            syncedCount
        }
    }

    private suspend fun uploadPhotosAndPutTask(
        taskId: Int,
        newStatusId: Int?,
        photos: List<PendingPhoto>,
        comment: String,
        customFields: Map<String, String> = emptyMap(),
        customFieldFallbackNames: Map<String, String> = emptyMap(),
        numericCustomFieldKeys: Set<String> = emptySet(),
        extraCustomFieldsCommentLines: List<String> = emptyList(),
        onStageChange: (String) -> Unit
    ) {
        var fileTokens: String? = null
        if (photos.isNotEmpty()) {
            onStageChange("Загрузка фото (${photos.size})...")
            val parts = mutableListOf<MultipartBody.Part>()
            val jpegMediaType = "image/jpeg".toMediaType()

            photos.forEachIndexed { index, photo ->
                val fieldKey = "file$index"
                val requestBody = photo.file.asRequestBody(jpegMediaType)
                parts += MultipartBody.Part.createFormData(
                    fieldKey,
                    "${photo.nameWithoutExt}.jpg",
                    requestBody
                )
                parts += MultipartBody.Part.createFormData(
                    "${fieldKey}Name",
                    photo.nameWithoutExt
                )
            }

            val uploadResp = api.uploadTaskFiles(parts)
            if (!uploadResp.isSuccessful) {
                throw IntraHttpException(
                    uploadResp.code(),
                    "Ошибка загрузки фото: ${parseErrorMessage(uploadResp, stage = "POST api/TaskFile")}"
                )
            }
            val rawUpload = uploadResp.body()?.string().orEmpty()
            val tokens = extractFileTokensFromRaw(rawUpload, json)
            if (tokens.isBlank()) {
                throw IllegalStateException("Сервер не вернул токены загруженных файлов (POST api/TaskFile)")
            }
            fileTokens = tokens
        }

        val trimmedComment = comment.trim().takeIf { it.isNotEmpty() }
        if (newStatusId == null && fileTokens == null && trimmedComment == null && customFields.isEmpty()) {
            throw IllegalArgumentException("Нет изменений для сохранения")
        }

        val retryableServerCodes = setOf(400, 403, 500)
        val fallbackCommentWithCf = buildList {
            if (!trimmedComment.isNullOrBlank()) add(trimmedComment)
            extraCustomFieldsCommentLines.forEach { line ->
                val clean = line.trim()
                if (clean.isNotEmpty() && (trimmedComment == null || !trimmedComment.contains(clean))) {
                    add(clean)
                }
            }
        }.joinToString("\n\n").takeIf { it.isNotEmpty() }

        suspend fun bestEffortPutCustomFieldsOnly() {
            if (customFields.isEmpty()) return
            val cfBodyTyped = buildTaskUpdateJsonObject(
                statusId = null,
                fileTokens = null,
                comment = null,
                customFields = customFields,
                numericFieldKeys = numericCustomFieldKeys
            )
            val r1 = runCatching { api.updateTask(taskId = taskId, body = cfBodyTyped.toJsonRequestBody()) }.getOrNull()
            if (r1?.isSuccessful == true) {
                r1.body()?.close()
                return
            }
            r1?.body()?.close()
            if (customFieldFallbackNames.isNotEmpty()) {
                val swapped = LinkedHashMap(customFields).apply {
                    customFieldFallbackNames.forEach { (k, nameVal) ->
                        if (containsKey(k) && nameVal.isNotBlank()) put(k, nameVal)
                    }
                }
                val cfBodyNames = buildTaskUpdateJsonObject(
                    statusId = null,
                    fileTokens = null,
                    comment = null,
                    customFields = swapped
                )
                runCatching { api.updateTask(taskId = taskId, body = cfBodyNames.toJsonRequestBody()) }.getOrNull()?.body()?.close()
            }
        }

        suspend fun fetchFreshTransitions(excludeStatusId: Int?): List<TaskStatusSimpleViewDto> {
            return runCatching {
                val freshResp = api.getTaskDetail(taskId)
                val body = if (freshResp.isSuccessful) freshResp.body() else null
                if (body != null) {
                    val form = parseTaskForm(body, json)
                    statusesById.putAll(mergeStatusCatalog(statusesById, form.statuses))
                    prioritizeTransitions(
                        enrichToStatuses(form.userTaskRights?.toStatuses.orEmpty(), statusesById)
                            .filter { it.id != excludeStatusId && it.name.isNotBlank() }
                    )
                } else emptyList()
            }.getOrDefault(emptyList())
        }

        suspend fun tryWithWorkflowHops(
            payload: JsonObject,
            stageLabel: String
        ): Triple<Boolean, Int?, String?> {
            val targetIsRepaired = newStatusId != null && isRepairedStatus(
                statusId = newStatusId,
                statusName = statusesById[newStatusId]?.name,
                repairedIds = findRepairedStatusIds(statusesById.values)
            )
            if (!targetIsRepaired) return Triple(false, null, null)

            val triedTransitionIds = mutableSetOf<Int>()
            var currentStatusId = detailCache[taskId]?.statusId
            var transitions = detailCache[taskId]?.availableTransitions.orEmpty()
            if (transitions.isEmpty()) {
                transitions = fetchFreshTransitions(currentStatusId)
            }
            var lastErrCode: Int? = null
            var lastErrMsg: String? = null
            for (hop in 0 until 2) {
                val intermediate = transitions.firstOrNull {
                    it.id != currentStatusId && it.id !in triedTransitionIds && isDirectRepairedEligibleStatus(it.name)
                } ?: transitions.firstOrNull {
                    it.id != currentStatusId && it.id !in triedTransitionIds
                } ?: break
                triedTransitionIds += intermediate.id
                onStageChange("Перевод в «${intermediate.name}»...")
                val stepRes = transitionTicketStatus(taskId = taskId, targetStatusId = intermediate.id)
                if (stepRes.isFailure) break

                onStageChange("Перевод в «Починил»...")
                val retryResp = api.updateTask(taskId = taskId, body = payload.toJsonRequestBody())
                if (retryResp.isSuccessful) {
                    retryResp.body()?.close()
                    return Triple(true, null, null)
                }
                val retryCode = retryResp.code()
                val retryMsg = parseErrorMessage(retryResp, stage = stageLabel, sentKeys = payload.keys)
                Log.w("IntraSave", "Hop retry failed task=$taskId stage=$stageLabel code=$retryCode msg=$retryMsg")
                lastErrCode = retryCode
                lastErrMsg = retryMsg
                if (retryCode !in retryableServerCodes || hop == 1) {
                    return Triple(false, lastErrCode, lastErrMsg)
                }
                currentStatusId = intermediate.id
                transitions = fetchFreshTransitions(intermediate.id)
            }
            return Triple(false, lastErrCode, lastErrMsg)
        }

        suspend fun verifyAndEnsureTargetStatus(targetStatusId: Int) {
            suspend fun fetchActualState(): Triple<Int?, String, List<TaskStatusSimpleViewDto>>? {
                val freshResp = runCatching { api.getTaskDetail(taskId) }.getOrNull() ?: return null
                val body = if (freshResp.isSuccessful) freshResp.body() else null
                if (body == null) return null
                val form = runCatching { parseTaskForm(body, json) }.getOrNull() ?: return null
                statusesById.putAll(mergeStatusCatalog(statusesById, form.statuses))
                val actualId = form.task?.statusId
                val actualName = form.task?.statusName?.takeIf { it.isNotBlank() }
                    ?: actualId?.let { statusesById[it]?.name }
                    ?: ""
                val transitions = prioritizeTransitions(
                    enrichToStatuses(form.userTaskRights?.toStatuses.orEmpty(), statusesById)
                        .filter { it.id != actualId && it.name.isNotBlank() }
                )
                return Triple(actualId, actualName, transitions)
            }

            fun isAtTarget(actualId: Int?, actualName: String): Boolean {
                if (actualId == targetStatusId) return true
                return isRepairedStatus(
                    statusId = actualId,
                    statusName = actualName,
                    repairedIds = findRepairedStatusIds(statusesById.values) + targetStatusId
                )
            }

            val initialCheck = fetchActualState() ?: return
            if (isAtTarget(initialCheck.first, initialCheck.second)) {
                Log.d("IntraSave", "Verified task=$taskId status=${initialCheck.second} (${initialCheck.first})")
                return
            }

            Log.w(
                "IntraSave",
                "Server kept task=$taskId at status=${initialCheck.second} (${initialCheck.first}) instead of $targetStatusId; retrying status-only PUT"
            )
            val needComment = statusesById[targetStatusId]?.isCommentRequired == true
            val statusOnlyPayload = buildTaskUpdateJsonObject(
                statusId = targetStatusId,
                fileTokens = null,
                comment = if (needComment) "Статус обновлён на «Починил»" else null
            )
            onStageChange("Проверка статуса на сервере...")
            val retryStatusResp = runCatching { api.updateTask(taskId = taskId, body = statusOnlyPayload.toJsonRequestBody()) }.getOrNull()
            retryStatusResp?.body()?.close()
            if (retryStatusResp?.isSuccessful == true) {
                val afterStatusRetry = fetchActualState()
                if (afterStatusRetry != null && isAtTarget(afterStatusRetry.first, afterStatusRetry.second)) {
                    Log.d("IntraSave", "Verified task=$taskId after status-only retry")
                    return
                }
            }

            var currentState = fetchActualState() ?: initialCheck
            var transitions = currentState.third
            var curId = currentState.first
            val triedIds = mutableSetOf<Int>()
            for (hop in 0 until 2) {
                if (isAtTarget(currentState.first, currentState.second)) return
                val intermediate = transitions.firstOrNull {
                    it.id != curId && it.id !in triedIds && isDirectRepairedEligibleStatus(it.name)
                } ?: transitions.firstOrNull {
                    it.id != curId && it.id !in triedIds
                } ?: break
                triedIds += intermediate.id
                onStageChange("Перевод в «${intermediate.name}»...")
                val hopStepRes = transitionTicketStatus(taskId = taskId, targetStatusId = intermediate.id)
                if (hopStepRes.isFailure) break
                onStageChange("Перевод в «Починил»...")
                val hopPutResp = runCatching { api.updateTask(taskId = taskId, body = statusOnlyPayload.toJsonRequestBody()) }.getOrNull()
                hopPutResp?.body()?.close()
                currentState = fetchActualState() ?: currentState
                if (isAtTarget(currentState.first, currentState.second)) {
                    Log.d("IntraSave", "Verified task=$taskId after hop ${intermediate.name}")
                    return
                }
                curId = currentState.first
                transitions = currentState.third
            }

            val session = credentialsProvider.currentSession()
            locallyRepairedTaskIds.remove(taskId)
            appCompletedRepairedTickets.remove(taskId)
            if (session != null) saveAppCompletedRepairedDiskCache(session.userId)
            val finalState = fetchActualState() ?: currentState
            if (isAtTarget(finalState.first, finalState.second)) return
            val actualStatusLabel = finalState.second.ifBlank { "ID ${finalState.first ?: "?"}" }
            val availNames = finalState.third.joinToString(", ") { it.name }
            throw IllegalStateException(
                "Данные сохранены, но сервер оставил заявку в статусе «$actualStatusLabel» вместо «Починил»" +
                    if (availNames.isNotEmpty()) ". Доступные переходы: $availNames" else ""
            )
        }

        suspend fun runResilientPut() {
            onStageChange("Сохранение заявки...")
            // Stage 1: Full PUT (typed numeric JSON for int/combo custom fields)
            val stage1Payload = buildTaskUpdateJsonObject(
                statusId = newStatusId,
                fileTokens = fileTokens,
                comment = trimmedComment,
                customFields = customFields,
                numericFieldKeys = numericCustomFieldKeys
            )
            Log.d("IntraSave", "Stage1 PUT task=$taskId keys=${stage1Payload.keys}")
            var putResp = api.updateTask(taskId = taskId, body = stage1Payload.toJsonRequestBody())
            if (putResp.isSuccessful) {
                putResp.body()?.close()
                Log.d("IntraSave", "Stage1 PUT succeeded task=$taskId")
                return
            }
            var lastCode = putResp.code()
            var lastMsg = parseErrorMessage(putResp, stage = "PUT api/task/$taskId", sentKeys = stage1Payload.keys)
            Log.w("IntraSave", "Stage1 PUT failed task=$taskId code=$lastCode msg=$lastMsg")

            // Stage 2: String / combo-name fallback for custom fields on 400/403/500
            if (lastCode in retryableServerCodes && customFields.isNotEmpty()) {
                val fallbackFields = LinkedHashMap(customFields).apply {
                    customFieldFallbackNames.forEach { (k, nameVal) ->
                        if (containsKey(k) && nameVal.isNotBlank()) put(k, nameVal)
                    }
                }
                val stage2Payload = buildTaskUpdateJsonObject(
                    statusId = newStatusId,
                    fileTokens = fileTokens,
                    comment = trimmedComment,
                    customFields = fallbackFields
                )
                if (stage2Payload != stage1Payload) {
                    putResp = api.updateTask(taskId = taskId, body = stage2Payload.toJsonRequestBody())
                    if (putResp.isSuccessful) {
                        putResp.body()?.close()
                        Log.d("IntraSave", "Stage2 PUT succeeded task=$taskId")
                        return
                    }
                    lastCode = putResp.code()
                    lastMsg = parseErrorMessage(putResp, stage = "PUT api/task/$taskId (имена полей)", sentKeys = stage2Payload.keys)
                    Log.w("IntraSave", "Stage2 PUT failed task=$taskId code=$lastCode msg=$lastMsg")
                }
            }

            // Stage 3: Decouple custom fields from core save (preserve warehouse/parts in Comment, then best-effort PUT customFields separately)
            val corePayload = buildTaskUpdateJsonObject(
                statusId = newStatusId,
                fileTokens = fileTokens,
                comment = fallbackCommentWithCf
            )
            if (lastCode in retryableServerCodes && customFields.isNotEmpty() && corePayload.isNotEmpty()) {
                onStageChange("Сохранение основных данных...")
                val coreResp = api.updateTask(taskId = taskId, body = corePayload.toJsonRequestBody())
                if (coreResp.isSuccessful) {
                    coreResp.body()?.close()
                    Log.d("IntraSave", "Stage3 core PUT succeeded task=$taskId; sending CF best-effort")
                    bestEffortPutCustomFieldsOnly()
                    return
                }
                lastCode = coreResp.code()
                lastMsg = parseErrorMessage(coreResp, stage = "PUT api/task/$taskId (без доп. полей)", sentKeys = corePayload.keys)
                Log.w("IntraSave", "Stage3 core PUT failed task=$taskId code=$lastCode msg=$lastMsg")
            }

            // Stage 4: Automatic intermediate workflow transition (e.g. Направлен СИ -> В работе -> Починил)
            if (lastCode in retryableServerCodes && newStatusId != null && corePayload.isNotEmpty()) {
                val (hopOk, hopCode, hopMsg) = tryWithWorkflowHops(corePayload, "PUT api/task/$taskId (переход статуса)")
                if (hopOk) {
                    Log.d("IntraSave", "Stage4 workflow hop succeeded task=$taskId")
                    bestEffortPutCustomFieldsOnly()
                    return
                }
                if (hopCode != null && hopMsg != null) {
                    lastCode = hopCode
                    lastMsg = hopMsg
                }
            }

            // Stage 5: Split FileTokens+Comment from StatusId (avoids .NET AggregateException when attaching files + changing status together)
            if (lastCode in retryableServerCodes && fileTokens != null && newStatusId != null) {
                onStageChange("Прикрепление документов...")
                val attachPayload = buildTaskUpdateJsonObject(
                    statusId = null,
                    fileTokens = fileTokens,
                    comment = fallbackCommentWithCf
                )
                val attachResp = api.updateTask(taskId = taskId, body = attachPayload.toJsonRequestBody())
                if (attachResp.isSuccessful) {
                    attachResp.body()?.close()
                    onStageChange("Обновление статуса...")
                    val statusPayload = buildTaskUpdateJsonObject(
                        statusId = newStatusId,
                        fileTokens = null,
                        comment = null
                    )
                    val statusResp = api.updateTask(taskId = taskId, body = statusPayload.toJsonRequestBody())
                    if (statusResp.isSuccessful) {
                        statusResp.body()?.close()
                        Log.d("IntraSave", "Stage5 split PUT succeeded task=$taskId")
                        bestEffortPutCustomFieldsOnly()
                        return
                    }
                    lastCode = statusResp.code()
                    lastMsg = parseErrorMessage(statusResp, stage = "PUT api/task/$taskId (смена статуса)", sentKeys = statusPayload.keys)
                    Log.w("IntraSave", "Stage5 status PUT failed task=$taskId code=$lastCode msg=$lastMsg")
                    if (lastCode in retryableServerCodes) {
                        val (hopOk2, hopCode2, hopMsg2) = tryWithWorkflowHops(statusPayload, "PUT api/task/$taskId (переход + статус)")
                        if (hopOk2) {
                            bestEffortPutCustomFieldsOnly()
                            return
                        }
                        if (hopCode2 != null && hopMsg2 != null) {
                            lastCode = hopCode2
                            lastMsg = hopMsg2
                        }
                    }
                } else {
                    lastCode = attachResp.code()
                    lastMsg = parseErrorMessage(attachResp, stage = "PUT api/task/$taskId (вложения)", sentKeys = attachPayload.keys)
                    Log.w("IntraSave", "Stage5 attach PUT failed task=$taskId code=$lastCode msg=$lastMsg")
                }
            }

            throw IntraHttpException(lastCode, lastMsg)
        }

        runResilientPut()
        if (newStatusId != null) {
            verifyAndEnsureTargetStatus(newStatusId)
        }
    }

    private fun JsonObject.toJsonRequestBody(): RequestBody =
        encodeTaskUpdateJson(this, json).toRequestBody("application/json; charset=utf-8".toMediaType())

    private fun buildTaskUpdateJsonObject(
        statusId: Int?,
        fileTokens: String?,
        comment: String?,
        customFields: Map<String, String> = emptyMap(),
        numericFieldKeys: Set<String> = emptySet()
    ): JsonObject = Companion.buildTaskUpdateJsonObject(
        statusId = statusId,
        fileTokens = fileTokens,
        comment = comment,
        customFields = customFields,
        numericFieldKeys = numericFieldKeys
    )

    private fun markLocalRepairedIfNeeded(
        userId: Int,
        taskId: Int,
        newStatusId: Int?,
        newStatusName: String? = null,
        fallbackTaskName: String = "",
        attachedPhotosCount: Int = 0,
        recordedAtText: String = "",
        cachedDetail: TicketDetail? = null
    ): Boolean {
        val resolvedName = newStatusId?.let { id ->
            statusesById[id]?.name?.takeIf { it.isNotBlank() }
        } ?: newStatusName
        val statusChangedToRepaired = newStatusId != null &&
            isRepairedStatus(
                statusId = newStatusId,
                statusName = resolvedName,
                repairedIds = findRepairedStatusIds(statusesById.values)
            )
        if (statusChangedToRepaired) {
            locallyRepairedTaskIds.add(taskId)
            repairedHistoryCache.keys
                .filter { it.startsWith("$taskId|") }
                .forEach { repairedHistoryCache[it] = true }

            val effectiveStatusName = resolvedName?.takeIf { it.isNotBlank() } ?: REPAIRED_STATUS_NAME
            val changeDisplay = recordedAtText.ifBlank {
                DateAndTextFormatter.formatLocalDateTime(LocalDateTime.now())
            }
            val baseItem = ticketItemCache[taskId] ?: appCompletedRepairedTickets[taskId]
            val updatedItem = if (baseItem != null) {
                baseItem.copy(
                    statusId = newStatusId,
                    statusName = effectiveStatusName,
                    changedText = changeDisplay,
                    changedRaw = changeDisplay,
                    attachmentCount = baseItem.attachmentCount + attachedPhotosCount,
                    hasHadRepairedStatus = true,
                    isLifetimeChecked = true
                )
            } else if (cachedDetail != null) {
                TicketItem(
                    id = taskId,
                    name = cachedDetail.name,
                    descriptionPreview = cachedDetail.description,
                    statusId = newStatusId,
                    statusName = effectiveStatusName,
                    priorityId = null,
                    priorityName = cachedDetail.priorityName,
                    serviceName = cachedDetail.serviceName,
                    creatorName = cachedDetail.creatorName,
                    createdText = cachedDetail.createdText,
                    changedText = changeDisplay,
                    changedRaw = changeDisplay,
                    deadlineText = cachedDetail.deadlineText,
                    isOverdue = cachedDetail.isOverdue,
                    attachmentCount = cachedDetail.attachments.size + attachedPhotosCount,
                    hasHadRepairedStatus = true,
                    isLifetimeChecked = true,
                    executors = cachedDetail.executors,
                    creatorPhone = cachedDetail.creatorPhone
                )
            } else {
                TicketItem(
                    id = taskId,
                    name = fallbackTaskName.ifBlank { "Заявка #$taskId" },
                    descriptionPreview = "",
                    statusId = newStatusId,
                    statusName = effectiveStatusName,
                    priorityId = null,
                    priorityName = "",
                    serviceName = "",
                    creatorName = "",
                    createdText = changeDisplay,
                    changedText = changeDisplay,
                    changedRaw = changeDisplay,
                    deadlineText = "Без срока",
                    isOverdue = false,
                    attachmentCount = attachedPhotosCount,
                    hasHadRepairedStatus = true,
                    isLifetimeChecked = true
                )
            }
            appCompletedRepairedTickets[taskId] = updatedItem
            ticketItemCache[taskId] = updatedItem
            saveAppCompletedRepairedDiskCache(userId)
        }
        return statusChangedToRepaired
    }

    private fun loadAppCompletedRepairedDiskCache(userId: Int): List<TicketItem> {
        val file = File(context.filesDir, "cache_app_completed_repaired_$userId.json")
        if (!file.exists()) return emptyList()
        return runCatching {
            json.decodeFromString(ListSerializer(TicketItem.serializer()), file.readText(Charsets.UTF_8))
        }.getOrElse { emptyList() }
    }

    private fun saveAppCompletedRepairedDiskCache(userId: Int) {
        val snapshot = appCompletedRepairedTickets.values
            .sortedByDescending { it.id }
            .take(300)
        repoScope.launch {
            runCatching {
                val file = File(context.filesDir, "cache_app_completed_repaired_$userId.json")
                val encoded = json.encodeToString(ListSerializer(TicketItem.serializer()), snapshot)
                file.writeText(encoded, Charsets.UTF_8)
            }
        }
    }

    private fun loadBucketCacheFromDisk(userId: Int): TicketBucketsSnapshot? {
        val file = File(context.filesDir, "cache_buckets_$userId.json")
        if (!file.exists()) return null
        return runCatching {
            json.decodeFromString(TicketBucketsSnapshot.serializer(), file.readText(Charsets.UTF_8))
                .copy(isResolvingHistory = false)
        }.getOrNull()
    }

    private fun saveBucketCacheToDisk(userId: Int, snapshot: TicketBucketsSnapshot) {
        repoScope.launch {
            runCatching {
                val file = File(context.filesDir, "cache_buckets_$userId.json")
                val encoded = json.encodeToString(
                    TicketBucketsSnapshot.serializer(),
                    snapshot.copy(isResolvingHistory = false)
                )
                file.writeText(encoded, Charsets.UTF_8)
            }
        }
    }

    private fun loadTicketListCacheFromDisk(userId: Int): List<TicketItem> {
        val file = File(context.filesDir, "cache_tickets_$userId.json")
        if (!file.exists()) return emptyList()
        return runCatching {
            json.decodeFromString(ListSerializer(TicketItem.serializer()), file.readText(Charsets.UTF_8))
        }.getOrElse { emptyList() }
    }

    private fun saveTicketListCache(userId: Int, items: List<TicketItem>) {
        items.forEach { ticketItemCache[it.id] = it }
        repoScope.launch {
            runCatching {
                val file = File(context.filesDir, "cache_tickets_$userId.json")
                val encoded = json.encodeToString(ListSerializer(TicketItem.serializer()), items)
                file.writeText(encoded, Charsets.UTF_8)
            }
        }
    }

    private fun loadRepairedHistoryDiskCache(userId: Int): Map<String, Boolean> {
        val file = File(context.filesDir, "cache_repaired_history_$userId.json")
        if (!file.exists()) return emptyMap()
        return runCatching {
            json.decodeFromString(
                MapSerializer(String.serializer(), Boolean.serializer()),
                file.readText(Charsets.UTF_8)
            )
        }.getOrElse { emptyMap() }
    }

    private fun saveRepairedHistoryDiskCache(userId: Int) {
        val snapshot = repairedHistoryCache.entries
            .take(2000)
            .associate { it.key to it.value }
        repoScope.launch {
            runCatching {
                val file = File(context.filesDir, "cache_repaired_history_$userId.json")
                val encoded = json.encodeToString(
                    MapSerializer(String.serializer(), Boolean.serializer()),
                    snapshot
                )
                file.writeText(encoded, Charsets.UTF_8)
            }
        }
    }

    suspend fun downloadAttachmentForViewing(attachment: TaskAttachment): Result<Uri> =
        withContext(Dispatchers.IO) {
            try {
                requireAuthenticatedSession()
                val resp = api.downloadTaskFile(attachment.id)
                if (!resp.isSuccessful) {
                    throw IllegalStateException("Не удалось скачать файл: ${parseErrorMessage(resp)}")
                }
                val body = resp.body() ?: throw IllegalStateException("Пустой файл")
                val dir = File(context.cacheDir, "downloads").apply { mkdirs() }
                val safeName = attachment.name.replace(Regex("[^A-Za-zА-Яа-я0-9._-]"), "_")
                    .ifBlank { "file_${attachment.id}" }
                val outFile = File(dir, "${attachment.id}_$safeName")
                body.byteStream().use { input ->
                    FileOutputStream(outFile).use { output ->
                        input.copyTo(output)
                    }
                }
                Result.success(
                    FileProvider.getUriForFile(
                        context,
                        "${context.packageName}.fileprovider",
                        outFile
                    )
                )
            } catch (t: Throwable) {
                Result.failure(toIntraException(t))
            }
        }

    private fun requireAuthenticatedSession(): UserSession {
        return credentialsProvider.currentSession()
            ?: throw IllegalStateException("Требуется авторизация")
    }

    private suspend fun refreshStatusCatalog(forceRefresh: Boolean = false): List<TaskStatusDto> {
        val now = System.currentTimeMillis()
        if (statusesById.isEmpty()) {
            loadDiskStatusCatalog().forEach { statusesById[it.id] = it }
            seedPersistedRepairedHintIntoCatalog()
        }
        if (hasFullStatusCatalog && !forceRefresh && (now - statusesLastLoadedAtMs) < STATUS_CACHE_TTL_MS) {
            return statusesById.values.toList()
        }
        val resp = runCatching { api.getStatusesRaw(isFixed = null) }.getOrElse { err ->
            if (statusesById.isNotEmpty()) return statusesById.values.toList()
            throw err
        }
        if (!resp.isSuccessful) {
            if (statusesById.isNotEmpty()) return statusesById.values.toList()
            throw IllegalStateException(parseErrorMessage(resp))
        }
        val parsed = resp.body()?.let { parseTaskStatusesFlexible(it, json) }.orEmpty()
        if (parsed.isNotEmpty()) {
            statusesById.putAll(mergeStatusCatalog(statusesById, parsed))
            hasFullStatusCatalog = true
            statusesLastLoadedAtMs = now
            persistRepairedHintIfPresent(statusesById.values)
            saveDiskStatusCatalog(statusesById.values.toList())
        }
        return statusesById.values.toList()
    }

    /**
     * Multi-source discovery for "Починил" when partial caches or restricted roles omit it:
     * 1. Already cached catalog or persisted repaired status hint
     * 2. Full /api/taskstatus (supports raw array or wrapped object)
     * 3. /api/taskstatus?IsFixed=true
     * 4. Unfiltered /api/task?ExecutorIds={userId}&include=status (statuses + task items)
     * 5. Unfiltered /api/task?include=status
     * 6. UserTaskRights.ToStatuses probe across up to 2 cached open tickets
     */
    private suspend fun ensureRepairedStatusDiscovered(userId: Int): TaskStatusDto? {
        findCatalogRepairedStatus(statusesById.values)?.let {
            persistRepairedHintIfPresent(listOf(it))
            return it
        }
        seedPersistedRepairedHintIntoCatalog()?.let { return it }

        runCatching { refreshStatusCatalog(forceRefresh = true) }
        findCatalogRepairedStatus(statusesById.values)?.let { return it }

        // Step 3: Query fixed statuses specifically per IntraService API 4.47 (IsFixed=true)
        runCatching {
            val fixedResp = api.getStatusesRaw(isFixed = true)
            if (fixedResp.isSuccessful) {
                fixedResp.body()?.let { raw ->
                    val list = parseTaskStatusesFlexible(raw, json)
                    if (list.isNotEmpty()) {
                        statusesById.putAll(mergeStatusCatalog(statusesById, list))
                        persistRepairedHintIfPresent(statusesById.values)
                        saveDiskStatusCatalog(statusesById.values.toList())
                    }
                }
            }
        }
        findCatalogRepairedStatus(statusesById.values)?.let { return it }

        // Step 4 & 5: Harvest Statuses + Tasks from unfiltered task queries (e.g. historical repaired tickets)
        suspend fun harvestFromTasksQuery(execFilter: String?, size: Int) {
            runCatching {
                val resp = api.getTasks(
                    executorIds = execFilter,
                    statusIds = null,
                    pageSize = size,
                    page = 1
                )
                if (resp.isSuccessful) {
                    val body = resp.body()
                    if (body != null) {
                        val combined = mutableListOf<TaskStatusDto>()
                        combined += body.statuses
                        body.tasks.forEach { t ->
                            val stId = t.statusId
                            val stName = t.statusName?.trim().orEmpty()
                            if (stId != null && stName.isNotEmpty()) {
                                combined += TaskStatusDto(
                                    id = stId,
                                    name = stName,
                                    isFixed = t.statusIsFixed == true ||
                                        stName.contains(REPAIRED_STATUS_KEYWORD, ignoreCase = true),
                                    isFinal = t.statusIsFinal == true
                                )
                            }
                        }
                        if (combined.isNotEmpty()) {
                            statusesById.putAll(mergeStatusCatalog(statusesById, combined))
                            persistRepairedHintIfPresent(statusesById.values)
                            saveDiskStatusCatalog(statusesById.values.toList())
                        }
                    }
                }
            }
        }

        harvestFromTasksQuery(userId.toString(), 100)
        findCatalogRepairedStatus(statusesById.values)?.let { return it }

        harvestFromTasksQuery(null, 50)
        findCatalogRepairedStatus(statusesById.values)?.let { return it }

        // Step 6: Probe up to 2 cached open tickets (preferring "В работе" / "Направлен СИ") for ToStatuses
        val probeTargets = ticketItemCache.values
            .sortedBy { if (isDirectRepairedEligibleStatus(it.statusName) && !it.statusName.equals("Доведена до СП", ignoreCase = true)) 0 else 1 }
            .take(2)
        for (candidate in probeTargets) {
            runCatching {
                val dResp = api.getTaskDetail(candidate.id)
                if (dResp.isSuccessful) {
                    dResp.body()?.let { raw ->
                        val form = parseTaskForm(raw, json)
                        statusesById.putAll(mergeStatusCatalog(statusesById, form.statuses))
                        form.userTaskRights?.toStatuses?.let { toList ->
                            val harvested = toList.filter { it.name.isNotBlank() }.map {
                                TaskStatusDto(id = it.id, name = it.name, isExternal = it.isExternal, isConcurrence = it.isConcurrence)
                            }
                            statusesById.putAll(mergeStatusCatalog(statusesById, harvested))
                        }
                        persistRepairedHintIfPresent(statusesById.values)
                        saveDiskStatusCatalog(statusesById.values.toList())
                    }
                }
            }
            findCatalogRepairedStatus(statusesById.values)?.let { return it }
        }
        return loadPersistedRepairedHint()
    }

    private fun persistRepairedHintIfPresent(statuses: Iterable<TaskStatusDto>) {
        val repaired = findCatalogRepairedStatus(statuses) ?: return
        runCatching {
            perfPrefs.edit()
                .putInt(KEY_REPAIRED_STATUS_ID, repaired.id)
                .putString(KEY_REPAIRED_STATUS_NAME, repaired.name)
                .putBoolean(KEY_REPAIRED_COMMENT_REQUIRED, repaired.isCommentRequired)
                .apply()
        }
    }

    private fun loadPersistedRepairedHint(): TaskStatusDto? {
        val id = perfPrefs.getInt(KEY_REPAIRED_STATUS_ID, -1)
        if (id <= 0) return null
        val name = perfPrefs.getString(KEY_REPAIRED_STATUS_NAME, null)?.takeIf { it.isNotBlank() }
            ?: REPAIRED_STATUS_NAME
        val commentReq = perfPrefs.getBoolean(KEY_REPAIRED_COMMENT_REQUIRED, false)
        return TaskStatusDto(id = id, name = name, isCommentRequired = commentReq)
    }

    private fun seedPersistedRepairedHintIntoCatalog(): TaskStatusDto? {
        findCatalogRepairedStatus(statusesById.values)?.let { return it }
        val hint = loadPersistedRepairedHint() ?: return null
        statusesById.putIfAbsent(hint.id, hint)
        return statusesById[hint.id] ?: hint
    }

    private fun loadDiskStatusCatalog(): List<TaskStatusDto> {
        val file = File(context.filesDir, "cache_statuses.json")
        if (!file.exists()) return emptyList()
        return runCatching {
            json.decodeFromString(ListSerializer(TaskStatusDto.serializer()), file.readText(Charsets.UTF_8))
        }.getOrElse { emptyList() }
    }

    private fun saveDiskStatusCatalog(list: List<TaskStatusDto>) {
        runCatching {
            val file = File(context.filesDir, "cache_statuses.json")
            file.writeText(json.encodeToString(ListSerializer(TaskStatusDto.serializer()), list), Charsets.UTF_8)
        }
    }

    private suspend fun checkTaskHadRepairedInLifetime(
        taskId: Int,
        repairedIds: Set<Int>
    ): Boolean? {
        return runCatching {
            var page = 1
            var pageCount = 1
            while (page <= pageCount && page <= 5) {
                val resp = api.getTaskLifetime(
                    taskId = taskId,
                    include = if (repairedIds.isEmpty()) "status" else null,
                    pageSize = 200,
                    page = page
                )
                if (!resp.isSuccessful) return null
                val body = resp.body() ?: return false
                body.statuses.forEach { statusesById[it.id] = it }
                val updatedRepairedIds = repairedIds + findRepairedStatusIds(body.statuses)
                val hit = body.taskLifetimes.any { ev ->
                    val evStatusId = extractLifetimeStatusId(ev)
                    val stName = evStatusId?.let { statusesById[it]?.name }
                    isRepairedStatus(evStatusId, stName, updatedRepairedIds)
                }
                if (hit) return true
                pageCount = body.paginator?.pageCount?.coerceAtLeast(1) ?: 1
                if (body.taskLifetimes.isEmpty()) break
                page++
            }
            false
        }.getOrNull()
    }

    private fun toIntraException(t: Throwable): IntraNetworkException {
        if (t is VpnBlockedConnectionException) {
            return IntraNetworkException(
                message = t.message ?: "Сервер недоступен через активный VPN",
                isVpnBlocked = true,
                cause = t
            )
        }
        val msg = when (t) {
            is UnknownHostException ->
                "Не удалось подключиться к серверу intra.lantaservice.com. Проверьте интернет-соединение"
            is SocketTimeoutException ->
                "Превышено время ожидания ответа от сервера intra.lantaservice.com"
            is ConnectException ->
                "Сервер intra.lantaservice.com временно недоступен"
            is SSLException ->
                formatSslExceptionMessage(t)
            else -> t.message?.takeIf { it.isNotBlank() } ?: "Ошибка сети"
        }
        return IntraNetworkException(message = msg, isVpnBlocked = false, cause = t)
    }

    private fun parseErrorMessage(
        response: Response<*>,
        stage: String? = null,
        sentKeys: Collection<String> = emptyList()
    ): String {
        val code = response.code()
        val errorText = runCatching { response.errorBody()?.string() }.getOrNull().orEmpty()
        return formatDetailedApiError(
            code = code,
            rawBody = errorText,
            stage = stage,
            sentKeys = sentKeys,
            json = json
        )
    }

    companion object {
        const val REPAIRED_STATUS_NAME = "Починил"
        const val REPAIRED_STATUS_KEYWORD = "починил"

        val ALLOWED_LIST_STATUS_NAMES = setOf(
            "доведена до сп",
            "направлен си",
            "в работе",
            "эскалация исполнителю"
        )

        val DIRECT_REPAIRED_ELIGIBLE_STATUS_NAMES = setOf(
            "доведена до сп",
            "направлен си",
            "в работе",
            "эскалация исполнителю",
            "требуется документ",
            "требуются документы"
        )

        private val whitespaceRegex = Regex("\\s+")
        private const val STATUS_CACHE_TTL_MS = 15L * 60L * 1000L
        private const val KEY_REPAIRED_STATUS_ID = "repaired_status_id_hint"
        private const val KEY_REPAIRED_STATUS_NAME = "repaired_status_name_hint"
        private const val KEY_REPAIRED_COMMENT_REQUIRED = "repaired_status_comment_req_hint"

        fun findCatalogRepairedStatus(statuses: Iterable<TaskStatusDto>): TaskStatusDto? {
            val all = statuses.toList()
            return all.firstOrNull {
                it.name.trim().equals(REPAIRED_STATUS_NAME, ignoreCase = true)
            } ?: all.firstOrNull {
                it.name.contains(REPAIRED_STATUS_KEYWORD, ignoreCase = true)
            }
        }

        fun mergeStatusCatalog(
            existing: Map<Int, TaskStatusDto>,
            incoming: Iterable<TaskStatusDto>
        ): Map<Int, TaskStatusDto> {
            val merged = LinkedHashMap<Int, TaskStatusDto>(existing)
            for (st in incoming) {
                val prev = merged[st.id]
                if (prev == null) {
                    merged[st.id] = st
                } else {
                    merged[st.id] = prev.copy(
                        name = st.name.takeIf { it.isNotBlank() } ?: prev.name,
                        description = st.description ?: prev.description,
                        image16Url = st.image16Url ?: prev.image16Url,
                        image24Url = st.image24Url ?: prev.image24Url,
                        isInitial = prev.isInitial || st.isInitial,
                        isCommentRequired = prev.isCommentRequired || st.isCommentRequired,
                        isFinal = prev.isFinal || st.isFinal,
                        isFixed = prev.isFixed || st.isFixed,
                        isDeadlineAccountingPaused = prev.isDeadlineAccountingPaused || st.isDeadlineAccountingPaused,
                        isConcurrence = prev.isConcurrence || st.isConcurrence,
                        isExternal = prev.isExternal || st.isExternal
                    )
                }
            }
            return merged
        }

        fun parseTaskStatusesFlexible(raw: JsonElement, json: Json): List<TaskStatusDto> {
            val arrayEl = when (raw) {
                is JsonArray -> raw
                is JsonObject -> {
                    val containerKey = listOf("TaskStatuses", "Statuses", "Items", "Data")
                        .firstNotNullOfOrNull { target ->
                            raw.entries.firstOrNull { it.key.equals(target, ignoreCase = true) }?.value as? JsonArray
                        }
                    containerKey
                }
                else -> null
            } ?: return emptyList()

            return arrayEl.mapNotNull { item ->
                runCatching { json.decodeFromJsonElement(TaskStatusDto.serializer(), item) }.getOrNull()
            }
        }

        fun normalizeStatusKey(statusName: String?): String {
            return statusName
                ?.trim()
                ?.replace(whitespaceRegex, " ")
                ?.lowercase()
                .orEmpty()
        }

        fun isAllowedListStatusName(statusName: String?): Boolean {
            return normalizeStatusKey(statusName) in ALLOWED_LIST_STATUS_NAMES
        }

        fun isDirectRepairedEligibleStatus(statusName: String?): Boolean {
            return normalizeStatusKey(statusName) in DIRECT_REPAIRED_ELIGIBLE_STATUS_NAMES
        }

        fun prioritizeTransitions(
            transitions: List<TaskStatusSimpleViewDto>
        ): List<TaskStatusSimpleViewDto> {
            return transitions.sortedBy { st ->
                when (normalizeStatusKey(st.name)) {
                    "в работе" -> 0
                    "направлен си" -> 1
                    else -> 2
                }
            }
        }

        fun findAllowedListStatusIds(statuses: Iterable<TaskStatusDto>): Set<Int> {
            return statuses
                .filter { isAllowedListStatusName(it.name) }
                .map { it.id }
                .toSet()
        }

        fun isRejectedStatusName(statusName: String?): Boolean {
            val key = normalizeStatusKey(statusName)
            return key.contains("отклон") || key.contains("отмен")
        }

        fun findDocumentRequiredStatusIds(statuses: Iterable<TaskStatusDto>): Set<Int> {
            return statuses
                .filter { st -> normalizeStatusKey(st.name).contains("документ") }
                .map { it.id }
                .toSet()
        }

        fun findClosedStatusIds(statuses: Iterable<TaskStatusDto>): Set<Int> {
            return statuses
                .filter { st ->
                    val key = normalizeStatusKey(st.name)
                    (st.isFinal || key.contains("закрыт")) && !isRejectedStatusName(st.name)
                }
                .map { it.id }
                .toSet()
        }

        fun findRejectedStatusIds(statuses: Iterable<TaskStatusDto>): Set<Int> {
            return statuses
                .filter { isRejectedStatusName(it.name) }
                .map { it.id }
                .toSet()
        }

        fun mergeActiveWithAppCompletedRepaired(
            activeItems: List<TicketItem>,
            appCompletedItems: Collection<TicketItem>
        ): List<TicketItem> {
            val completedById = appCompletedItems.associateBy { it.id }
            val merged = LinkedHashMap<Int, TicketItem>(activeItems.size + appCompletedItems.size)
            for (item in activeItems) {
                val upgraded = if (completedById.containsKey(item.id)) {
                    item.copy(hasHadRepairedStatus = true, isLifetimeChecked = true)
                } else {
                    item
                }
                merged[item.id] = upgraded
            }
            for (completed in appCompletedItems.sortedByDescending { it.id }) {
                if (!merged.containsKey(completed.id)) {
                    merged[completed.id] = completed.copy(
                        hasHadRepairedStatus = true,
                        isLifetimeChecked = true
                    )
                }
            }
            return merged.values.toList()
        }

        fun buildTaskUpdateJsonObject(
            statusId: Int?,
            fileTokens: String?,
            comment: String?,
            customFields: Map<String, String> = emptyMap(),
            numericFieldKeys: Set<String> = emptySet()
        ): JsonObject = buildJsonObject {
            if (statusId != null) put("StatusId", statusId)
            if (!fileTokens.isNullOrBlank()) put("FileTokens", fileTokens)
            if (!comment.isNullOrBlank()) put("Comment", comment)
            customFields.forEach { (k, v) ->
                if (k.isNotBlank() && v.isNotBlank()) {
                    val asLong = if (k in numericFieldKeys) v.trim().toLongOrNull() else null
                    if (asLong != null) {
                        put(k, asLong)
                    } else {
                        put(k, v)
                    }
                }
            }
        }

        fun encodeTaskUpdateJson(
            payload: JsonObject,
            json: Json = Json { ignoreUnknownKeys = true; isLenient = true; explicitNulls = false }
        ): String = json.encodeToString(JsonObject.serializer(), payload)

        fun formatDetailedApiError(
            code: Int,
            rawBody: String?,
            stage: String? = null,
            sentKeys: Collection<String> = emptyList(),
            json: Json = Json { ignoreUnknownKeys = true; isLenient = true }
        ): String {
            val parts = LinkedHashSet<String>()
            val bodyTrimmed = rawBody?.trim().orEmpty()

            fun collectFromJson(el: JsonElement?, depth: Int) {
                if (el == null || depth > 5) return
                when (el) {
                    is JsonPrimitive -> {
                        if (el !is JsonNull) {
                            val s = el.content.trim()
                            if (s.isNotEmpty() && !s.equals("null", ignoreCase = true)) {
                                parts += s
                            }
                        }
                    }
                    is JsonArray -> {
                        el.forEach { collectFromJson(it, depth + 1) }
                    }
                    is JsonObject -> {
                        val priorityKeys = listOf(
                            "Message", "message",
                            "MessageDetail", "messageDetail",
                            "ExceptionMessage", "exceptionMessage",
                            "Detail", "detail",
                            "Title", "title",
                            "Error", "error",
                            "ErrorDescription", "error_description"
                        )
                        for (k in priorityKeys) {
                            val v = el[k]
                            if (v is JsonPrimitive && v !is JsonNull) {
                                val s = v.content.trim()
                                if (s.isNotEmpty() && !s.equals("null", ignoreCase = true)) {
                                    parts += s
                                }
                            }
                        }
                        val msObj = (el["ModelState"] ?: el["modelState"]) as? JsonObject
                        msObj?.entries?.forEach { (field, fieldVal) ->
                            val fieldMsgs = mutableListOf<String>()
                            when (fieldVal) {
                                is JsonArray -> fieldVal.forEach { item ->
                                    (item as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content?.trim()
                                        ?.takeIf { it.isNotEmpty() }?.let { fieldMsgs += it }
                                }
                                is JsonPrimitive -> if (fieldVal !is JsonNull) {
                                    fieldVal.content.trim().takeIf { it.isNotEmpty() }?.let { fieldMsgs += it }
                                }
                                else -> {}
                            }
                            if (fieldMsgs.isNotEmpty()) {
                                val cleanField = field.removePrefix("model.").trim()
                                parts += if (cleanField.isNotEmpty()) {
                                    "$cleanField: ${fieldMsgs.joinToString("; ")}"
                                } else {
                                    fieldMsgs.joinToString("; ")
                                }
                            }
                        }
                        val errsEl = el["Errors"] ?: el["errors"]
                        if (errsEl != null) collectFromJson(errsEl, depth + 1)

                        val innerArr = (el["InnerExceptions"] ?: el["innerExceptions"]) as? JsonArray
                        innerArr?.forEach { collectFromJson(it, depth + 1) }

                        val innerObj = el["InnerException"] ?: el["innerException"]
                        if (innerObj != null) collectFromJson(innerObj, depth + 1)
                    }
                }
            }

            if (bodyTrimmed.isNotEmpty()) {
                val parsed = runCatching { json.parseToJsonElement(bodyTrimmed) }.getOrNull()
                if (parsed != null) {
                    collectFromJson(parsed, 0)
                } else {
                    val plain = DateAndTextFormatter.cleanHtmlText(bodyTrimmed).take(280).trim()
                    if (plain.isNotEmpty()) parts += plain
                }
            }

            val baseFallback = when (code) {
                401 -> "Сессия истекла. Выполните вход повторно"
                403 -> "Недостаточно прав для выполнения операции"
                404 -> "Объект не найден на сервере"
                409 -> "Заявка была изменена другим пользователем"
                else -> "Ошибка сервера"
            }

            val bodySummary = if (parts.isNotEmpty()) {
                parts.joinToString(" | ")
            } else {
                baseFallback
            }

            val contextBits = buildList {
                if (!stage.isNullOrBlank()) add(stage.trim())
                if (sentKeys.isNotEmpty()) add("поля: ${sentKeys.joinToString(", ")}")
            }
            val ctxSuffix = if (contextBits.isNotEmpty()) " [${contextBits.joinToString(" | ")}]" else ""
            return "HTTP $code: $bodySummary$ctxSuffix"
        }

        fun isRecoverableOutboxFailure(t: Throwable, httpCode: Int? = (t as? IntraHttpException)?.httpCode): Boolean {
            if (httpCode != null) {
                return httpCode in setOf(408, 429, 502, 503, 504)
            }
            return t is IOException ||
                t is IntraNetworkException ||
                t.cause is IOException
        }

        fun buildDeferredComment(userComment: String, recordedAtText: String): String {
            val clean = userComment.trim()
            val marker = "[Отложенная отправка: попытка от $recordedAtText]"
            if (clean.contains(marker)) return clean
            return if (clean.isEmpty()) marker else "$clean\n\n$marker"
        }

        fun buildSubmissionComment(
            userComment: String,
            counterValue: String = "",
            colorCounterValue: String = "",
            photos: List<PendingPhoto> = emptyList(),
            geoSnapshot: GeoAddressSnapshot? = null,
            equipmentScan: EquipmentScanResult? = null,
            noAccess: Boolean = false,
            deferredRecordedAtText: String? = null
        ): String {
            val sections = mutableListOf<String>()
            val cleanUser = userComment.trim()
            if (cleanUser.isNotEmpty()) {
                sections += cleanUser
            }

            if (noAccess && !cleanUser.contains("нет доступа", ignoreCase = true)) {
                sections += "Примечание: Нет доступа к оборудованию (тест-лист и счётчик не приложены)"
            }

            val cleanCounter = TaskSaveValidator.normalizeCounterDigits(counterValue)
            val cleanColorCounter = TaskSaveValidator.normalizeCounterDigits(colorCounterValue)
            if (cleanCounter.isNotEmpty() && cleanColorCounter.isNotEmpty()) {
                val lines = buildList {
                    if (!cleanUser.contains("Счётчик копий (чёрно-белый):") && !cleanUser.contains("Счётчик копий (АВР):")) {
                        add("Счётчик копий (чёрно-белый): ${AvrCounterParser.formatCounterDisplay(cleanCounter)}")
                    }
                    if (!cleanUser.contains("Счётчик копий (цветной):")) {
                        add("Счётчик копий (цветной): ${AvrCounterParser.formatCounterDisplay(cleanColorCounter)}")
                    }
                }
                if (lines.isNotEmpty()) sections += lines.joinToString("\n")
            } else if (cleanCounter.isNotEmpty() && !cleanUser.contains("Счётчик копий (АВР):")) {
                sections += "Счётчик копий (АВР): ${AvrCounterParser.formatCounterDisplay(cleanCounter)}"
            } else if (cleanColorCounter.isNotEmpty() && !cleanUser.contains("Счётчик копий (цветной):")) {
                sections += "Счётчик копий (цветной): ${AvrCounterParser.formatCounterDisplay(cleanColorCounter)}"
            }

            if (equipmentScan != null &&
                equipmentScan.modelName.isBlank() &&
                equipmentScan.inventoryNumber.isBlank() &&
                equipmentScan.serialNumber.isNotBlank() &&
                !cleanUser.contains("Серийный номер (АВР):")
            ) {
                val notePart = if (equipmentScan.matchNote.isNotBlank() && equipmentScan.matchesTicket != null) {
                    " (${equipmentScan.matchNote})"
                } else {
                    ""
                }
                sections += "Серийный номер (АВР): ${equipmentScan.serialNumber}$notePart"
            }

            if (photos.isNotEmpty() && !cleanUser.contains("Документы:")) {
                val avrCount = photos.count { it.documentType == PhotoDocumentType.AVR }
                val testCount = photos.count { it.documentType == PhotoDocumentType.TEST_LIST }
                val cfgCount = photos.count { it.documentType == PhotoDocumentType.CONFIG_LIST }
                val parts = buildList {
                    if (avrCount > 0) add("АВР ($avrCount)")
                    if (testCount > 0) add("Тест-лист ($testCount)")
                    if (cfgCount > 0) add("Лист конфигурации ($cfgCount)")
                }
                if (parts.isNotEmpty()) {
                    sections += "Документы: ${parts.joinToString(", ")}"
                }
            }

            if (equipmentScan != null &&
                (equipmentScan.modelName.isNotBlank() || equipmentScan.inventoryNumber.isNotBlank()) &&
                !cleanUser.contains("Оборудование:")
            ) {
                val equipSummary = equipmentScan.formatSummaryForComment()
                if (equipSummary.isNotBlank()) {
                    sections += "Оборудование: $equipSummary"
                }
            }

            if (geoSnapshot != null && !cleanUser.contains("Геолокация:")) {
                sections += geoSnapshot.formatSummaryForComment()
            }

            val baseText = sections.joinToString("\n\n")
            return if (!deferredRecordedAtText.isNullOrBlank()) {
                buildDeferredComment(baseText, deferredRecordedAtText)
            } else {
                baseText
            }
        }

        fun buildDeferredPhotoName(
            taskId: Int,
            recordedAtText: String,
            index: Int,
            documentType: PhotoDocumentType? = null
        ): String {
            val compactStamp = recordedAtText
                .replace(".", "")
                .replace(":", "")
                .replace(" ", "_")
                .replace(Regex("[^A-Za-z0-9_-]"), "")
                .ifBlank { "queued" }
            val prefix = if (documentType != null) "${documentType.filePrefix}_" else ""
            return "${prefix}task${taskId}_${compactStamp}_${index + 1}"
        }

        fun extractEmailLocalPart(input: String): String? {
            val atIdx = input.indexOf('@')
            if (atIdx <= 0) return null
            return input.substring(0, atIdx).trim().takeIf { it.isNotEmpty() }
        }

        fun findRepairedStatusIds(statuses: Iterable<TaskStatusDto>): Set<Int> {
            val all = statuses.toList()
            val exact = all.filter { it.name.trim().equals(REPAIRED_STATUS_NAME, ignoreCase = true) }
            if (exact.isNotEmpty()) return exact.map { it.id }.toSet()
            return all.filter { it.name.contains(REPAIRED_STATUS_KEYWORD, ignoreCase = true) }
                .map { it.id }
                .toSet()
        }

        fun enrichToStatuses(
            toStatuses: List<TaskStatusSimpleViewDto>,
            statusesById: Map<Int, TaskStatusDto>
        ): List<TaskStatusSimpleViewDto> {
            return toStatuses.map { item ->
                if (item.name.isNotBlank()) {
                    item
                } else {
                    val resolvedName = statusesById[item.id]?.name?.trim().orEmpty()
                    if (resolvedName.isNotEmpty()) item.copy(name = resolvedName) else item
                }
            }
        }

        fun findBestRepairedTarget(toStatuses: List<TaskStatusSimpleViewDto>): TaskStatusSimpleViewDto? {
            return toStatuses.firstOrNull {
                it.name.trim().equals(REPAIRED_STATUS_NAME, ignoreCase = true)
            } ?: toStatuses.firstOrNull {
                it.name.contains(REPAIRED_STATUS_KEYWORD, ignoreCase = true)
            }
        }

        fun isRepairedStatus(
            statusId: Int?,
            statusName: String?,
            repairedIds: Set<Int>
        ): Boolean {
            if (statusId != null && statusId in repairedIds) return true
            val normalized = statusName?.trim().orEmpty()
            return normalized.equals(REPAIRED_STATUS_NAME, ignoreCase = true) ||
                normalized.contains(REPAIRED_STATUS_KEYWORD, ignoreCase = true)
        }

        fun parseTaskForm(raw: JsonElement, json: Json): TaskFormDto {
            return if (raw is JsonObject && raw.containsKey("Task")) {
                json.decodeFromJsonElement(TaskFormDto.serializer(), raw)
            } else {
                val singleTask = json.decodeFromJsonElement(TaskSummaryDto.serializer(), raw)
                TaskFormDto(task = singleTask)
            }
        }

        fun extractRawTaskAddress(raw: JsonElement): String? {
            val taskObj = (raw as? JsonObject)?.let { root ->
                (root["Task"] as? JsonObject) ?: root
            } ?: return null

            val directKeys = setOf(
                "address", "objectaddress", "clientaddress", "siteaddress",
                "workplaceaddress", "deliveryaddress", "location", "адрес"
            )
            for ((key, value) in taskObj.entries) {
                if (key.lowercase() in directKeys) {
                    val text = (value as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
                    if (!text.isNullOrBlank() && !text.equals("null", ignoreCase = true)) {
                        return DateAndTextFormatter.cleanHtmlText(text)
                    }
                }
            }
            val arrayKeys = setOf("fieldvalues", "customfields", "attributes", "fields")
            for ((key, value) in taskObj.entries) {
                if (key.lowercase() !in arrayKeys) continue
                val arr = value as? kotlinx.serialization.json.JsonArray ?: continue
                for (el in arr) {
                    val obj = el as? JsonObject ?: continue
                    val fieldName = (
                        obj.stringField("FieldName")
                            ?: obj.stringField("Name")
                            ?: obj.stringField("Title")
                            ?: obj.stringField("Caption")
                        ).orEmpty().lowercase()
                    if (fieldName.contains("адрес") || fieldName.contains("address")) {
                        val fieldVal = (
                            obj.stringField("Value")
                                ?: obj.stringField("StringValue")
                                ?: obj.stringField("Text")
                                ?: obj.stringField("DisplayValue")
                            )?.trim()
                        if (!fieldVal.isNullOrBlank()) {
                            return DateAndTextFormatter.cleanHtmlText(fieldVal)
                        }
                    }
                }
            }
            return null
        }

        private val skippedLifetimeKeys = setOf(
            "id", "taskid", "editorid", "date", "ispublic", "issystem", "sendnotification",
            "mailid", "workflowid", "tasktypeid", "parentid", "fileids", "filenames",
            "addedfileids", "removedfileids", "addedfiles", "removedfiles", "files",
            "editor", "editorname", "statusid", "status", "statusname", "comments", "comment"
        )

        fun extractLifetimeStatusId(obj: JsonObject): Int? {
            return obj.intField("StatusId")
        }

        fun parseLifetimeEvent(
            obj: JsonObject,
            statusesById: Map<Int, TaskStatusDto> = emptyMap(),
            prioritiesById: Map<Int, TaskPriorityDto> = emptyMap(),
            servicesById: Map<Int, String> = emptyMap()
        ): TicketLifetimeEvent {
            val statusId = obj.intField("StatusId")
            val explicitStatus = obj.stringField("StatusName") ?: obj.stringField("Status")
            val statusName = explicitStatus?.takeIf { it.isNotBlank() }
                ?: statusId?.let { statusesById[it]?.name }
                ?: statusId?.let { "ID $it" }
                ?: ""

            val dateText = DateAndTextFormatter.formatIntraDate(obj.stringField("Date"))
            val editorName = obj.stringField("Editor")
                ?: obj.stringField("EditorName")
                ?: "Система"
            val comment = DateAndTextFormatter.cleanHtmlText(
                obj.stringField("Comments") ?: obj.stringField("Comment")
            )
            val isPublic = obj.boolField("IsPublic")

            val addedFiles = DateAndTextFormatter.parseLifetimeFileNames(obj.stringField("AddedFiles"))
            val removedFiles = DateAndTextFormatter.parseLifetimeFileNames(obj.stringField("RemovedFiles"))
            val allFiles = DateAndTextFormatter.parseLifetimeFileNames(obj.stringField("Files"))

            val changes = mutableListOf<String>()
            val executors = obj.stringField("Executors")
            if (!executors.isNullOrBlank()) {
                changes += "Исполнители: $executors"
            }
            val execGroup = obj.stringField("ExecutorsGroup") ?: obj.stringField("ExecutorGroup")
            if (!execGroup.isNullOrBlank()) {
                changes += "Группа исполнителей: $execGroup"
            }
            val creator = obj.stringField("Creator")
            if (!creator.isNullOrBlank()) {
                changes += "Заявитель: $creator"
            }
            val participants = obj.stringField("Participants") ?: obj.stringField("Observers")
            if (!participants.isNullOrBlank()) {
                changes += "Наблюдатели: $participants"
            }
            val priorityId = obj.intField("PriorityId")
            val priorityText = obj.stringField("Priority")
                ?: priorityId?.let { prioritiesById[it]?.name ?: "ID $it" }
            if (!priorityText.isNullOrBlank()) {
                changes += "Приоритет: $priorityText"
            }
            val serviceId = obj.intField("ServiceId")
            val serviceText = obj.stringField("Service")
                ?: serviceId?.let { servicesById[it] ?: "ID $it" }
            if (!serviceText.isNullOrBlank()) {
                changes += "Сервис: $serviceText"
            }
            val stage = obj.stringField("ServiceStage")
            if (!stage.isNullOrBlank()) {
                changes += "Этап сервиса: $stage"
            }
            val categories = obj.stringField("Categories")
            if (!categories.isNullOrBlank()) {
                changes += "Категории: $categories"
            }
            val assets = obj.stringField("Assets")
            if (!assets.isNullOrBlank()) {
                changes += "Активы: $assets"
            }
            val coordinators = obj.stringField("Coordinators")
            if (!coordinators.isNullOrBlank()) {
                changes += "Согласующие: $coordinators"
            }
            val title = obj.stringField("Name")
            if (!title.isNullOrBlank()) {
                changes += "Название: $title"
            }
            val desc = DateAndTextFormatter.cleanHtmlText(obj.stringField("Description"))
            if (desc.isNotBlank()) {
                changes += "Описание: $desc"
            }
            val deadlineRaw = obj.stringField("Deadline")
            if (!deadlineRaw.isNullOrBlank()) {
                changes += "Срок: ${DateAndTextFormatter.formatIntraDate(deadlineRaw)}"
            }
            val reactionRaw = obj.stringField("ReactionDate") ?: obj.stringField("ReactionDateFact")
            if (!reactionRaw.isNullOrBlank()) {
                changes += "Срок реакции: ${DateAndTextFormatter.formatIntraDate(reactionRaw)}"
            }
            val resolutionRaw = obj.stringField("ResolutionDateFact")
            if (!resolutionRaw.isNullOrBlank()) {
                changes += "Факт. выполнение: ${DateAndTextFormatter.formatIntraDate(resolutionRaw)}"
            }
            val completion = obj.stringField("CompletionStatus")
            if (!completion.isNullOrBlank()) {
                changes += "Итог выполнения: $completion"
            }
            val eval = obj.stringField("Evaluation") ?: obj.intField("EvaluationId")?.let { "ID $it" }
            if (!eval.isNullOrBlank()) {
                changes += "Оценка: $eval"
            }

            if (addedFiles.isEmpty() && removedFiles.isEmpty() && allFiles.isNotEmpty()) {
                changes += "Файлы в заявке: ${allFiles.joinToString(", ")}"
            }

            val handledKeys = setOf(
                "executors", "executorsgroup", "executorgroup", "creator", "participants", "observers",
                "priorityid", "priority", "serviceid", "service", "servicestage", "categories",
                "assets", "coordinators", "name", "description", "deadline", "reactiondate",
                "reactiondatefact", "resolutiondatefact", "completionstatus", "evaluation", "evaluationid"
            )
            obj.entries.forEach { (key, value) ->
                val lowerKey = key.lowercase()
                if (lowerKey in skippedLifetimeKeys || lowerKey in handledKeys) return@forEach
                val prim = value as? JsonPrimitive ?: return@forEach
                if (prim is JsonNull) return@forEach
                val text = DateAndTextFormatter.cleanHtmlText(prim.content)
                if (text.isNotBlank()) {
                    changes += "$key: $text"
                }
            }

            if (statusName.isBlank() && comment.isBlank() && addedFiles.isEmpty() && removedFiles.isEmpty() && changes.isEmpty()) {
                changes += "Обновление заявки"
            }

            return TicketLifetimeEvent(
                dateText = dateText,
                editorName = editorName,
                statusId = statusId,
                statusName = statusName,
                comment = comment,
                isPublic = isPublic,
                addedFiles = addedFiles,
                removedFiles = removedFiles,
                changes = changes
            )
        }

        private fun JsonObject.stringField(key: String): String? {
            val el = this[key] ?: entries.firstOrNull { it.key.equals(key, ignoreCase = true) }?.value
            val prim = el as? JsonPrimitive ?: return null
            if (prim is JsonNull) return null
            return prim.content.trim().takeIf { it.isNotEmpty() }
        }

        private fun JsonObject.intField(key: String): Int? {
            val el = this[key] ?: entries.firstOrNull { it.key.equals(key, ignoreCase = true) }?.value
            val prim = el as? JsonPrimitive ?: return null
            if (prim is JsonNull) return null
            return prim.intOrNull ?: prim.content.trim().toIntOrNull()
        }

        private fun JsonObject.boolField(key: String): Boolean? {
            val el = this[key] ?: entries.firstOrNull { it.key.equals(key, ignoreCase = true) }?.value
            val prim = el as? JsonPrimitive ?: return null
            if (prim is JsonNull) return null
            return prim.booleanOrNull
        }

        private fun lifetimeCacheKey(taskId: Int, changed: String?): String {
            return "$taskId|${changed.orEmpty()}"
        }

        /**
         * Maps an SSL/TLS exception and its cause chain to an actionable Russian message
         * (date validity, untrusted CA root, hostname mismatch, or mid-handshake reset).
         */
        fun formatSslExceptionMessage(t: Throwable): String {
            val chain = mutableListOf<Throwable>()
            var cur: Throwable? = t
            while (cur != null && chain.size < 10) {
                chain += cur
                cur = cur.cause
            }
            val joinedMsg = chain.mapNotNull { it.message }.joinToString(" | ").lowercase()

            if (chain.any { it is CertificateExpiredException || it is CertificateNotYetValidException } ||
                joinedMsg.contains("not yet valid") ||
                joinedMsg.contains("expired") ||
                joinedMsg.contains("validity")
            ) {
                return "Ошибка сертификата сервера (проверьте дату и время на телефоне)"
            }
            if (chain.any { it is CertPathValidatorException } ||
                joinedMsg.contains("trust anchor") ||
                joinedMsg.contains("certpath") ||
                joinedMsg.contains("certificate_verify_failed") ||
                joinedMsg.contains("untrusted") ||
                joinedMsg.contains("unknown ca")
            ) {
                return "Ошибка проверки сертификата сервера (убедитесь, что дата на телефоне верна и нет HTTPS-фильтрации)"
            }
            if (chain.any { it is SSLPeerUnverifiedException } || joinedMsg.contains("hostname")) {
                return "Имя сервера intra.lantaservice.com не совпадает с сертификатом (проверьте VPN или прокси)"
            }
            if (joinedMsg.contains("reset") ||
                joinedMsg.contains("abort") ||
                joinedMsg.contains("eof") ||
                joinedMsg.contains("closed") ||
                joinedMsg.contains("broken pipe") ||
                joinedMsg.contains("protocol") ||
                joinedMsg.contains("handshake")
            ) {
                return "Сбой защищенного соединения (TLS) с сервером. Проверьте сеть, VPN или попробуйте ещё раз"
            }
            return "Ошибка защищенного соединения (TLS/SSL) с сервером"
        }
    }
}
