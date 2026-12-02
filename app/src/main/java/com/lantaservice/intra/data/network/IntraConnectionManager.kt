package com.lantaservice.intra.data.network

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.provider.Settings
import com.lantaservice.intra.BuildConfig
import okhttp3.ConnectionPool
import okhttp3.ConnectionSpec
import okhttp3.Dns
import okhttp3.FormBody
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class VpnBlockedConnectionException(
    message: String,
    cause: Throwable? = null
) : IOException(message, cause)

/**
 * Multi-path failover helper for IntraService API and web-form email login:
 * - Detects active VPN transports via standard ConnectivityManager APIs
 * - Discovers active non-VPN physical networks (Wi-Fi, Ethernet, Cellular) via passive + default callbacks
 * - Forces Proxy.NO_PROXY on direct/non-VPN paths so local VPN HTTP/SOCKS proxies cannot hijack sockets
 * - Retries via Path 1 (non-VPN interfaces + verified IPv4), Path 2 (VPN tunnel direct IPv4 without proxy),
 *   and Path 3 (VPN tunnel system DNS + system proxy) with diagnostic error reporting
 * - Supports IntraService ASP.NET web-form login for resolving email addresses (e.g. name@domain)
 */
class IntraConnectionManager(
    context: Context,
    private val resilientDns: IntraResilientDns
) {

    private val connectivityManager =
        context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager

    private val wifiNetworkRef = AtomicReference<Network?>(null)
    private val cellularNetworkRef = AtomicReference<Network?>(null)
    private val preferredDirectNetworkRef = AtomicReference<Network?>(null)
    private val discoveredNonVpnNetworks = ConcurrentHashMap<String, Network>()
    private val boundClients = ConcurrentHashMap<String, OkHttpClient>()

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
                .connectionSpecs(listOf(ConnectionSpec.MODERN_TLS, ConnectionSpec.COMPATIBLE_TLS))
                .followRedirects(followRedirects)
                .followSslRedirects(followRedirects)
                .connectTimeout(3, TimeUnit.SECONDS)
                .readTimeout(25, TimeUnit.SECONDS)
                .writeTimeout(45, TimeUnit.SECONDS)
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
        closeConnection: Boolean = false
    ): Result<Response> {
        val req = if (closeConnection) request.newBuilder().header("Connection", "close").build() else request
        return runCatching {
            val resp = client.newCall(req).execute()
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
        diagnostics: MutableList<String>
    ): Pair<Response?, IOException?> {
        var lastError: IOException? = null
        val isFixedHost = request.url.host.equals(IntraResilientDns.FIXED_HOST, ignoreCase = true)
        val nonVpnNetworks = getNonVpnCandidateNetworks()
        if (nonVpnNetworks.isEmpty()) {
            diagnostics += "no_non_vpn_iface"
            return null to null
        }

        for (network in nonVpnNetworks) {
            // Try direct verified IPv4 first on fixed host: fails in <2ms on EPERM, succeeds in <250ms when allowed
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

            // If DNS might have rotated IP (not EPERM), try bound-network DNS resolution as secondary attempt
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

    /**
     * Resilient execution path across normal and VPN-active networks:
     * - When VPN is active:
     *   Path 1: Non-VPN physical interfaces (Wi-Fi/Cellular) with Proxy.NO_PROXY and verified IPv4
     *   Path 2: VPN tunnel with Proxy.NO_PROXY and verified public IPv4 (bypasses Fake-IP & broken VPN proxy)
     *   Path 3: VPN tunnel via system DNS + system proxy (supports Fake-IP / local proxy VPNs)
     */
    fun executeWithVpnResilience(
        request: Request,
        followRedirects: Boolean = true,
        primaryProceed: () -> Response
    ): Response {
        val isCancelledNow = {
            Thread.currentThread().isInterrupted
        }
        if (!isVpnActive()) {
            try {
                return primaryProceed()
            } catch (io: IOException) {
                val isCancelled = isCancelledNow() ||
                    io.message?.contains("Canceled", ignoreCase = true) == true
                if (isCancelled) throw io

                val diag = mutableListOf<String>()
                val (ifaceResp, ifaceErr) = executeViaNonVpnInterfaces(request, followRedirects, diag)
                if (ifaceResp != null) return ifaceResp

                if (request.url.host.equals(IntraResilientDns.FIXED_HOST, ignoreCase = true)) {
                    val directClient = buildClient(
                        dns = IntraResilientDns.buildDirectFallbackDns(resilientDns),
                        network = null,
                        connectTimeoutSec = 5,
                        followRedirects = followRedirects,
                        useSystemProxy = false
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

        // Path 1: Non-VPN physical interfaces (allowBypass / per-app exclusion / unaffected interface)
        val (nonVpnResp, nonVpnErr) = executeViaNonVpnInterfaces(request, followRedirects, diagnostics)
        if (nonVpnResp != null) return nonVpnResp
        if (nonVpnErr != null) lastError = nonVpnErr

        val isFixedHost = request.url.host.equals(IntraResilientDns.FIXED_HOST, ignoreCase = true)

        // Path 2: Inside VPN tunnel without system proxy, using verified public IPv4 (avoids Fake-IP & dead local HTTP proxy)
        if (isFixedHost && !isCancelledNow()) {
            val vpnDirectIpClient = buildClient(
                dns = IntraResilientDns.buildDirectFallbackDns(resilientDns),
                network = null,
                connectTimeoutSec = 10,
                followRedirects = followRedirects,
                useSystemProxy = false
            )
            val p2 = executeOnClientCheckingBlock(vpnDirectIpClient, request, vpnActive = true, closeConnection = true)
            if (p2.isSuccess) return p2.getOrThrow()
            val err2 = p2.exceptionOrNull()
            diagnostics += "vpn_ip:${err2?.let(::classifyNetworkErrorTag) ?: "err"}"
            if (err2 is IOException) lastError = err2
        }

        // Path 3: Standard VPN tunnel honoring system DNS (including Fake-IP) & system proxy (Clash/Sing-box/etc.)
        if (!isCancelledNow()) {
            val vpnSystemClient = buildClient(
                dns = Dns.SYSTEM,
                network = null,
                connectTimeoutSec = 12,
                followRedirects = followRedirects,
                useSystemProxy = true
            )
            val p3 = executeOnClientCheckingBlock(vpnSystemClient, request, vpnActive = true)
            if (p3.isSuccess) return p3.getOrThrow()
            val err3 = p3.exceptionOrNull()
            diagnostics += "vpn_sys:${err3?.let(::classifyNetworkErrorTag) ?: "err"}"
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
        val reasonSuffix = diagnostics.distinct().take(3).joinToString(", ")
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
            useSystemProxy = true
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
        useSystemProxy: Boolean = false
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
            }
            .protocols(listOf(Protocol.HTTP_1_1))
            .connectionSpecs(listOf(ConnectionSpec.MODERN_TLS, ConnectionSpec.COMPATIBLE_TLS))
            .followRedirects(followRedirects)
            .followSslRedirects(followRedirects)
            .connectTimeout(connectTimeoutSec, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .writeTimeout(45, TimeUnit.SECONDS)
            .build()
    }

    companion object {
        private val VPN_SUSPECT_HTTP_CODES = setOf(403, 451, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526)

        fun classifyNetworkErrorTag(t: Throwable): String {
            val msg = t.message.orEmpty()
            val low = msg.lowercase()
            return when {
                low.contains("eperm") || low.contains("operation not permitted") || low.contains("permission denied") -> "EPERM"
                low.contains("timeout") || t is java.net.SocketTimeoutException -> "TIMEOUT"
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
