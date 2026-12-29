package com.qing.proxy

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.UUID

/**
 * 供 Flutter UI、QingVpnService、QingTileService 共享的持久化配置真源。
 * 支持多桌面端配置管理、自定义别名以及老版本单桌面端配置的自动无感迁移。
 */
object QingPrefs {
    private const val PREF_NAME = "qing_proxy_prefs"
    private const val KEY_MODE = "mode" // standalone | collaborative
    private const val KEY_COLLAB_ADDR = "collab_addr"
    private const val KEY_COLLAB_API_ADDR = "collab_api_addr"
    private const val KEY_COLLAB_TOKEN = "collab_token"
    private const val KEY_COLLAB_NAME = "collab_name"
    private const val KEY_COLLAB_DESKTOPS = "collab_desktops"
    private const val KEY_ACTIVE_DESKTOP_ID = "active_desktop_id"
    private const val KEY_DEVICE_ID = "device_id"
    private const val KEY_FILTER_MODE = "filter_mode" // all | whitelist | blacklist
    private const val KEY_FILTER_PACKAGES = "filter_packages"
    private const val KEY_BLOCK_QUIC = "block_quic"
    private const val KEY_CAPTURE_IPV6 = "capture_ipv6"
    private const val KEY_DNS_SERVER = "dns_server"
    private const val KEY_UPSTREAM_PROXY = "upstream_proxy"
    private const val KEY_CAPTURING = "capturing"
    private const val KEY_BATTERY_OPT_DISMISSED = "battery_opt_dismissed"
    private const val KEY_MCP_LAN_ENABLED = "mcp_lan_enabled"
    private const val KEY_MCP_LAN_PORT = "mcp_lan_port"
    private const val KEY_APP_LOCALE = "app_locale"
    private const val KEY_UPDATE_SOURCE = "update_source"
    private const val KEY_UPDATE_CUSTOM_MIRROR = "update_custom_mirror"
    private const val KEY_DIRECT_SYSTEM_CERTS = "direct_system_certs"

    const val MODE_STANDALONE = "standalone"
    const val MODE_COLLABORATIVE = "collaborative"

    const val KIND_QING = "qing"
    const val KIND_GENERIC = "generic"

    const val PROXY_TYPE_HTTP = "http"
    const val PROXY_TYPE_SOCKS5 = "socks5"

    const val FILTER_ALL = "all"
    const val FILTER_WHITELIST = "whitelist"
    const val FILTER_BLACKLIST = "blacklist"

    // 统一串行化多桌面端列表的读写与同步落盘，杜绝后台巡检/证书更新与主线程重命名/切换并发覆写导致自定义名称丢失。
    private val desktopLock = Any()

    data class DesktopProfile(
        val id: String,
        val proxyAddr: String,
        val controlAddr: String,
        val token: String,
        val defaultName: String,
        val customName: String = "",
        val desktopId: String = "",
        val caSha256: String = "",
        val caHashFile: String = "",
        val lastUsedAt: Long = 0L,
        val kind: String = KIND_QING,
        val proxyType: String = PROXY_TYPE_HTTP, // http | socks5 (仅 KIND_GENERIC 可选 socks5)
        val username: String = "",
        val passwordEnc: String = "", // Android Keystore AES-256-GCM 密文，绝不向 UI 明文透传
    ) {
        val isQingDesktop: Boolean
            get() = kind != KIND_GENERIC

        val normalizedProxyType: String
            get() = if (!isQingDesktop && proxyType.equals(PROXY_TYPE_SOCKS5, ignoreCase = true)) {
                PROXY_TYPE_SOCKS5
            } else {
                PROXY_TYPE_HTTP
            }

        val isPlainHttpExternal: Boolean
            get() = !isQingDesktop && normalizedProxyType == PROXY_TYPE_HTTP && !hasAuth

        val hasAuth: Boolean
            get() = !isQingDesktop && (username.isNotBlank() || passwordEnc.isNotBlank())

        val displayName: String
            get() = customName.trim().ifEmpty {
                defaultName.trim().ifEmpty { proxyAddr.trim() }
            }

        val effectiveControlAddr: String
            get() {
                if (!isQingDesktop) return ""
                val c = controlAddr.trim()
                if (c.isNotEmpty()) return c
                val p = proxyAddr.trim()
                if (p.isEmpty()) return ""
                return CollabControlClient.replacePort(p, 9001)
            }

        fun decryptedPassword(): String {
            if (isQingDesktop || passwordEnc.isBlank()) return ""
            return try {
                QingKeystoreCipher.decrypt(passwordEnc)
            } catch (_: Exception) {
                ""
            }
        }

        /**
         * 构造传给 Go tunbridge 的完整目标 URI（含协议、外部代理认证凭据或 Qing 自定义控制端口），
         * Go 侧 statusLocked() 会自动脱敏为 host:port，绝不回传密码。
         */
        fun buildTunCollabSpec(): String {
            val addr = proxyAddr.trim()
            if (addr.isEmpty()) return ""
            if (isQingDesktop) {
                val ctrlPort = extractPort(effectiveControlAddr, 9001)
                return "qing://$addr?ctrl=$ctrlPort"
            }
            return buildExternalProxySpec(
                proxyType = normalizedProxyType,
                proxyAddr = addr,
                username = username.trim(),
                password = decryptedPassword(),
            )
        }

        fun toMap(): Map<String, Any> = mapOf(
            "id" to id,
            "proxyAddr" to proxyAddr,
            "controlAddr" to controlAddr,
            "token" to "",
            "defaultName" to defaultName,
            "customName" to customName,
            "displayName" to displayName,
            "desktopId" to desktopId,
            "caSha256" to caSha256,
            "caHashFile" to caHashFile,
            "lastUsedAt" to lastUsedAt,
            "kind" to kind,
            "proxyType" to normalizedProxyType,
            "username" to if (isQingDesktop) "" else username,
            "hasPassword" to (!isQingDesktop && passwordEnc.isNotBlank()),
        )

        fun toJson(): JSONObject = JSONObject().apply {
            put("id", id)
            put("proxyAddr", proxyAddr)
            put("controlAddr", controlAddr)
            put("token", "")
            put("defaultName", defaultName)
            put("customName", customName)
            put("desktopId", desktopId)
            put("caSha256", caSha256)
            put("caHashFile", caHashFile)
            put("lastUsedAt", lastUsedAt)
            put("kind", kind)
            put("proxyType", normalizedProxyType)
            put("username", if (isQingDesktop) "" else username)
            put("passwordEnc", if (isQingDesktop) "" else passwordEnc)
        }

        companion object {
            fun normalizeProxyType(raw: String?): String =
                if (raw?.trim().equals(PROXY_TYPE_SOCKS5, ignoreCase = true)) {
                    PROXY_TYPE_SOCKS5
                } else {
                    PROXY_TYPE_HTTP
                }

            fun extractPort(addr: String, fallback: Int): Int {
                val s = addr.trim()
                if (s.isEmpty()) return fallback
                val colon = s.lastIndexOf(':')
                if (colon <= 0 || colon + 1 >= s.length) return fallback
                if (s.startsWith("[") && s.indexOf(']') > colon) return fallback
                val p = s.substring(colon + 1).toIntOrNull() ?: return fallback
                return if (p in 1..65535) p else fallback
            }

            fun buildExternalProxySpec(
                proxyType: String,
                proxyAddr: String,
                username: String = "",
                password: String = "",
            ): String {
                val addr = proxyAddr.trim()
                    .removePrefix("http://")
                    .removePrefix("https://")
                    .removePrefix("socks5://")
                    .removePrefix("socks5h://")
                    .substringBefore("/")
                    .substringBefore("?")
                    .trim()
                if (addr.isEmpty()) return ""
                val scheme = normalizeProxyType(proxyType)
                val user = username.trim()
                val authPrefix = if (user.isNotEmpty() || password.isNotEmpty()) {
                    val encU = URLEncoder.encode(user, "UTF-8").replace("+", "%20")
                    val encP = URLEncoder.encode(password, "UTF-8").replace("+", "%20")
                    "$encU:$encP@"
                } else {
                    ""
                }
                return "$scheme://$authPrefix$addr?kind=generic"
            }

            fun normalizeProxyAddrKey(raw: String): String {
                var s = raw.trim()
                if (s.isEmpty()) return ""
                val lower = s.lowercase()
                for (prefix in listOf("http://", "https://", "socks5h://", "socks5://", "qing://")) {
                    if (lower.startsWith(prefix)) {
                        s = s.substring(prefix.length)
                        break
                    }
                }
                s = s.substringBefore("/").substringBefore("?").substringBefore("#")
                val at = s.lastIndexOf('@')
                if (at >= 0) {
                    s = s.substring(at + 1)
                }
                s = s.trim().lowercase()
                // 规范化 IPv4-mapped IPv6（如 [::ffff:192.168.1.1]:8888 -> 192.168.1.1:8888）
                if (s.startsWith("[::ffff:")) {
                    val closeIdx = s.indexOf(']')
                    if (closeIdx > 8) {
                        val mapped = s.substring(8, closeIdx)
                        val rest = s.substring(closeIdx + 1)
                        if (mapped.count { it == '.' } == 3) {
                            return mapped + rest
                        }
                    }
                }
                return s
            }

            fun extractHostKey(raw: String): String {
                val norm = normalizeProxyAddrKey(raw)
                if (norm.isEmpty()) return ""
                if (norm.startsWith("[")) {
                    val closeIdx = norm.indexOf(']')
                    return if (closeIdx > 1) norm.substring(1, closeIdx) else norm.substring(1)
                }
                val firstColon = norm.indexOf(':')
                val lastColon = norm.lastIndexOf(':')
                if (lastColon > 0 && firstColon == lastColon) {
                    val portPart = norm.substring(lastColon + 1)
                    if (portPart.isNotEmpty() && portPart.all { it.isDigit() }) {
                        return norm.substring(0, lastColon)
                    }
                }
                return norm
            }

            fun fromJson(j: JSONObject): DesktopProfile {
                val proxy = j.optString("proxyAddr", "").trim()
                val ctrl = j.optString("controlAddr", "").trim()
                val sha = j.optString("caSha256", "").trim().replace(":", "").uppercase()
                val did = j.optString("desktopId", "").trim()
                val rawKind = j.optString("kind", "").trim()
                val rawType = j.optString("proxyType", PROXY_TYPE_HTTP).trim()
                val rawUser = j.optString("username", "").trim()
                val rawPassEnc = j.optString("passwordEnc", "").trim()
                // 历史老版本缺省 kind 字段时，仅在存在外部代理明确特征（SOCKS5 或凭据）时判为外部代理，
                // 其余默认为 Qing 桌面端，避免旧 Qing 记录被误降级为外部代理并清空标识字段。
                val hasExtSignals = rawType.equals(PROXY_TYPE_SOCKS5, ignoreCase = true) ||
                    rawUser.isNotEmpty() || rawPassEnc.isNotEmpty()
                val resolvedKind = when (rawKind) {
                    KIND_GENERIC -> KIND_GENERIC
                    KIND_QING -> KIND_QING
                    else -> if (hasExtSignals && did.isEmpty() && sha.isEmpty() && ctrl.isEmpty()) KIND_GENERIC else KIND_QING
                }
                val isGen = resolvedKind == KIND_GENERIC
                val resolvedType = if (isGen) normalizeProxyType(rawType) else PROXY_TYPE_HTTP
                return DesktopProfile(
                    id = j.optString("id", "").ifEmpty { newId() },
                    proxyAddr = proxy,
                    controlAddr = if (isGen) "" else ctrl,
                    token = "",
                    defaultName = j.optString("defaultName", "").trim(),
                    customName = j.optString("customName", "").trim(),
                    desktopId = if (isGen) "" else did,
                    caSha256 = if (isGen) "" else sha,
                    caHashFile = if (isGen) "" else j.optString("caHashFile", "").trim(),
                    lastUsedAt = j.optLong("lastUsedAt", 0L),
                    kind = resolvedKind,
                    proxyType = resolvedType,
                    username = if (isGen) rawUser else "",
                    passwordEnc = if (isGen) rawPassEnc else "",
                )
            }

            fun newId(): String = "desk-${UUID.randomUUID().toString().replace("-", "").take(10)}"
        }
    }

    private fun sp(ctx: Context): SharedPreferences =
        ctx.applicationContext.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)

    fun getMode(ctx: Context): String =
        sp(ctx).getString(KEY_MODE, MODE_STANDALONE) ?: MODE_STANDALONE

    fun setMode(ctx: Context, mode: String) {
        val m = if (mode == MODE_COLLABORATIVE) MODE_COLLABORATIVE else MODE_STANDALONE
        sp(ctx).edit().putString(KEY_MODE, m).apply()
    }

    fun getCollabAddr(ctx: Context): String =
        sp(ctx).getString(KEY_COLLAB_ADDR, "") ?: ""

    fun setCollabAddr(ctx: Context, addr: String) {
        sp(ctx).edit().putString(KEY_COLLAB_ADDR, addr.trim()).apply()
    }

    fun getCollabApiAddr(ctx: Context): String {
        val active = getActiveDesktop(ctx)
        if (active != null && !active.isQingDesktop) return ""
        return sp(ctx).getString(KEY_COLLAB_API_ADDR, "") ?: ""
    }

    fun setCollabApiAddr(ctx: Context, addr: String) {
        sp(ctx).edit().putString(KEY_COLLAB_API_ADDR, addr.trim()).apply()
    }

    fun getCollabToken(ctx: Context): String =
        sp(ctx).getString(KEY_COLLAB_TOKEN, "") ?: ""

    fun setCollabToken(ctx: Context, token: String) {
        sp(ctx).edit().putString(KEY_COLLAB_TOKEN, token.trim()).apply()
    }

    fun getDeviceId(ctx: Context): String {
        val prefs = sp(ctx)
        var id = prefs.getString(KEY_DEVICE_ID, "") ?: ""
        if (id.isEmpty()) {
            id = UUID.randomUUID().toString().replace("-", "").take(12)
            prefs.edit().putString(KEY_DEVICE_ID, id).apply()
        }
        return id
    }

    fun getCollabName(ctx: Context): String =
        sp(ctx).getString(KEY_COLLAB_NAME, "") ?: ""

    fun setCollabName(ctx: Context, name: String) {
        sp(ctx).edit().putString(KEY_COLLAB_NAME, name.trim()).apply()
    }

    // ---- 多桌面端管理 ----

    fun getDesktops(ctx: Context): List<DesktopProfile> = synchronized(desktopLock) {
        val prefs = sp(ctx)
        val raw = prefs.getString(KEY_COLLAB_DESKTOPS, "") ?: ""
        val list = ArrayList<DesktopProfile>()
        if (raw.isNotEmpty()) {
            try {
                val arr = JSONArray(raw)
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val p = DesktopProfile.fromJson(obj)
                    if (p.proxyAddr.isNotEmpty()) {
                        list.add(p)
                    }
                }
            } catch (_: Exception) {
            }
        }
        // 老版本单桌面端配置自动无感迁移
        if (list.isEmpty()) {
            val legacyAddr = getCollabAddr(ctx).trim()
            if (legacyAddr.isNotEmpty()) {
                val migrated = DesktopProfile(
                    id = DesktopProfile.newId(),
                    proxyAddr = legacyAddr,
                    controlAddr = getCollabApiAddr(ctx).trim(),
                    token = getCollabToken(ctx).trim(),
                    defaultName = getCollabName(ctx).trim().ifEmpty { legacyAddr },
                    lastUsedAt = System.currentTimeMillis(),
                )
                list.add(migrated)
                saveDesktopsInternal(prefs, list, migrated.id)
            }
        }
        // 存量自动迁移去重（例如同 IP:端口 的 Qing 桌面端与无认证 HTTP 外部代理合并并继承别名）。
        if (list.size > 1) {
            val prevActive = prefs.getString(KEY_ACTIVE_DESKTOP_ID, "") ?: ""
            val (deduped, nextActive, changed) = mergeDuplicateDesktopsLocked(list, prevActive)
            if (changed) {
                saveDesktopsInternal(prefs, deduped, nextActive)
                return@synchronized deduped
            }
        }
        list
    }

    /**
     * 合并重复桌面端条目（幂等）：
     * 1. Qing 与 Qing：同 desktopId，或同归一化 proxyAddr 且至少一方缺 desktopId；
     * 2. Qing 与无认证 HTTP 外部代理：同归一化 proxyAddr 时以 Qing 为准并继承旧别名；
     * 3. 外部代理与外部代理：同归一化 proxyAddr 且同协议。
     * 带账号密码或 SOCKS5 的外部代理与 Qing 桌面端保持严格隔离，不强行吞并。
     */
    private fun mergeDuplicateDesktopsLocked(
        input: List<DesktopProfile>,
        preferredActiveId: String,
    ): Triple<List<DesktopProfile>, String, Boolean> {
        if (input.size <= 1) return Triple(input, preferredActiveId, false)

        fun shouldMerge(a: DesktopProfile, b: DesktopProfile): Boolean {
            val aDid = a.desktopId.trim().lowercase()
            val bDid = b.desktopId.trim().lowercase()
            val aAddr = DesktopProfile.normalizeProxyAddrKey(a.proxyAddr)
            val bAddr = DesktopProfile.normalizeProxyAddrKey(b.proxyAddr)

            if (a.isQingDesktop && b.isQingDesktop) {
                if (aDid.isNotEmpty() && bDid.isNotEmpty()) {
                    return aDid == bDid
                }
                return aAddr.isNotEmpty() && aAddr == bAddr
            }
            if (a.isQingDesktop && b.isPlainHttpExternal) {
                return aAddr.isNotEmpty() && aAddr == bAddr
            }
            if (b.isQingDesktop && a.isPlainHttpExternal) {
                return aAddr.isNotEmpty() && aAddr == bAddr
            }
            if (!a.isQingDesktop && !b.isQingDesktop) {
                return aAddr.isNotEmpty() &&
                    aAddr == bAddr &&
                    a.normalizedProxyType.equals(b.normalizedProxyType, ignoreCase = true)
            }
            return false
        }

        fun mergePair(a: DesktopProfile, b: DesktopProfile, activeId: String): DesktopProfile {
            // 选择主条目：Qing 优先 > 有 desktopId 优先 > 当前激活优先 > 最近使用优先。
            val aWins = when {
                a.isQingDesktop != b.isQingDesktop -> a.isQingDesktop
                a.desktopId.isNotEmpty() != b.desktopId.isNotEmpty() -> a.desktopId.isNotEmpty()
                (a.id == activeId) != (b.id == activeId) -> a.id == activeId
                else -> a.lastUsedAt >= b.lastUsedAt
            }
            val winner = if (aWins) a else b
            val loser = if (aWins) b else a

            return winner.copy(
                proxyAddr = winner.proxyAddr.ifBlank { loser.proxyAddr },
                controlAddr = if (winner.isQingDesktop) winner.controlAddr.ifBlank { loser.controlAddr } else "",
                defaultName = winner.defaultName.ifBlank { loser.defaultName },
                customName = winner.customName.ifBlank { loser.customName },
                desktopId = if (winner.isQingDesktop) winner.desktopId.ifBlank { loser.desktopId } else "",
                caSha256 = if (winner.isQingDesktop) winner.caSha256.ifBlank { loser.caSha256 } else "",
                caHashFile = if (winner.isQingDesktop) winner.caHashFile.ifBlank { loser.caHashFile } else "",
                lastUsedAt = maxOf(winner.lastUsedAt, loser.lastUsedAt),
                username = if (!winner.isQingDesktop) winner.username.ifBlank { loser.username } else "",
                passwordEnc = if (!winner.isQingDesktop) winner.passwordEnc.ifBlank { loser.passwordEnc } else "",
            )
        }

        val out = ArrayList<DesktopProfile>(input.size)
        val redirect = HashMap<String, String>()
        var changed = false

        for (item in input) {
            val matchIdx = out.indexOfFirst { shouldMerge(it, item) }
            if (matchIdx < 0) {
                out.add(item)
            } else {
                val existing = out[matchIdx]
                val merged = mergePair(existing, item, preferredActiveId)
                val loserId = if (merged.id == existing.id) item.id else existing.id
                redirect[loserId] = merged.id
                out[matchIdx] = merged
                changed = true
            }
        }

        var nextActive = preferredActiveId
        val visited = HashSet<String>()
        while (redirect.containsKey(nextActive) && visited.add(nextActive)) {
            nextActive = redirect[nextActive]!!
        }
        return Triple(out, nextActive, changed)
    }

    fun getActiveDesktopId(ctx: Context): String = synchronized(desktopLock) {
        val desktops = getDesktops(ctx)
        if (desktops.isEmpty()) return@synchronized ""
        val cur = sp(ctx).getString(KEY_ACTIVE_DESKTOP_ID, "") ?: ""
        if (cur.isNotEmpty() && desktops.any { it.id == cur }) {
            return@synchronized cur
        }
        desktops.first().id
    }

    fun getActiveDesktop(ctx: Context): DesktopProfile? = synchronized(desktopLock) {
        val desktops = getDesktops(ctx)
        if (desktops.isEmpty()) return@synchronized null
        val activeId = getActiveDesktopId(ctx)
        desktops.firstOrNull { it.id == activeId } ?: desktops.first()
    }

    fun getDesktopById(ctx: Context, id: String): DesktopProfile? = synchronized(desktopLock) {
        if (id.isBlank()) return@synchronized null
        getDesktops(ctx).firstOrNull { it.id == id }
    }

    /**
     * 获取当前协同目标展示名称：优先自定义别名 > 桌面端自有名称 > 旧字段名称 > IP:端口。
     */
    fun getActiveDesktopDisplayName(ctx: Context): String = synchronized(desktopLock) {
        val active = getActiveDesktop(ctx)
        if (active != null) return@synchronized active.displayName
        getCollabName(ctx).trim().ifEmpty { getCollabAddr(ctx).trim() }
    }

    /**
     * 获取当前活跃目标传给 Go TUN 桥接层的完整协议 URI（含协议、认证或 Qing 自定义控制端口）。
     */
    fun getActiveCollabTunSpec(ctx: Context): String = synchronized(desktopLock) {
        val active = getActiveDesktop(ctx)
        if (active != null) return@synchronized active.buildTunCollabSpec()
        getCollabAddr(ctx).trim()
    }

    private fun saveDesktopsInternal(
        prefs: SharedPreferences,
        list: List<DesktopProfile>,
        activeId: String,
    ) {
        val arr = JSONArray()
        for (d in list) {
            arr.put(d.toJson())
        }
        val active = list.firstOrNull { it.id == activeId } ?: list.firstOrNull()
        val ed = prefs.edit()
            .putString(KEY_COLLAB_DESKTOPS, arr.toString())
            .putString(KEY_ACTIVE_DESKTOP_ID, active?.id ?: "")
        if (active != null) {
            ed.putString(KEY_COLLAB_ADDR, active.proxyAddr)
                .putString(KEY_COLLAB_API_ADDR, active.effectiveControlAddr)
                .putString(KEY_COLLAB_TOKEN, active.token)
                .putString(KEY_COLLAB_NAME, active.displayName)
        } else {
            ed.putString(KEY_COLLAB_ADDR, "")
                .putString(KEY_COLLAB_API_ADDR, "")
                .putString(KEY_COLLAB_TOKEN, "")
                .putString(KEY_COLLAB_NAME, "")
        }
        // 在锁内同步 commit，确保跨线程读取与后续写入严格按序可见，绝不丢自定义名称或回滚旧 IP。
        ed.commit()
    }

    /**
     * 新增或更新一台桌面端 / 外部代理：
     * - 严格按类型隔离（Qing 桌面端与外部代理绝不跨类型覆写/吞并）；
     * - Qing 桌面端按 id -> desktopId -> 同类型空 desktopId 的 proxyAddr 匹配；
     * - 外部代理按 id -> 同类型同协议 proxyAddr 匹配，密码经 Android Keystore 加密落盘。
     */
    fun upsertDesktop(
        ctx: Context,
        proxyAddr: String,
        controlAddr: String,
        token: String = "",
        defaultName: String,
        desktopId: String = "",
        caSha256: String = "",
        caHashFile: String = "",
        customName: String? = null,
        id: String? = null,
        setActive: Boolean = true,
        kind: String = KIND_QING,
        proxyType: String = PROXY_TYPE_HTTP,
        username: String? = null,
        password: String? = null,
        clearPassword: Boolean = false,
    ): DesktopProfile = synchronized(desktopLock) {
        val prefs = sp(ctx)
        val list = getDesktops(ctx).toMutableList()
        val normKind = if (kind == KIND_GENERIC) KIND_GENERIC else KIND_QING
        val isGen = normKind == KIND_GENERIC
        val normProxyType = if (isGen) DesktopProfile.normalizeProxyType(proxyType) else PROXY_TYPE_HTTP
        val normDesktopId = if (isGen) "" else desktopId.trim()
        val normSha = if (isGen) "" else caSha256.trim().replace(":", "").uppercase()
        val normProxy = proxyAddr.trim()
        val normCtrl = if (isGen) "" else controlAddr.trim()
        val normDefault = defaultName.trim().ifEmpty { normProxy }
        val normId = id?.trim().orEmpty()
        val normUser = if (isGen) username?.trim() else ""

        val normProxyKey = DesktopProfile.normalizeProxyAddrKey(normProxy)
        val normHostKey = DesktopProfile.extractHostKey(normProxy)
        val matchIdx = when {
            normId.isNotEmpty() -> list.indexOfFirst { it.id == normId }
            !isGen && normDesktopId.isNotEmpty() -> {
                val byDid = list.indexOfFirst {
                    it.isQingDesktop && it.desktopId.isNotEmpty() && it.desktopId.equals(normDesktopId, ignoreCase = true)
                }
                if (byDid >= 0) {
                    byDid
                } else if (normProxyKey.isNotEmpty()) {
                    // 优先按同 IP:端口 原地命中既有 Qing 桌面端（即便对端重置了 desktopId），
                    // 其次按同主机 IP 命中 Qing 桌面端，最后兜底升级同地址无认证 HTTP 外部代理。
                    val byQingAddr = list.indexOfFirst {
                        it.isQingDesktop && DesktopProfile.normalizeProxyAddrKey(it.proxyAddr) == normProxyKey
                    }
                    if (byQingAddr >= 0) {
                        byQingAddr
                    } else {
                        val byQingHost = if (normHostKey.isNotEmpty()) {
                            list.indexOfFirst {
                                it.isQingDesktop && DesktopProfile.extractHostKey(it.proxyAddr) == normHostKey
                            }
                        } else {
                            -1
                        }
                        if (byQingHost >= 0) {
                            byQingHost
                        } else {
                            list.indexOfFirst {
                                it.isPlainHttpExternal &&
                                    DesktopProfile.normalizeProxyAddrKey(it.proxyAddr) == normProxyKey
                            }
                        }
                    }
                } else {
                    -1
                }
            }
            !isGen && normProxyKey.isNotEmpty() -> {
                val byQing = list.indexOfFirst {
                    it.isQingDesktop && DesktopProfile.normalizeProxyAddrKey(it.proxyAddr) == normProxyKey
                }
                if (byQing >= 0) {
                    byQing
                } else {
                    val byQingHost = if (normHostKey.isNotEmpty()) {
                        list.indexOfFirst {
                            it.isQingDesktop && DesktopProfile.extractHostKey(it.proxyAddr) == normHostKey
                        }
                    } else {
                        -1
                    }
                    if (byQingHost >= 0) {
                        byQingHost
                    } else {
                        list.indexOfFirst {
                            it.isPlainHttpExternal &&
                                DesktopProfile.normalizeProxyAddrKey(it.proxyAddr) == normProxyKey
                        }
                    }
                }
            }
            isGen && normProxyKey.isNotEmpty() -> list.indexOfFirst {
                !it.isQingDesktop &&
                    DesktopProfile.normalizeProxyAddrKey(it.proxyAddr) == normProxyKey &&
                    it.normalizedProxyType.equals(normProxyType, ignoreCase = true)
            }
            else -> -1
        }

        fun resolvePasswordEnc(oldEnc: String): String {
            if (!isGen) return ""
            if (clearPassword) return ""
            if (!password.isNullOrEmpty()) {
                return try {
                    QingKeystoreCipher.encrypt(password)
                } catch (_: Exception) {
                    ""
                }
            }
            return oldEnc
        }

        val now = System.currentTimeMillis()
        val saved = if (matchIdx >= 0) {
            val old = list[matchIdx]
            val incomingCustom = customName?.trim()
            val updated = old.copy(
                proxyAddr = normProxy.ifEmpty { old.proxyAddr },
                controlAddr = if (isGen) "" else normCtrl.ifEmpty { old.controlAddr },
                token = "",
                defaultName = normDefault.ifEmpty { old.defaultName },
                customName = if (incomingCustom != null) {
                    if (normId.isNotEmpty()) incomingCustom else if (incomingCustom.isNotEmpty()) incomingCustom else old.customName
                } else {
                    old.customName
                },
                desktopId = if (isGen) "" else normDesktopId.ifEmpty { old.desktopId },
                caSha256 = if (isGen) "" else normSha.ifEmpty { old.caSha256 },
                caHashFile = if (isGen) "" else caHashFile.trim().ifEmpty { old.caHashFile },
                lastUsedAt = now,
                kind = normKind,
                proxyType = normProxyType,
                username = if (!isGen) "" else (normUser ?: old.username),
                passwordEnc = resolvePasswordEnc(old.passwordEnc),
            )
            list[matchIdx] = updated
            // 桌面端 desktopId 刷新时，将同旧 desktopId 的其余多网卡记录一并迁移，交由去重合并消除僵尸分组。
            if (!isGen &&
                old.desktopId.isNotEmpty() &&
                normDesktopId.isNotEmpty() &&
                !old.desktopId.equals(normDesktopId, ignoreCase = true)
            ) {
                for (i in list.indices) {
                    if (i != matchIdx &&
                        list[i].isQingDesktop &&
                        list[i].desktopId.equals(old.desktopId, ignoreCase = true)
                    ) {
                        list[i] = list[i].copy(desktopId = normDesktopId)
                    }
                }
            }
            updated
        } else {
            val created = DesktopProfile(
                id = if (normId.isNotEmpty()) normId else DesktopProfile.newId(),
                proxyAddr = normProxy,
                controlAddr = normCtrl,
                token = "",
                defaultName = normDefault,
                customName = customName?.trim().orEmpty(),
                desktopId = normDesktopId,
                caSha256 = normSha,
                caHashFile = if (isGen) "" else caHashFile.trim(),
                lastUsedAt = now,
                kind = normKind,
                proxyType = normProxyType,
                username = if (!isGen) "" else normUser.orEmpty(),
                passwordEnc = resolvePasswordEnc(""),
            )
            list.add(0, created)
            created
        }

        val desiredActiveId = if (setActive) saved.id else getActiveDesktopId(ctx).ifEmpty { saved.id }
        val (deduped, nextActiveId, _) = mergeDuplicateDesktopsLocked(list, desiredActiveId)
        val finalSaved = deduped.firstOrNull { it.id == saved.id }
            ?: deduped.firstOrNull { it.id == nextActiveId }
            ?: saved
        saveDesktopsInternal(prefs, deduped, nextActiveId)
        finalSaved
    }

    fun selectDesktop(ctx: Context, id: String): DesktopProfile? = synchronized(desktopLock) {
        val prefs = sp(ctx)
        val list = getDesktops(ctx).toMutableList()
        val idx = list.indexOfFirst { it.id == id }
        if (idx < 0) return@synchronized null
        val updated = list[idx].copy(lastUsedAt = System.currentTimeMillis())
        list[idx] = updated
        saveDesktopsInternal(prefs, list, updated.id)
        updated
    }

    fun renameDesktop(ctx: Context, id: String, customName: String): DesktopProfile? = synchronized(desktopLock) {
        val prefs = sp(ctx)
        val list = getDesktops(ctx).toMutableList()
        val idx = list.indexOfFirst { it.id == id }
        if (idx < 0) return@synchronized null
        val updated = list[idx].copy(customName = customName.trim())
        list[idx] = updated
        val activeId = getActiveDesktopId(ctx)
        saveDesktopsInternal(prefs, list, activeId)
        updated
    }

    fun updateDesktopCertMeta(
        ctx: Context,
        idOrControlAddr: String,
        caSha256: String,
        caHashFile: String,
    ) = synchronized(desktopLock) {
        val prefs = sp(ctx)
        val list = getDesktops(ctx).toMutableList()
        val normSha = caSha256.trim().replace(":", "").uppercase()
        val key = idOrControlAddr.trim()
        if (key.isEmpty()) return@synchronized
        var idx = list.indexOfFirst { it.id == key }
        if (idx < 0) {
            idx = list.indexOfFirst {
                it.effectiveControlAddr.equals(key, ignoreCase = true) ||
                    it.proxyAddr.equals(key, ignoreCase = true)
            }
        }
        if (idx < 0) return@synchronized
        list[idx] = list[idx].copy(
            caSha256 = normSha.ifEmpty { list[idx].caSha256 },
            caHashFile = caHashFile.trim().ifEmpty { list[idx].caHashFile },
        )
        saveDesktopsInternal(prefs, list, getActiveDesktopId(ctx))
    }

    /**
     * 远程唤起桌面端抓包返回了新的代理监听端口或身份元数据时，按 targetId 原位刷新该条目，
     * 绝不修改主机 IP，也不会在用户已切换目标时误改其他桌面端。
     */
    fun updateDesktopProxyPort(
        ctx: Context,
        targetId: String,
        proxyPort: Int,
        expectedDesktopId: String = "",
    ): DesktopProfile? = synchronized(desktopLock) {
        if (proxyPort <= 0 || targetId.isBlank()) return@synchronized null
        val prefs = sp(ctx)
        val list = getDesktops(ctx).toMutableList()
        val idx = list.indexOfFirst { it.id == targetId }
        if (idx < 0) return@synchronized null
        val cur = list[idx]
        val normDid = expectedDesktopId.trim()
        val base = cur.proxyAddr.ifBlank { cur.effectiveControlAddr }
        val nextProxy = CollabControlClient.replacePort(base, proxyPort)
        val didChanged = normDid.isNotEmpty() && !cur.desktopId.equals(normDid, ignoreCase = true)
        if ((nextProxy.isBlank() || nextProxy == cur.proxyAddr) && !didChanged) {
            return@synchronized null
        }
        val updated = cur.copy(
            proxyAddr = if (nextProxy.isNotBlank()) nextProxy else cur.proxyAddr,
            desktopId = if (didChanged) normDid else cur.desktopId,
        )
        list[idx] = updated
        if (didChanged && cur.desktopId.isNotEmpty()) {
            for (i in list.indices) {
                if (i != idx &&
                    list[i].isQingDesktop &&
                    list[i].desktopId.equals(cur.desktopId, ignoreCase = true)
                ) {
                    list[i] = list[i].copy(desktopId = normDid)
                }
            }
        }
        val (deduped, nextActiveId, _) = mergeDuplicateDesktopsLocked(list, getActiveDesktopId(ctx))
        val finalUpdated = deduped.firstOrNull { it.id == updated.id }
            ?: deduped.firstOrNull { it.id == nextActiveId }
            ?: updated
        saveDesktopsInternal(prefs, deduped, nextActiveId)
        finalUpdated
    }

    /**
     * 按 targetId 原位更新指定桌面端的端点与元数据（用于确认新 IP，或直连探测同步最新 desktopId/端口/名称/CA）。
     * - 校验 targetId 精确存在；
     * - 若 desktopId 发生刷新，同步迁移同旧 desktopId 的其余多网卡记录并去重，避免留下僵尸分组；
     * - 完整保留用户 customName 与 token，且不擅自变更 activeDesktopId。
     */
    fun updateDesktopEndpoints(
        ctx: Context,
        targetId: String,
        proxyAddr: String,
        controlAddr: String,
        defaultName: String = "",
        desktopId: String = "",
        caSha256: String = "",
        caHashFile: String = "",
    ): DesktopProfile? = synchronized(desktopLock) {
        val normProxy = proxyAddr.trim()
        val normCtrl = controlAddr.trim()
        if (targetId.isBlank() || (normProxy.isEmpty() && normCtrl.isEmpty())) return@synchronized null
        val prefs = sp(ctx)
        val list = getDesktops(ctx).toMutableList()
        val idx = list.indexOfFirst { it.id == targetId }
        if (idx < 0) return@synchronized null
        val cur = list[idx]
        val normDid = desktopId.trim()
        val normSha = caSha256.trim().replace(":", "").uppercase()
        val updated = cur.copy(
            proxyAddr = normProxy.ifEmpty { cur.proxyAddr },
            controlAddr = normCtrl.ifEmpty { cur.controlAddr },
            defaultName = defaultName.trim().ifEmpty { cur.defaultName },
            desktopId = normDid.ifEmpty { cur.desktopId },
            caSha256 = normSha.ifEmpty { cur.caSha256 },
            caHashFile = caHashFile.trim().ifEmpty { cur.caHashFile },
            lastUsedAt = System.currentTimeMillis(),
        )
        list[idx] = updated
        if (cur.isQingDesktop &&
            cur.desktopId.isNotEmpty() &&
            normDid.isNotEmpty() &&
            !cur.desktopId.equals(normDid, ignoreCase = true)
        ) {
            for (i in list.indices) {
                if (i != idx &&
                    list[i].isQingDesktop &&
                    list[i].desktopId.equals(cur.desktopId, ignoreCase = true)
                ) {
                    list[i] = list[i].copy(desktopId = normDid)
                }
            }
        }
        val (deduped, nextActiveId, _) = mergeDuplicateDesktopsLocked(list, getActiveDesktopId(ctx))
        val finalUpdated = deduped.firstOrNull { it.id == updated.id }
            ?: deduped.firstOrNull { it.id == nextActiveId }
            ?: updated
        saveDesktopsInternal(prefs, deduped, nextActiveId)
        finalUpdated
    }

    fun deleteDesktop(ctx: Context, id: String): Boolean = synchronized(desktopLock) {
        val prefs = sp(ctx)
        val list = getDesktops(ctx).toMutableList()
        val removed = list.removeAll { it.id == id }
        if (!removed) return@synchronized false
        val prevActive = prefs.getString(KEY_ACTIVE_DESKTOP_ID, "") ?: ""
        val nextActive = if (prevActive == id) (list.firstOrNull()?.id ?: "") else prevActive
        saveDesktopsInternal(prefs, list, nextActive)
        if (list.isEmpty() && getMode(ctx) == MODE_COLLABORATIVE) {
            setMode(ctx, MODE_STANDALONE)
        }
        true
    }

    fun getFilterMode(ctx: Context): String =
        sp(ctx).getString(KEY_FILTER_MODE, FILTER_ALL) ?: FILTER_ALL

    fun setFilterMode(ctx: Context, mode: String) {
        val m = when (mode) {
            FILTER_WHITELIST, FILTER_BLACKLIST -> mode
            else -> FILTER_ALL
        }
        sp(ctx).edit().putString(KEY_FILTER_MODE, m).apply()
    }

    fun getFilterPackages(ctx: Context): Set<String> =
        sp(ctx).getStringSet(KEY_FILTER_PACKAGES, emptySet())?.toSet() ?: emptySet()

    fun setFilterPackages(ctx: Context, pkgs: Collection<String>) {
        sp(ctx).edit().putStringSet(KEY_FILTER_PACKAGES, pkgs.toSet()).apply()
    }

    fun isBlockQuic(ctx: Context): Boolean =
        sp(ctx).getBoolean(KEY_BLOCK_QUIC, true)

    fun setBlockQuic(ctx: Context, enabled: Boolean) {
        sp(ctx).edit().putBoolean(KEY_BLOCK_QUIC, enabled).apply()
    }

    fun isCaptureIpv6(ctx: Context): Boolean =
        sp(ctx).getBoolean(KEY_CAPTURE_IPV6, false)

    fun setCaptureIpv6(ctx: Context, enabled: Boolean) {
        sp(ctx).edit().putBoolean(KEY_CAPTURE_IPV6, enabled).apply()
    }

    fun getDnsServer(ctx: Context): String =
        sp(ctx).getString(KEY_DNS_SERVER, "223.5.5.5") ?: "223.5.5.5"

    fun setDnsServer(ctx: Context, dns: String) {
        val v = dns.trim().ifEmpty { "223.5.5.5" }
        sp(ctx).edit().putString(KEY_DNS_SERVER, v).apply()
    }

    fun getUpstreamProxy(ctx: Context): String =
        sp(ctx).getString(KEY_UPSTREAM_PROXY, "") ?: ""

    fun setUpstreamProxy(ctx: Context, url: String) {
        sp(ctx).edit().putString(KEY_UPSTREAM_PROXY, url.trim()).apply()
    }

    fun isCapturing(ctx: Context): Boolean =
        sp(ctx).getBoolean(KEY_CAPTURING, false)

    fun setCapturing(ctx: Context, running: Boolean) {
        sp(ctx).edit().putBoolean(KEY_CAPTURING, running).apply()
    }

    fun isBatteryOptDismissed(ctx: Context): Boolean =
        sp(ctx).getBoolean(KEY_BATTERY_OPT_DISMISSED, false)

    fun setBatteryOptDismissed(ctx: Context, dismissed: Boolean) {
        sp(ctx).edit().putBoolean(KEY_BATTERY_OPT_DISMISSED, dismissed).apply()
    }

    fun isMcpLanEnabled(ctx: Context): Boolean =
        sp(ctx).getBoolean(KEY_MCP_LAN_ENABLED, false)

    fun setMcpLanEnabled(ctx: Context, enabled: Boolean) {
        sp(ctx).edit().putBoolean(KEY_MCP_LAN_ENABLED, enabled).apply()
    }

    fun getMcpLanPort(ctx: Context): Int {
        val p = sp(ctx).getInt(KEY_MCP_LAN_PORT, 19002)
        return if (p in 1..65535) p else 19002
    }

    fun setMcpLanPort(ctx: Context, port: Int) {
        val p = if (port in 1..65535) port else 19002
        sp(ctx).edit().putInt(KEY_MCP_LAN_PORT, p).apply()
    }

    fun getAppLocale(ctx: Context): String =
        sp(ctx).getString(KEY_APP_LOCALE, "system") ?: "system"

    fun setAppLocale(ctx: Context, mode: String) {
        sp(ctx).edit().putString(KEY_APP_LOCALE, QingLocaleHelper.normalizeMode(mode)).apply()
    }

    fun getUpdateSource(ctx: Context): String {
        val raw = sp(ctx).getString(KEY_UPDATE_SOURCE, "auto")?.trim()?.lowercase().orEmpty()
        return when (raw) {
            "auto", "cn", "github", "custom" -> raw
            else -> "auto"
        }
    }

    fun setUpdateSource(ctx: Context, source: String) {
        val norm = when (source.trim().lowercase()) {
            "cn", "github", "custom" -> source.trim().lowercase()
            else -> "auto"
        }
        sp(ctx).edit().putString(KEY_UPDATE_SOURCE, norm).apply()
    }

    fun getUpdateCustomMirror(ctx: Context): String =
        sp(ctx).getString(KEY_UPDATE_CUSTOM_MIRROR, "")?.trim().orEmpty()

    fun setUpdateCustomMirror(ctx: Context, prefix: String) {
        sp(ctx).edit().putString(KEY_UPDATE_CUSTOM_MIRROR, prefix.trim()).apply()
    }

    // ---- 非模块 Root 系统直装记录（绑定内核 boot_id 与系统 BOOT_COUNT 双轨，重启后自动失效） ----

    private fun readKernelBootId(kernelBootId: String = ""): String {
        val kBoot = kernelBootId.trim()
        if (kBoot.isNotEmpty() && !kBoot.equals("unknown", ignoreCase = true)) {
            return kBoot
        }
        return try {
            val f = java.io.File("/proc/sys/kernel/random/boot_id")
            if (f.canRead()) f.readText().trim() else ""
        } catch (_: Exception) {
            ""
        }
    }

    private fun readBootCount(ctx: Context): Int {
        return try {
            android.provider.Settings.Global.getInt(
                ctx.contentResolver,
                android.provider.Settings.Global.BOOT_COUNT,
                -1,
            )
        } catch (_: Exception) {
            -1
        }
    }

    private fun formatLegacyBootId(kernelBootId: String, bootCount: Int): String {
        if (kernelBootId.isNotEmpty()) return "kboot:$kernelBootId"
        if (bootCount >= 0) return "boot:$bootCount"
        return ""
    }

    /**
     * 判断已保存的直装记录是否属于本次开机会话：
     * - 仅同类标识互相比对（kernelBootId 对 kernelBootId，bootCount 对 bootCount），
     *   避免 Android 14+ SELinux 禁止普通进程读 /proc/sys/kernel/random/boot_id 时
     *   把 kboot:<uuid> 与 boot:<count> 跨类型误判为重启而清空直装记录。
     */
    internal fun evaluateDirectBootSession(
        savedKernelBoot: String,
        savedBootCount: Int,
        curKernelBoot: String,
        curBootCount: Int,
    ): BootSessionMatch {
        if (curKernelBoot.isNotEmpty() && savedKernelBoot.isNotEmpty()) {
            return if (curKernelBoot == savedKernelBoot) BootSessionMatch.SAME else BootSessionMatch.REBOOTED
        }
        if (curBootCount >= 0 && savedBootCount >= 0) {
            return if (curBootCount == savedBootCount) BootSessionMatch.SAME else BootSessionMatch.REBOOTED
        }
        return BootSessionMatch.UNKNOWN
    }

    internal enum class BootSessionMatch { SAME, REBOOTED, UNKNOWN }

    fun getDirectSystemCerts(ctx: Context, kernelBootId: String = ""): Map<String, String> = synchronized(desktopLock) {
        val prefs = sp(ctx)
        val raw = prefs.getString(KEY_DIRECT_SYSTEM_CERTS, "") ?: ""
        if (raw.isEmpty()) return@synchronized emptyMap()
        val curKernelBoot = readKernelBootId(kernelBootId)
        val curBootCount = readBootCount(ctx)
        try {
            val obj = JSONObject(raw)
            val legacyBoot = obj.optString("bootId", "").trim()
            val savedKernelBoot = obj.optString("kernelBootId", "").trim().ifEmpty {
                if (legacyBoot.startsWith("kboot:")) legacyBoot.removePrefix("kboot:").trim() else ""
            }
            val savedBootCount = if (obj.has("bootCount")) {
                obj.optInt("bootCount", -1)
            } else if (legacyBoot.startsWith("boot:")) {
                legacyBoot.removePrefix("boot:").trim().toIntOrNull() ?: -1
            } else {
                -1
            }

            when (evaluateDirectBootSession(savedKernelBoot, savedBootCount, curKernelBoot, curBootCount)) {
                BootSessionMatch.REBOOTED -> {
                    prefs.edit().remove(KEY_DIRECT_SYSTEM_CERTS).apply()
                    return@synchronized emptyMap()
                }
                BootSessionMatch.UNKNOWN -> {
                    // 无法确认是否重启（例如老记录仅有 kboot 而当前调用无 Root 读不到 boot_id）：
                    // 保守不清空存储，避免一次无 Root 检测永久丢弃本次开机直装记录。
                    return@synchronized emptyMap()
                }
                BootSessionMatch.SAME -> {
                    // 若是旧单字段记录且现已拿到另一轨标识，顺手回填双轨字段
                    if ((savedKernelBoot.isEmpty() && curKernelBoot.isNotEmpty()) ||
                        (savedBootCount < 0 && curBootCount >= 0)
                    ) {
                        val mergedKernel = savedKernelBoot.ifEmpty { curKernelBoot }
                        val mergedCount = if (savedBootCount >= 0) savedBootCount else curBootCount
                        obj.put("bootId", formatLegacyBootId(mergedKernel, mergedCount))
                        if (mergedKernel.isNotEmpty()) obj.put("kernelBootId", mergedKernel)
                        if (mergedCount >= 0) obj.put("bootCount", mergedCount)
                        prefs.edit().putString(KEY_DIRECT_SYSTEM_CERTS, obj.toString()).apply()
                    }
                }
            }

            val certsObj = obj.optJSONObject("certs") ?: return@synchronized emptyMap()
            val out = LinkedHashMap<String, String>()
            val keys = certsObj.keys()
            while (keys.hasNext()) {
                val rawKey = keys.next()
                val k = rawKey.replace(":", "").trim().uppercase()
                val v = certsObj.optString(rawKey, "")
                if (k.isNotEmpty()) out[k] = v
            }
            out
        } catch (_: Exception) {
            emptyMap()
        }
    }

    fun recordDirectSystemCert(
        ctx: Context,
        sha256Compact: String,
        fileName: String,
        kernelBootId: String = "",
    ) {
        val key = sha256Compact.replace(":", "").trim().uppercase()
        if (key.isEmpty()) return
        synchronized(desktopLock) {
            val curKernelBoot = readKernelBootId(kernelBootId)
            val curBootCount = readBootCount(ctx)
            val existing = getDirectSystemCerts(ctx, kernelBootId).toMutableMap()
            existing[key] = fileName.trim()
            val certsObj = JSONObject()
            for ((k, v) in existing) certsObj.put(k, v)
            val root = JSONObject().apply {
                put("bootId", formatLegacyBootId(curKernelBoot, curBootCount))
                if (curKernelBoot.isNotEmpty()) put("kernelBootId", curKernelBoot)
                if (curBootCount >= 0) put("bootCount", curBootCount)
                put("certs", certsObj)
            }
            sp(ctx).edit().putString(KEY_DIRECT_SYSTEM_CERTS, root.toString()).apply()
        }
    }

    fun removeDirectSystemCertRecord(
        ctx: Context,
        sha256Compact: String,
        kernelBootId: String = "",
    ) {
        val key = sha256Compact.replace(":", "").trim().uppercase()
        if (key.isEmpty()) return
        synchronized(desktopLock) {
            val prefs = sp(ctx)
            val curKernelBoot = readKernelBootId(kernelBootId)
            val curBootCount = readBootCount(ctx)
            val existing = getDirectSystemCerts(ctx, kernelBootId).toMutableMap()
            if (existing.remove(key) == null) return
            if (existing.isEmpty()) {
                prefs.edit().remove(KEY_DIRECT_SYSTEM_CERTS).apply()
            } else {
                val certsObj = JSONObject()
                for ((k, v) in existing) certsObj.put(k, v)
                val root = JSONObject().apply {
                    put("bootId", formatLegacyBootId(curKernelBoot, curBootCount))
                    if (curKernelBoot.isNotEmpty()) put("kernelBootId", curKernelBoot)
                    if (curBootCount >= 0) put("bootCount", curBootCount)
                    put("certs", certsObj)
                }
                prefs.edit().putString(KEY_DIRECT_SYSTEM_CERTS, root.toString()).apply()
            }
        }
    }

    fun toMap(ctx: Context): Map<String, Any> = synchronized(desktopLock) {
        val desktops = getDesktops(ctx)
        val activeId = getActiveDesktopId(ctx)
        val displayName = getActiveDesktopDisplayName(ctx)
        mapOf(
            "mode" to getMode(ctx),
            "collabAddr" to getCollabAddr(ctx),
            "collabApiAddr" to getCollabApiAddr(ctx),
            "collabToken" to getCollabToken(ctx),
            "collabName" to displayName,
            "activeDesktopId" to activeId,
            "desktops" to desktops.map { it.toMap() },
            "deviceId" to getDeviceId(ctx),
            "filterMode" to getFilterMode(ctx),
            "filterPackages" to getFilterPackages(ctx).sorted(),
            "blockQuic" to isBlockQuic(ctx),
            "captureIpv6" to isCaptureIpv6(ctx),
            "dnsServer" to getDnsServer(ctx),
            "upstreamProxy" to getUpstreamProxy(ctx),
            "capturing" to isCapturing(ctx),
            "batteryOptDismissed" to isBatteryOptDismissed(ctx),
            "mcpLanEnabled" to isMcpLanEnabled(ctx),
            "mcpLanPort" to getMcpLanPort(ctx),
        )
    }
}
