package com.lantaservice.intra.data.network

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.provider.Settings
import com.lantaservice.intra.BuildConfig
import okhttp3.Call
import okhttp3.CipherSuite
import okhttp3.ConnectionPool
import okhttp3.ConnectionSpec
import okhttp3.Dns
import okhttp3.FormBody
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.TlsVersion
import java.io.IOException
import java.net.Inet4Address
import java.net.InetAddress
import java.net.Proxy
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class VpnBlockedConnectionException(
    message: String,
    cause: Throwable? = null
) : IOException(message, cause)

/**
 * Multi-path failover helper for IntraService API and web-form email login:
 * - Eagerly discovers non-VPN physical networks (Wi-Fi, Ethernet, Cellular)
 * - Uses compact TLSv1.2-only ClientHello (COMPACT_IIS_TLS_1_2) to prevent Android 15/16
 *   Post-Quantum TLS 1.3 ClientHello (~1,600 B) MTU blackholes over VPN tunnels to IIS 8.5
 * - Forces Proxy.NO_PROXY on direct paths and races safe GET/HEAD VPN strategies in parallel
 */
class IntraConnectionManager(
    context: Context,
    private val resilientDns: IntraResilientDns
) {

    private enum class VpnRouteStrategy(val tag: String) {
        TLS12_SYS_PROXY("tls12_sys"),
        TLS12_DIRECT_IP("tls12_ip"),
        TLS12_SYS_NO_PROXY("tls12_noproxy"),
        STD_TLS_SYS_PROXY("std_sys")
    }

    private data class StrategyResult(
        val strategy: VpnRouteStrategy,
        val response: Response?,
        val error: Throwable?
    )

    private val connectivityManager =
        context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager

    private val wifiNetworkRef = AtomicReference<Network?>(null)
    private val cellularNetworkRef = AtomicReference<Network?>(null)
    private val preferredDirectNetworkRef = AtomicReference<Network?>(null)
    private val preferredVpnStrategyRef = AtomicReference<VpnRouteStrategy?>(null)
    private val firstNonVpnLatch = CountDownLatch(1)
    private val discoveredNonVpnNetworks = ConcurrentHashMap<String, Network>()
    private val boundClients = ConcurrentHashMap<String, OkHttpClient>()

    private val raceExecutor = Executors.newCachedThreadPool { runnable ->
        Thread(runnable, "intra-vpn-race-${raceThreadCounter.incrementAndGet()}").apply {
            isDaemon = true
        }
    }

    init {
        registerLiveNonVpnDiscovery()
        registerPassiveTransportRequest(NetworkCapabilities.TRANSPORT_WIFI, wifiNetworkRef)
        registerPassiveTransportRequest(NetworkCapabilities.TRANSPORT_CELLULAR, cellularNetworkRef)
    }

    private fun registerLiveNonVpnDiscovery() {
        runCatching {
            val req = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                .build()
            connectivityManager.registerNetworkCallback(
                req,
                object : ConnectivityManager.NetworkCallback() {
                    override fun onAvailable(network: Network) {
                        discoveredNonVpnNetworks[network.toString()] = network
                        firstNonVpnLatch.countDown()
                    }

                    override fun onLost(network: Network) {
                        val key = network.toString()
                        discoveredNonVpnNetworks.remove(key)
                        preferredDirectNetworkRef.compareAndSet(network, null)
                        boundClients.keys.filter { it.startsWith("$key|") }.forEach { boundClients.remove(it) }
                    }
                }
            )
        }
    }

    private fun registerPassiveTransportRequest(
        transportType: Int,
        targetRef: AtomicReference<Network?>
    ) {
        runCatching {
            val req = NetworkRequest.Builder()
                .addTransportType(transportType)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                .build()
            connectivityManager.requestNetwork(
                req,
                object : ConnectivityManager.NetworkCallback() {
                    override fun onAvailable(network: Network) {
                        targetRef.set(network)
                        discoveredNonVpnNetworks[network.toString()] = network
                        firstNonVpnLatch.countDown()
                    }

                    override fun onLost(network: Network) {
                        val key = network.toString()
                        targetRef.compareAndSet(network, null)
                        discoveredNonVpnNetworks.remove(key)
                        preferredDirectNetworkRef.compareAndSet(network, null)
                        boundClients.keys.filter { it.startsWith("$key|") }.forEach { boundClients.remove(it) }
                    }
                }
            )
        }
    }

    fun isVpnActive(): Boolean {
        val activeCaps = connectivityManager.activeNetwork
            ?.let { connectivityManager.getNetworkCapabilities(it) }
        if (activeCaps?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true) {
            return true
        }
        return runCatching {
            @Suppress("DEPRECATION")
            connectivityManager.allNetworks.any { net ->
                connectivityManager.getNetworkCapabilities(net)
                    ?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
            }
        }.getOrDefault(false)
    }

    fun getNonVpnCandidateNetworks(): List<Network> {
        val candidates = LinkedHashMap<String, Pair<Int, Network>>()

        fun addCandidateIfValid(net: Network, overridePriority: Int? = null) {
            val key = net.toString()
            if (candidates.containsKey(key)) return
            val caps = runCatching { connectivityManager.getNetworkCapabilities(net) }.getOrNull()
            if (caps != null) {
                val hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                val notVpn = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) &&
                    !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
                if (!hasInternet || !notVpn) return
                val priority = overridePriority ?: when {
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> 1
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> 2
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> 3
                    else -> 4
                }
                candidates[key] = priority to net
            } else if (overridePriority != null) {
                candidates[key] = overridePriority to net
            }
        }

        val preferred = preferredDirectNetworkRef.get()
        if (preferred != null) {
            addCandidateIfValid(preferred, overridePriority = 0)
            if (!candidates.containsKey(preferred.toString())) {
                preferredDirectNetworkRef.compareAndSet(preferred, null)
            }
        }

        runCatching {
            @Suppress("DEPRECATION")
            connectivityManager.allNetworks.forEach { net -> addCandidateIfValid(net) }
        }
        discoveredNonVpnNetworks.values.forEach { net -> addCandidateIfValid(net) }
        wifiNetworkRef.get()?.let { addCandidateIfValid(it, overridePriority = 1) }
        cellularNetworkRef.get()?.let { addCandidateIfValid(it, overridePriority = 3) }

        return candidates.values.sortedBy { it.first }.map { it.second }
    }

    private fun getOrCreateBoundClient(
        network: Network,
        followRedirects: Boolean,
        directFixedHost: Boolean
    ): OkHttpClient {
        val key = "$network|$followRedirects|$directFixedHost"
        return boundClients.getOrPut(key) {
            val dnsImpl = if (directFixedHost) {
                IntraResilientDns.buildDirectFallbackDns(resilientDns)
            } else {
                object : Dns {
                    override fun lookup(hostname: String): List<InetAddress> =
                        resilientDns.lookupOnNetwork(hostname, network)
                }
            }
            OkHttpClient.Builder()
                .connectionPool(ConnectionPool(6, 3, TimeUnit.MINUTES))
                .proxy(Proxy.NO_PROXY)
                .dns(dnsImpl)
                .socketFactory(network.socketFactory)
                .protocols(listOf(Protocol.HTTP_1_1))
                .connectionSpecs(listOf(COMPACT_IIS_TLS_1_2, ConnectionSpec.COMPATIBLE_TLS))
                .followRedirects(followRedirects)
                .followSslRedirects(followRedirects)
                .connectTimeout(3, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .writeTimeout(45, TimeUnit.SECONDS)
                .callTimeout(8, TimeUnit.SECONDS)
                .build()
        }
    }

    private fun isUsableResponse(resp: Response, vpnActive: Boolean): Boolean {
        val code = resp.code
        if (!vpnActive || code !in VPN_SUSPECT_HTTP_CODES) return true
        val ct = resp.header("Content-Type")
        val preview = runCatching { resp.peekBody(512).string() }.getOrNull()
        return !isVpnBlockedHttpResponse(code, ct, preview, vpnActive = true)
    }

    private fun executeOnClientCheckingBlock(
        client: OkHttpClient,
        request: Request,
        vpnActive: Boolean,
        closeConnection: Boolean = false,
        onCallCreated: ((Call) -> Unit)? = null
    ): Result<Response> {
        val req = if (closeConnection) request.newBuilder().header("Connection", "close").build() else request
        return runCatching {
            val call = client.newCall(req)
            onCallCreated?.invoke(call)
            val resp = call.execute()
            if (!isUsableResponse(resp, vpnActive)) {
                val blockedCode = resp.code
                resp.close()
                throw IOException("HTTP $blockedCode (VPN/WAF)")
            }
            resp
        }
    }

    private fun executeViaNonVpnInterfaces(
        request: Request,
        followRedirects: Boolean,
        vpnActive: Boolean,
        diagnostics: MutableList<String>
    ): Pair<Response?, IOException?> {
        var lastError: IOException? = null
        val isFixedHost = request.url.host.equals(IntraResilientDns.FIXED_HOST, ignoreCase = true)
        var nonVpnNetworks = getNonVpnCandidateNetworks()
        if (nonVpnNetworks.isEmpty() && vpnActive) {
            runCatching { firstNonVpnLatch.await(700, TimeUnit.MILLISECONDS) }
            nonVpnNetworks = getNonVpnCandidateNetworks()
        }
        if (nonVpnNetworks.isEmpty()) {
            diagnostics += "no_non_vpn_iface"
            return null to null
        }

        for (network in nonVpnNetworks) {
            val directFirst = isFixedHost
            val attempt = executeOnClientCheckingBlock(
                client = getOrCreateBoundClient(network, followRedirects, directFixedHost = directFirst),
                request = request,
                vpnActive = false
            )
            if (attempt.isSuccess) {
                preferredDirectNetworkRef.set(network)
                return attempt.getOrThrow() to null
            }
            val err = attempt.exceptionOrNull()
            val tag = err?.let(::classifyNetworkErrorTag) ?: "err"
            diagnostics += "direct:$tag"
            if (err is IOException) lastError = err

            if (directFirst && tag != "EPERM") {
                val dnsAttempt = executeOnClientCheckingBlock(
                    client = getOrCreateBoundClient(network, followRedirects, directFixedHost = false),
                    request = request,
                    vpnActive = false,
                    closeConnection = true
                )
                if (dnsAttempt.isSuccess) {
                    preferredDirectNetworkRef.set(network)
                    return dnsAttempt.getOrThrow() to null
                }
                val dnsErr = dnsAttempt.exceptionOrNull()
                if (dnsErr is IOException) lastError = dnsErr
            }
        }
        return null to lastError
    }

    private fun runVpnStrategy(
        strategy: VpnRouteStrategy,
        request: Request,
        followRedirects: Boolean,
        callTimeoutSec: Long?,
        onCallCreated: ((Call) -> Unit)? = null
    ): Result<Response> {
        val dns = when (strategy) {
            VpnRouteStrategy.TLS12_DIRECT_IP -> IntraResilientDns.buildDirectFallbackDns(resilientDns)
            VpnRouteStrategy.TLS12_SYS_PROXY,
            VpnRouteStrategy.TLS12_SYS_NO_PROXY,
            VpnRouteStrategy.STD_TLS_SYS_PROXY -> buildSystemIpv4FirstDns()
        }
        val useSystemProxy = when (strategy) {
            VpnRouteStrategy.TLS12_SYS_PROXY,
            VpnRouteStrategy.STD_TLS_SYS_PROXY -> true
            VpnRouteStrategy.TLS12_DIRECT_IP,
            VpnRouteStrategy.TLS12_SYS_NO_PROXY -> false
        }
        val compactTls12 = strategy != VpnRouteStrategy.STD_TLS_SYS_PROXY
        val client = buildClient(
            dns = dns,
            network = null,
            connectTimeoutSec = 9,
            followRedirects = followRedirects,
            useSystemProxy = useSystemProxy,
            compactTls12 = compactTls12,
            callTimeoutSec = callTimeoutSec
        )
        return executeOnClientCheckingBlock(
            client = client,
            request = request,
            vpnActive = true,
            closeConnection = true,
            onCallCreated = onCallCreated
        )
    }

    private fun raceVpnStrategiesInParallel(
        strategies: List<VpnRouteStrategy>,
        request: Request,
        followRedirects: Boolean,
        callTimeoutSec: Long?,
        diagnostics: MutableList<String>
    ): Pair<Response?, IOException?> {
        if (strategies.isEmpty()) return null to null
        val activeCalls = ConcurrentHashMap.newKeySet<Call>()
        val completion = ExecutorCompletionService<StrategyResult>(raceExecutor)
        val futures = strategies.map { strategy ->
            completion.submit {
                val res = runVpnStrategy(
                    strategy = strategy,
                    request = request,
                    followRedirects = followRedirects,
                    callTimeoutSec = callTimeoutSec,
                    onCallCreated = { call -> activeCalls.add(call) }
                )
                StrategyResult(strategy, res.getOrNull(), res.exceptionOrNull())
            }
        }

        var lastError: IOException? = null
        var winner: Response? = null
        val completed = mutableSetOf<java.util.concurrent.Future<StrategyResult>>()

        try {
            repeat(strategies.size) {
                val fut = completion.take()
                completed.add(fut)
                val item = fut.get()
                if (item.response != null) {
                    if (winner == null) {
                        winner = item.response
                        preferredVpnStrategyRef.set(item.strategy)
                        activeCalls.forEach { runCatching { it.cancel() } }
                        futures.forEach { if (!completed.contains(it)) it.cancel(true) }
                        return winner to null
                    } else {
                        runCatching { item.response.close() }
                    }
                } else {
                    val err = item.error
                    diagnostics += "${item.strategy.tag}:${err?.let(::classifyNetworkErrorTag) ?: "err"}"
                    if (err is IOException) lastError = err
                }
            }
        } catch (interrupted: InterruptedException) {
            Thread.currentThread().interrupt()
            activeCalls.forEach { runCatching { it.cancel() } }
            futures.forEach { it.cancel(true) }
            if (lastError == null) lastError = IOException("Interrupted", interrupted)
        } finally {
            // Ensure no leaked response objects remain on any completed futures
            futures.forEach { f ->
                if (!f.isCancelled && f.isDone) {
                    val leftover = runCatching { f.get().response }.getOrNull()
                    if (leftover != null && leftover !== winner) {
                        runCatching { leftover.close() }
                    }
                }
            }
        }
        return null to lastError
    }

    /**
     * Resilient execution path across normal and VPN-active networks:
     * - When VPN is active:
     *   Path 0: Remembered winning VPN strategy (fast path)
     *   Path 1: Non-VPN physical interfaces (Wi-Fi/Cellular) with Proxy.NO_PROXY and compact TLS 1.2
     *   Path 2: Compact TLS 1.2 (avoids >1400B PQ TLS 1.3 ClientHello MTU blackholes to IIS 8.5),
     *           raced in parallel for idempotent requests or sequentially for mutations
     *   Path 3: Standard MODERN_TLS + system DNS + system proxy fallback
     */
    fun executeWithVpnResilience(
        request: Request,
        followRedirects: Boolean = true,
        primaryProceed: () -> Response
    ): Response {
        val isCancelledNow = {
            Thread.currentThread().isInterrupted
        }
        val isSafeIdempotent = request.method.equals("GET", ignoreCase = true) ||
            request.method.equals("HEAD", ignoreCase = true)
        val nonUploadCallTimeoutSec: Long? = if (request.body == null) 10L else 60L

        if (!isVpnActive()) {
            try {
                return primaryProceed()
            } catch (io: IOException) {
                val isCancelled = isCancelledNow() ||
                    io.message?.contains("Canceled", ignoreCase = true) == true
                if (isCancelled) throw io

                val diag = mutableListOf<String>()
                val (ifaceResp, ifaceErr) = executeViaNonVpnInterfaces(
                    request = request,
                    followRedirects = followRedirects,
                    vpnActive = false,
                    diagnostics = diag
                )
                if (ifaceResp != null) return ifaceResp

                if (request.url.host.equals(IntraResilientDns.FIXED_HOST, ignoreCase = true)) {
                    val directClient = buildClient(
                        dns = IntraResilientDns.buildDirectFallbackDns(resilientDns),
                        network = null,
                        connectTimeoutSec = 5,
                        followRedirects = followRedirects,
                        useSystemProxy = false,
                        compactTls12 = true,
                        callTimeoutSec = nonUploadCallTimeoutSec
                    )
                    val directAttempt = executeOnClientCheckingBlock(
                        directClient,
                        request,
                        vpnActive = false,
                        closeConnection = true
                    )
                    if (directAttempt.isSuccess) return directAttempt.getOrThrow()
                    val directErr = directAttempt.exceptionOrNull()
                    if (directErr is IOException) throw directErr
                }
                throw ifaceErr ?: io
            }
        }

        val diagnostics = mutableListOf<String>()
        var lastError: IOException? = null
        val isFixedHost = request.url.host.equals(IntraResilientDns.FIXED_HOST, ignoreCase = true)

        // Path 0: If a previous request already found a working VPN route, try it immediately
        val stickyStrategy = preferredVpnStrategyRef.get()
        if (stickyStrategy != null && !isCancelledNow()) {
            val stickyAttempt = runVpnStrategy(
                strategy = stickyStrategy,
                request = request,
                followRedirects = followRedirects,
                callTimeoutSec = nonUploadCallTimeoutSec
            )
            if (stickyAttempt.isSuccess) return stickyAttempt.getOrThrow()
            preferredVpnStrategyRef.compareAndSet(stickyStrategy, null)
            val errSticky = stickyAttempt.exceptionOrNull()
            diagnostics += "${stickyStrategy.tag}:${errSticky?.let(::classifyNetworkErrorTag) ?: "err"}"
            if (errSticky is IOException) lastError = errSticky
        }

        // Path 1: Non-VPN physical interfaces (allowBypass / per-app exclusion / unaffected interface)
        if (!isCancelledNow()) {
            val (nonVpnResp, nonVpnErr) = executeViaNonVpnInterfaces(
                request = request,
                followRedirects = followRedirects,
                vpnActive = true,
                diagnostics = diagnostics
            )
            if (nonVpnResp != null) return nonVpnResp
            if (nonVpnErr != null) lastError = nonVpnErr
        }

        // Path 2: Compact TLS 1.2 routes inside VPN tunnel (defeats PQ ClientHello MTU blackhole)
        val tls12Strategies = buildList {
            add(VpnRouteStrategy.TLS12_SYS_PROXY)
            if (isFixedHost) add(VpnRouteStrategy.TLS12_DIRECT_IP)
            add(VpnRouteStrategy.TLS12_SYS_NO_PROXY)
        }.filter { it != stickyStrategy }

        if (isSafeIdempotent && tls12Strategies.size > 1 && !isCancelledNow()) {
            val (racedResp, racedErr) = raceVpnStrategiesInParallel(
                strategies = tls12Strategies,
                request = request,
                followRedirects = followRedirects,
                callTimeoutSec = nonUploadCallTimeoutSec,
                diagnostics = diagnostics
            )
            if (racedResp != null) return racedResp
            if (racedErr != null) lastError = racedErr
        } else {
            for (strategy in tls12Strategies) {
                if (isCancelledNow()) break
                val attempt = runVpnStrategy(
                    strategy = strategy,
                    request = request,
                    followRedirects = followRedirects,
                    callTimeoutSec = nonUploadCallTimeoutSec
                )
                if (attempt.isSuccess) {
                    preferredVpnStrategyRef.set(strategy)
                    return attempt.getOrThrow()
                }
                val err = attempt.exceptionOrNull()
                diagnostics += "${strategy.tag}:${err?.let(::classifyNetworkErrorTag) ?: "err"}"
                if (err is IOException) lastError = err
            }
        }

        // Path 3: Fallback with standard MODERN_TLS + COMPATIBLE_TLS via system DNS & proxy
        if (stickyStrategy != VpnRouteStrategy.STD_TLS_SYS_PROXY && !isCancelledNow()) {
            val p3 = runVpnStrategy(
                strategy = VpnRouteStrategy.STD_TLS_SYS_PROXY,
                request = request,
                followRedirects = followRedirects,
                callTimeoutSec = nonUploadCallTimeoutSec
            )
            if (p3.isSuccess) {
                preferredVpnStrategyRef.set(VpnRouteStrategy.STD_TLS_SYS_PROXY)
                return p3.getOrThrow()
            }
            val err3 = p3.exceptionOrNull()
            diagnostics += "${VpnRouteStrategy.STD_TLS_SYS_PROXY.tag}:${err3?.let(::classifyNetworkErrorTag) ?: "err"}"
            if (err3 is IOException) lastError = err3
        }

        val hasEperm = diagnostics.any { it.endsWith(":EPERM") }
        val hintText = if (hasEperm) {
            "Сервер intra.lantaservice.com недоступен через активный VPN (VPN блокирует прямой доступ к сети). " +
                "Добавьте IntraService Mobile в исключения VPN или отключите VPN."
        } else {
            "Сервер intra.lantaservice.com не отвечает через активный VPN. " +
                "Добавьте IntraService Mobile или домен intra.lantaservice.com в исключения VPN или отключите VPN."
        }
        val reasonSuffix = diagnostics.distinct().take(4).joinToString(", ")
        val finalMsg = if (reasonSuffix.isNotEmpty()) "$hintText ($reasonSuffix)" else hintText
        throw VpnBlockedConnectionException(finalMsg, lastError)
    }

    /**
     * Authenticates against the IntraService web login form (supports email/login/domain lookup)
     * and returns the Cookie header string if ASP.NET Forms Auth succeeded.
     */
    fun authenticateViaWebForm(loginInput: String, password: String): String? {
        val baseUrl = SessionCredentialsProvider.FIXED_BASE_URL.trimEnd('/')
        val collectedCookies = LinkedHashMap<String, String>()

        val attempts = listOf(
            "$baseUrl/" to FormBody.Builder()
                .add("login", loginInput)
                .add("password", password)
                .add("rememberme", "true")
                .build(),
            "$baseUrl/Login?ReturnUrl=%2F" to FormBody.Builder()
                .add("Login", loginInput)
                .add("Password", password)
                .add("RememberMe", "true")
                .build()
        )

        for ((url, formBody) in attempts) {
            val reqBuilder = Request.Builder()
                .url(url)
                .header("Accept", "text/html,application/xhtml+xml,application/json")
                .header("User-Agent", "IntraService-Mobile/${BuildConfig.VERSION_NAME}")
                .post(formBody)

            if (collectedCookies.isNotEmpty()) {
                reqBuilder.header("Cookie", formatCookieHeader(collectedCookies))
            }

            executeWithDirectOrFailover(reqBuilder.build(), followRedirects = false).use { resp ->
                val newCookies = parseSetCookiesHeader(resp.headers("Set-Cookie"))
                collectedCookies.putAll(newCookies)

                val hasAuthCookie = collectedCookies.keys.any {
                    it.equals(".ASPXAUTH", ignoreCase = true) ||
                        it.contains("AUTH", ignoreCase = true)
                }
                val isRedirect = resp.code in 300..399
                if (hasAuthCookie || (isRedirect && collectedCookies.isNotEmpty())) {
                    return formatCookieHeader(collectedCookies)
                }
            }
        }
        return null
    }

    fun fetchCurrentUserWithCookie(cookieHeader: String): Response {
        val baseUrl = SessionCredentialsProvider.FIXED_BASE_URL.trimEnd('/')
        val req = Request.Builder()
            .url("$baseUrl/api/user?getcurrentuserinfo=true")
            .header("Accept", "application/json")
            .header("Cookie", cookieHeader)
            .header("X-Requested-With", "XMLHttpRequest")
            .get()
            .build()
        return executeWithDirectOrFailover(req, followRedirects = true)
    }

    private fun executeWithDirectOrFailover(request: Request, followRedirects: Boolean): Response {
        val primaryClient = buildClient(
            dns = resilientDns,
            network = null,
            connectTimeoutSec = 10,
            followRedirects = followRedirects,
            useSystemProxy = true,
            compactTls12 = true,
            callTimeoutSec = 12
        )
        return executeWithVpnResilience(request, followRedirects = followRedirects) {
            primaryClient.newCall(request).execute()
        }
    }

    private fun buildClient(
        dns: Dns,
        network: Network?,
        connectTimeoutSec: Long,
        followRedirects: Boolean,
        useSystemProxy: Boolean = false,
        compactTls12: Boolean = true,
        callTimeoutSec: Long? = null
    ): OkHttpClient {
        return OkHttpClient.Builder()
            .dns(dns)
            .apply {
                if (!useSystemProxy) {
                    proxy(Proxy.NO_PROXY)
                }
                if (network != null) {
                    socketFactory(network.socketFactory)
                }
                if (callTimeoutSec != null && callTimeoutSec > 0L) {
                    callTimeout(callTimeoutSec, TimeUnit.SECONDS)
                }
            }
            .protocols(listOf(Protocol.HTTP_1_1))
            .connectionSpecs(
                if (compactTls12) {
                    listOf(COMPACT_IIS_TLS_1_2)
                } else {
                    listOf(ConnectionSpec.MODERN_TLS, ConnectionSpec.COMPATIBLE_TLS)
                }
            )
            .followRedirects(followRedirects)
            .followSslRedirects(followRedirects)
            .connectTimeout(connectTimeoutSec, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(45, TimeUnit.SECONDS)
            .build()
    }

    companion object {
        private val VPN_SUSPECT_HTTP_CODES = setOf(403, 451, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526)
        private val raceThreadCounter = AtomicInteger(0)

        /**
         * Compact TLSv1.2-only spec matching IntraService IIS 8.5 (ECDHE-RSA-AES256-SHA384),
         * omitting TLS 1.3 Post-Quantum key shares so ClientHello fits in a single ~180-byte packet
         * even across low-MTU WireGuard / Amnezia / VLESS VPN tunnels.
         */
        val COMPACT_IIS_TLS_1_2: ConnectionSpec = ConnectionSpec.Builder(ConnectionSpec.COMPATIBLE_TLS)
            .tlsVersions(TlsVersion.TLS_1_2)
            .cipherSuites(
                CipherSuite.TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA384,
                CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA256,
                CipherSuite.TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA,
                CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA,
                CipherSuite.TLS_RSA_WITH_AES_256_GCM_SHA384,
                CipherSuite.TLS_RSA_WITH_AES_128_GCM_SHA256,
                CipherSuite.TLS_RSA_WITH_AES_256_CBC_SHA256,
                CipherSuite.TLS_RSA_WITH_AES_128_CBC_SHA256,
                CipherSuite.TLS_RSA_WITH_AES_256_CBC_SHA,
                CipherSuite.TLS_RSA_WITH_AES_128_CBC_SHA,
                CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256,
                CipherSuite.TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384,
                CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256,
                CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384,
                CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA,
                CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA
            )
            .build()

        fun buildSystemIpv4FirstDns(): Dns = object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
                val all = Dns.SYSTEM.lookup(hostname)
                val ipv4 = all.filterIsInstance<Inet4Address>()
                val others = all.filterNot { it is Inet4Address }
                return ipv4 + others
            }
        }

        fun classifyNetworkErrorTag(t: Throwable): String {
            val msg = t.message.orEmpty()
            val low = msg.lowercase()
            return when {
                low.contains("eperm") || low.contains("operation not permitted") || low.contains("permission denied") -> "EPERM"
                low.contains("timeout") || low.contains("timed out") || t is java.net.SocketTimeoutException -> "TIMEOUT"
                low.contains("http ") -> msg.take(16)
                t is java.net.UnknownHostException -> "DNS"
                t is javax.net.ssl.SSLException -> "TLS"
                t is java.net.ConnectException -> "CONN"
                else -> t.javaClass.simpleName.ifBlank { "IO" }
            }
        }

        fun isVpnBlockedHttpResponse(
            code: Int,
            contentType: String?,
            bodyPreview: String?,
            vpnActive: Boolean
        ): Boolean {
            if (!vpnActive) return false
            if (code in setOf(451, 502, 503, 504) || code in 520..526) return true
            if (code == 403) {
                val ct = contentType?.lowercase().orEmpty()
                val body = bodyPreview?.lowercase().orEmpty()
                if (ct.contains("text/html") || body.contains("cloudflare") || body.contains("access denied") || body.contains("<html")) {
                    return true
                }
            }
            return false
        }

        fun openVpnSettings(context: Context) {
            val vpnIntent = Intent(Settings.ACTION_VPN_SETTINGS).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            runCatching {
                context.startActivity(vpnIntent)
            }.onFailure {
                val fallback = Intent(Settings.ACTION_WIRELESS_SETTINGS).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                runCatching { context.startActivity(fallback) }
            }
        }

        fun parseSetCookiesHeader(headers: List<String>): Map<String, String> {
            val map = LinkedHashMap<String, String>()
            for (raw in headers) {
                val pair = raw.substringBefore(';').trim()
                val eq = pair.indexOf('=')
                if (eq > 0) {
                    val name = pair.substring(0, eq).trim()
                    val value = pair.substring(eq + 1).trim()
                    if (name.isNotEmpty() && value.isNotEmpty()) {
                        map[name] = value
                    }
                }
            }
            return map
        }

        fun formatCookieHeader(cookies: Map<String, String>): String {
            return cookies.entries.joinToString("; ") { "${it.key}=${it.value}" }
        }
    }
}
