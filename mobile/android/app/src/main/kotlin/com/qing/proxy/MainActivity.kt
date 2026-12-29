package com.qing.proxy

import android.Manifest
import android.app.Activity
import android.app.StatusBarManager
import android.content.ClipData
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.Icon
import android.net.Uri
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.storage.StorageManager
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import androidx.core.content.FileProvider
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.URI
import java.net.URL
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class MainActivity : FlutterActivity() {

    companion object {
        private const val METHOD_CHANNEL = "com.qing.proxy/native"
        private const val EVENT_CHANNEL = "com.qing.proxy/events"
        private const val CERT_PROGRESS_CHANNEL = "com.qing.proxy/cert_progress"
        private const val REQ_VPN_CONSENT = 4001
        private const val REQ_POST_NOTIF = 4002
        private const val REQ_PICK_FILE = 4003
        private const val REQ_PICK_BINARY_FILE = 4004
        private const val REQ_BATTERY_OPT = 4005
        private const val REQ_NOTIF_SETTINGS = 4006
        private const val REQ_PICK_FOLDER = 4007
        private const val REQ_ALL_FILES_ACCESS = 4008
        private const val REQ_LEGACY_STORAGE = 4009
        private const val REQ_INSTALL_PACKAGES = 4010

        const val EXTRA_OPEN_ROUTE = "open_route"
        private val ALLOWED_NOTICE_FILES = setOf("LICENSE", "THIRD_PARTY_NOTICES.md")
    }

    @Volatile
    private var cachedAppIconPngBase64: String? = null

    private val mainHandler = Handler(Looper.getMainLooper())
    private val bgExec = Executors.newCachedThreadPool()
    // 图标读取专用小线程池，避免首屏同时并发十几个线程解码与写盘
    private val iconExec = Executors.newFixedThreadPool(3)
    private var eventSink: EventChannel.EventSink? = null
    @Volatile
    private var certProgressSink: EventChannel.EventSink? = null
    private var pendingStartResult: MethodChannel.Result? = null
    private var pendingPickFileResult: MethodChannel.Result? = null
    private var pendingPickBinaryResult: MethodChannel.Result? = null
    private var pendingPickFolderResult: MethodChannel.Result? = null
    private var pendingAllFilesResult: MethodChannel.Result? = null
    private var pendingLegacyStorageResult: MethodChannel.Result? = null
    @Volatile
    private var pendingRoute: String = ""
    @Volatile
    private var pendingInstallApkPath: String = ""

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        NetworkMonitor.start(applicationContext)
        bgExec.execute { UpdateManager.cleanupOldUpdates(applicationContext) }
        if (!QingVpnService.running.get()) {
            QingPrefs.setCapturing(applicationContext, false)
        }
        QingTileService.requestRefresh(applicationContext)
        captureRouteFromIntent(intent)
        requestNotificationPermissionIfNeeded()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        captureRouteFromIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        pushStateSnapshotAsync()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (QingPrefs.getAppLocale(applicationContext) == "system") {
            QingTileService.requestRefresh(applicationContext)
            QingOverlayService.refreshLocale(applicationContext)
            QingVpnService.refreshLocale(applicationContext)
            pushStateSnapshotAsync()
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            // 系统权限/电池优化对话框关闭时不一定完整触发 onResume，且部分 ROM 异步落盘有百毫秒延迟。
            pushStateSnapshotAsync()
            mainHandler.postDelayed({ pushStateSnapshotAsync() }, 400L)
        }
    }

    private fun pushStateSnapshotAsync() {
        if (eventSink == null) return
        bgExec.execute {
            val snap = QingVpnService.buildStateSnapshot(applicationContext)
            mainHandler.post { eventSink?.success(snap) }
        }
    }

    private fun captureRouteFromIntent(intent: Intent?) {
        val r = intent?.getStringExtra(EXTRA_OPEN_ROUTE).orEmpty()
        if (r.isNotEmpty()) {
            pendingRoute = r
            bgExec.execute {
                val snap = QingVpnService.buildStateSnapshot(applicationContext, r)
                mainHandler.post { eventSink?.success(snap) }
            }
        }
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)

        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, METHOD_CHANNEL)
            .setMethodCallHandler { call, result ->
                handleMethod(call, result)
            }

        EventChannel(flutterEngine.dartExecutor.binaryMessenger, EVENT_CHANNEL)
            .setStreamHandler(object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                    eventSink = events
                    QingVpnService.setStateListener { snapshot ->
                        mainHandler.post {
                            eventSink?.success(snapshot)
                        }
                    }
                    NetworkMonitor.setIdleListener {
                        pushStateSnapshotAsync()
                    }
                    bgExec.execute {
                        val snap = QingVpnService.buildStateSnapshot(applicationContext)
                        mainHandler.post { eventSink?.success(snap) }
                    }
                }

                override fun onCancel(arguments: Any?) {
                    eventSink = null
                    QingVpnService.setStateListener(null)
                    NetworkMonitor.setIdleListener(null)
                }
            })

        EventChannel(flutterEngine.dartExecutor.binaryMessenger, CERT_PROGRESS_CHANNEL)
            .setStreamHandler(object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                    certProgressSink = events
                }

                override fun onCancel(arguments: Any?) {
                    certProgressSink = null
                }
            })
    }

    private fun emitCertProgress(opType: String, stage: String, progress: Double, detail: String = "") {
        val sink = certProgressSink ?: return
        val payload = mapOf(
            "opType" to opType,
            "stage" to stage,
            "progress" to progress.coerceIn(0.0, 1.0),
            "detail" to detail,
        )
        mainHandler.post {
            try {
                sink.success(payload)
            } catch (_: Exception) {
            }
        }
    }

    private fun handleMethod(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "ensureCoreStarted" -> bgExec.execute {
                try {
                    QingVpnService.ensureCoreStarted(applicationContext)
                    val snap = QingVpnService.buildStateSnapshot(applicationContext)
                    mainHandler.post { result.success(snap) }
                } catch (e: Exception) {
                    mainHandler.post { result.error("CORE_ERR", e.message, null) }
                }
            }

            "getStatus" -> bgExec.execute {
                val snap = QingVpnService.buildStateSnapshot(applicationContext)
                mainHandler.post { result.success(snap) }
            }

            "getPrefs" -> {
                result.success(QingPrefs.toMap(applicationContext))
            }

            "setMcpLan" -> bgExec.execute {
                val args = call.arguments as? Map<*, *> ?: emptyMap<String, Any>()
                val enabled = args["enabled"] as? Boolean ?: false
                val port = (args["port"] as? Number)?.toInt() ?: QingPrefs.getMcpLanPort(applicationContext)
                val autoToken = (args["autoEnableToken"] as? Boolean) ?: true
                try {
                    QingVpnService.ensureCoreStarted(applicationContext)
                    val raw = QingCoreJni.nativeSetMCPLan(enabled, port, autoToken)
                    val obj = try { org.json.JSONObject(raw) } catch (_: Exception) { org.json.JSONObject() }
                    if (obj.optBoolean("ok", false)) {
                        QingPrefs.setMcpLanEnabled(applicationContext, enabled)
                        QingPrefs.setMcpLanPort(applicationContext, port)
                    }
                    val snap = QingVpnService.buildStateSnapshot(applicationContext)
                    mainHandler.post {
                        result.success(mapOf("raw" to raw, "status" to snap))
                    }
                } catch (e: Exception) {
                    mainHandler.post { result.error("MCP_LAN_ERR", e.message, null) }
                }
            }

            "savePrefs" -> {
                val args = call.arguments as? Map<*, *> ?: emptyMap<String, Any>()
                var modeOrTargetChanged = false
                var tunOptionsChanged = false
                (args["mode"] as? String)?.let {
                    QingPrefs.setMode(this, it)
                    modeOrTargetChanged = true
                }
                (args["collabAddr"] as? String)?.let {
                    QingPrefs.setCollabAddr(this, it)
                    modeOrTargetChanged = true
                }
                (args["collabApiAddr"] as? String)?.let {
                    QingPrefs.setCollabApiAddr(this, it)
                    modeOrTargetChanged = true
                }
                (args["collabToken"] as? String)?.let { QingPrefs.setCollabToken(this, it) }
                (args["collabName"] as? String)?.let { QingPrefs.setCollabName(this, it) }
                (args["filterMode"] as? String)?.let { QingPrefs.setFilterMode(this, it) }
                (args["filterPackages"] as? List<*>)?.let { list ->
                    QingPrefs.setFilterPackages(this, list.filterIsInstance<String>())
                }
                (args["blockQuic"] as? Boolean)?.let {
                    QingPrefs.setBlockQuic(this, it)
                    tunOptionsChanged = true
                }
                (args["captureIpv6"] as? Boolean)?.let {
                    QingPrefs.setCaptureIpv6(this, it)
                    tunOptionsChanged = true
                }
                (args["dnsServer"] as? String)?.let {
                    QingPrefs.setDnsServer(this, it)
                    tunOptionsChanged = true
                }
                (args["mcpLanEnabled"] as? Boolean)?.let { QingPrefs.setMcpLanEnabled(this, it) }
                (args["mcpLanPort"] as? Number)?.let { QingPrefs.setMcpLanPort(this, it.toInt()) }
                // 仅同步上游代理展示摘要到 QingPrefs，不再调用 nativeSetUpstreamProxy 覆盖 Go 内核 config.json。
                (args["upstreamProxy"] as? String)?.let { u ->
                    QingPrefs.setUpstreamProxy(this, u)
                }
                if (QingVpnService.running.get()) {
                    if (modeOrTargetChanged) {
                        QingVpnService.reloadMode(this)
                    } else if (tunOptionsChanged) {
                        QingVpnService.reloadTunOptions(this)
                    }
                } else {
                    QingVpnService.refreshRuntimeTargetCache(this)
                    QingTileService.requestRefresh(this)
                }
                result.success(QingPrefs.toMap(applicationContext))
            }

            "upsertDesktop" -> {
                val args = call.arguments as? Map<*, *> ?: emptyMap<String, Any>()
                val proxyAddr = (args["proxyAddr"] as? String).orEmpty()
                val controlAddr = (args["controlAddr"] as? String).orEmpty()
                val token = (args["token"] as? String).orEmpty()
                val defaultName = (args["defaultName"] as? String).orEmpty()
                val customName = args["customName"] as? String
                val desktopId = (args["desktopId"] as? String).orEmpty()
                val caSha256 = (args["caSha256"] as? String).orEmpty()
                val caHashFile = (args["caHashFile"] as? String).orEmpty()
                val id = args["id"] as? String
                val setActive = (args["setActive"] as? Boolean) ?: true
                val switchMode = (args["switchMode"] as? Boolean) ?: true
                val kind = (args["kind"] as? String) ?: QingPrefs.KIND_QING
                val proxyType = (args["proxyType"] as? String) ?: QingPrefs.PROXY_TYPE_HTTP
                val username = args["username"] as? String
                val password = args["password"] as? String
                val clearPassword = (args["clearPassword"] as? Boolean) ?: false

                val saved = QingPrefs.upsertDesktop(
                    ctx = this,
                    proxyAddr = proxyAddr,
                    controlAddr = controlAddr,
                    token = token,
                    defaultName = defaultName,
                    desktopId = desktopId,
                    caSha256 = caSha256,
                    caHashFile = caHashFile,
                    customName = customName,
                    id = id,
                    setActive = setActive,
                    kind = kind,
                    proxyType = proxyType,
                    username = username,
                    password = password,
                    clearPassword = clearPassword,
                )
                if (switchMode) {
                    QingPrefs.setMode(this, QingPrefs.MODE_COLLABORATIVE)
                }
                if (QingVpnService.running.get()) {
                    QingVpnService.reloadMode(this)
                } else {
                    QingVpnService.refreshRuntimeTargetCache(this)
                    QingTileService.requestRefresh(this)
                    QingVpnService.notifyStateChanged(this)
                }
                result.success(
                    mapOf(
                        "ok" to true,
                        "desktop" to saved.toMap(),
                        "prefs" to QingPrefs.toMap(applicationContext),
                    )
                )
            }

            "selectDesktop" -> {
                val id = call.argument<String>("id").orEmpty()
                val switchMode = call.argument<Boolean>("switchMode") ?: true
                val selected = QingPrefs.selectDesktop(this, id)
                if (selected == null) {
                    result.success(mapOf("ok" to false, "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_desktop_not_found)))
                } else {
                    if (switchMode) {
                        QingPrefs.setMode(this, QingPrefs.MODE_COLLABORATIVE)
                    }
                    if (QingVpnService.running.get()) {
                        QingVpnService.reloadMode(this)
                    } else {
                        QingVpnService.refreshRuntimeTargetCache(this)
                        QingTileService.requestRefresh(this)
                        QingVpnService.notifyStateChanged(this)
                    }
                    result.success(
                        mapOf(
                            "ok" to true,
                            "desktop" to selected.toMap(),
                            "prefs" to QingPrefs.toMap(applicationContext),
                        )
                    )
                }
            }

            "renameDesktop" -> {
                val id = call.argument<String>("id").orEmpty()
                val customName = call.argument<String>("customName").orEmpty()
                val updated = QingPrefs.renameDesktop(this, id, customName)
                if (updated == null) {
                    result.success(mapOf("ok" to false, "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_desktop_not_found)))
                } else {
                    QingTileService.requestRefresh(this)
                    QingVpnService.notifyStateChanged(this)
                    result.success(
                        mapOf(
                            "ok" to true,
                            "desktop" to updated.toMap(),
                            "prefs" to QingPrefs.toMap(applicationContext),
                        )
                    )
                }
            }

            "deleteDesktop" -> {
                val id = call.argument<String>("id").orEmpty()
                val ok = QingPrefs.deleteDesktop(this, id)
                if (QingVpnService.running.get()) {
                    QingVpnService.reloadMode(this)
                } else {
                    QingVpnService.refreshRuntimeTargetCache(this)
                    QingTileService.requestRefresh(this)
                    QingVpnService.notifyStateChanged(this)
                }
                result.success(
                    mapOf(
                        "ok" to ok,
                        "prefs" to QingPrefs.toMap(applicationContext),
                    )
                )
            }

            "startCapture" -> {
                val prepare = VpnService.prepare(this)
                if (prepare == null) {
                    QingVpnService.startService(this)
                    result.success(mapOf("ok" to true, "started" to true))
                } else {
                    pendingStartResult = result
                    @Suppress("DEPRECATION")
                    startActivityForResult(prepare, REQ_VPN_CONSENT)
                }
            }

            "stopCapture" -> {
                QingVpnService.stopService(this)
                result.success(mapOf("ok" to true, "started" to false))
            }

            "listInstalledApps" -> {
                val includeSystem = call.argument<Boolean>("includeSystem") ?: false
                bgExec.execute {
                    val apps = AppScanner.listInstalledApps(applicationContext, includeSystem)
                    mainHandler.post { result.success(apps) }
                }
            }

            "getAppIcon" -> {
                val pkg = call.argument<String>("pkg") ?: ""
                iconExec.execute {
                    val b64 = if (pkg.isNotEmpty()) AppScanner.getAppIconBase64(applicationContext, pkg, 96) else ""
                    mainHandler.post { result.success(b64) }
                }
            }

            "getAppIcons" -> {
                val pkgs = call.argument<List<String>>("pkgs") ?: emptyList()
                val sizePx = call.argument<Int>("sizePx") ?: 96
                iconExec.execute {
                    val map = AppScanner.getAppIconsBatch(applicationContext, pkgs, sizePx)
                    mainHandler.post { result.success(map) }
                }
            }

            "discoverDesktops" -> {
                val timeoutMs = call.argument<Int>("timeoutMs") ?: 1200
                bgExec.execute {
                    try {
                        QingVpnService.ensureCoreStarted(applicationContext)
                        NetworkMonitor.start(applicationContext)
                        val extraFuture = if (NetworkMonitor.allLanNetworks().size > 1) {
                            java.util.concurrent.CompletableFuture.supplyAsync {
                                NetworkMonitor.discoverDesktopsOnLanNetworks(
                                    timeoutMs = timeoutMs.coerceAtMost(1200),
                                    onlySecondary = true,
                                )
                            }
                        } else {
                            null
                        }
                        val raw = QingCoreJni.nativeDiscoverDesktops(timeoutMs)
                        val root = try {
                            org.json.JSONObject(raw)
                        } catch (_: Exception) {
                            org.json.JSONObject().put("ok", true).put("desktops", org.json.JSONArray())
                        }
                        val arr = root.optJSONArray("desktops") ?: org.json.JSONArray()
                        val seen = HashSet<String>()
                        for (i in 0 until arr.length()) {
                            val obj = arr.optJSONObject(i) ?: continue
                            val host = obj.optString("host", "").trim().lowercase()
                            val port = obj.optInt("proxyPort", 0)
                            if (host.isNotEmpty() && port > 0) seen.add("$host:$port")
                        }
                        val extra = try {
                            extraFuture?.get(1500, java.util.concurrent.TimeUnit.MILLISECONDS)
                        } catch (_: Exception) {
                            null
                        }
                        extra?.forEach { obj ->
                            val host = obj.optString("host", "").trim().lowercase()
                            val port = obj.optInt("proxyPort", 0)
                            val key = "$host:$port"
                            if (host.isNotEmpty() && port > 0 && seen.add(key)) {
                                arr.put(obj)
                            }
                        }
                        root.put("desktops", arr)
                        root.put("lanSignature", NetworkMonitor.activeLanSignature())
                        val merged = root.toString()
                        mainHandler.post { result.success(merged) }
                    } catch (e: Exception) {
                        mainHandler.post { result.error("DISCOVER_ERR", e.message, null) }
                    }
                }
            }

            "pingDesktop" -> {
                val addr = call.argument<String>("addr") ?: ""
                bgExec.execute {
                    try {
                        QingVpnService.ensureCoreStarted(applicationContext)
                        val raw = QingCoreJni.nativePingDesktop(addr)
                        mainHandler.post { result.success(raw) }
                    } catch (e: Exception) {
                        mainHandler.post { result.error("PING_ERR", e.message, null) }
                    }
                }
            }

            "probeExternalProxy" -> {
                val args = call.arguments as? Map<*, *> ?: emptyMap<String, Any>()
                val proxyType = (args["proxyType"] as? String) ?: QingPrefs.PROXY_TYPE_HTTP
                val proxyAddr = (args["proxyAddr"] as? String).orEmpty()
                val username = (args["username"] as? String).orEmpty()
                val inputPassword = (args["password"] as? String).orEmpty()
                val profileId = (args["profileId"] as? String).orEmpty()
                val clearPassword = (args["clearPassword"] as? Boolean) ?: false
                val timeoutMs = (args["timeoutMs"] as? Number)?.toInt() ?: 3000
                bgExec.execute {
                    try {
                        QingVpnService.ensureCoreStarted(applicationContext)
                        val effectivePassword = when {
                            clearPassword -> ""
                            inputPassword.isNotEmpty() -> inputPassword
                            profileId.isNotBlank() -> QingPrefs.getDesktopById(applicationContext, profileId)?.decryptedPassword().orEmpty()
                            else -> ""
                        }
                        val spec = QingPrefs.DesktopProfile.buildExternalProxySpec(
                            proxyType = proxyType,
                            proxyAddr = proxyAddr,
                            username = username,
                            password = effectivePassword,
                        )
                        val raw = QingCoreJni.nativeProbeExternalProxy(spec, timeoutMs)
                        mainHandler.post { result.success(raw) }
                    } catch (e: Exception) {
                        mainHandler.post { result.error("PROBE_ERR", e.message, null) }
                    }
                }
            }

            "syncAppInfo" -> {
                val addr = call.argument<String>("addr") ?: ""
                val force = call.argument<Boolean>("force") ?: false
                bgExec.execute {
                    try {
                        val res = AppSyncManager.syncTarget(applicationContext, addr, forceFull = force)
                        mainHandler.post { result.success(org.json.JSONObject(res).toString()) }
                    } catch (e: Exception) {
                        mainHandler.post { result.error("SYNC_ERR", e.message, null) }
                    }
                }
            }

            "getCertStatus" -> bgExec.execute {
                try {
                    QingVpnService.ensureCoreStarted(applicationContext)
                    val snap = QingVpnService.buildStateSnapshot(applicationContext)
                    val caPath = snap["caPath"] as? String ?: ""
                    val caHash = snap["caHash"] as? String ?: ""
                    val caSource = snap["caSource"] as? String ?: "standalone"
                    val caDesktopName = snap["caDesktopName"] as? String ?: ""
                    val caNotAfter = snap["caNotAfter"] as? String ?: ""
                    val caExpired = snap["caExpired"] as? Boolean ?: false
                    val desktops = QingPrefs.getDesktops(applicationContext)
                    val info = CertManager.inspectStatus(
                        applicationContext,
                        caPath,
                        caHash,
                        caSource,
                        caDesktopName,
                        caNotAfter,
                        caExpired,
                        desktops,
                    )
                    mainHandler.post { result.success(info) }
                } catch (e: Exception) {
                    mainHandler.post { result.error("CERT_ERR", e.message, null) }
                }
            }

            "installDesktopCert" -> {
                val desktopId = call.argument<String>("desktopId").orEmpty()
                val controlAddr = call.argument<String>("controlAddr").orEmpty()
                val desktopName = call.argument<String>("desktopName").orEmpty()
                val method = call.argument<String>("method") ?: "auto_module" // auto_module | module | system | user
                bgExec.execute {
                    try {
                        val targetAddr = controlAddr.ifBlank {
                            QingPrefs.getDesktops(applicationContext)
                                .firstOrNull { it.id == desktopId }
                                ?.effectiveControlAddr
                                .orEmpty()
                        }
                        if (targetAddr.isBlank()) {
                            mainHandler.post {
                                result.success(
                                    mapOf(
                                        "ok" to false,
                                        "errorCode" to "desktop_addr_empty",
                                        "errorDetail" to "",
                                        "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_empty_ctrl_addr),
                                    )
                                )
                            }
                            return@execute
                        }
                        val emitProg = (method == "module" || method == "auto_module" || method == "system")
                        val progOpType = if (method == "system") "system_install" else "hot_update"
                        val progCb: ((String, Double, String) -> Unit)? = if (emitProg) {
                            { stage, progress, detail ->
                                val op = when (stage) {
                                    "pack_module", "flash_module" -> "flash"
                                    "system_mount" -> "system_install"
                                    else -> progOpType
                                }
                                emitCertProgress(op, stage, progress, detail)
                            }
                        } else null
                        if (method == "module" || method == "system") {
                            progCb?.invoke("fetch_desktop_ca", 0.10, targetAddr)
                        }
                        val fetched = CertManager.fetchDesktopCertBundle(targetAddr)
                        QingPrefs.updateDesktopCertMeta(
                            applicationContext,
                            desktopId.ifBlank { targetAddr },
                            fetched.sha256Compact,
                            fetched.hashFile,
                        )
                        val res: Map<String, Any> = when (method) {
                            "auto_module" -> CertManager.autoAppendCertToActiveModule(applicationContext, fetched, progCb)
                            "module" -> CertManager.performModuleAction(
                                applicationContext,
                                fetched.pemBytes,
                                fetched.hashFile,
                                action = "add",
                                onProgress = progCb,
                            )
                            "system" -> CertManager.installSystemCertRoot(
                                applicationContext,
                                fetched.pemBytes,
                                fetched.hashFile,
                                onProgress = progCb,
                            )
                            "user" -> {
                                val safeName = desktopName.ifBlank { "desktop" }.replace(Regex("[^a-zA-Z0-9._-]"), "_")
                                var outMap: Map<String, Any> = mapOf("ok" to false, "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_user_cert_timeout))
                                val latch = java.util.concurrent.CountDownLatch(1)
                                mainHandler.post {
                                    try {
                                        outMap = CertManager.installUserCert(
                                            this@MainActivity,
                                            fetched.pemBytes,
                                            "qing-$safeName-ca.crt",
                                            "Qing CA (${desktopName.ifBlank { targetAddr }})",
                                        )
                                    } catch (e: Exception) {
                                        outMap = mapOf("ok" to false, "error" to (e.message ?: QingLocaleHelper.getString(applicationContext, R.string.main_err_sys_cert_launch)))
                                    } finally {
                                        latch.countDown()
                                    }
                                }
                                latch.await(10, TimeUnit.SECONDS)
                                outMap
                            }
                            else -> mapOf("ok" to false, "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_unsupported_install, method))
                        }
                        mainHandler.post {
                            result.success(
                                res + mapOf(
                                    "caSha256" to fetched.sha256Compact,
                                    "caHashFile" to fetched.hashFile,
                                )
                            )
                        }
                    } catch (e: CertManager.DesktopCertFetchException) {
                        mainHandler.post {
                            result.success(
                                mapOf(
                                    "ok" to false,
                                    "errorCode" to e.errorCode,
                                    "httpCode" to e.httpCode,
                                    "errorDetail" to e.detail,
                                    "error" to e.detail,
                                )
                            )
                        }
                    } catch (e: Exception) {
                        val detail = e.message ?: QingLocaleHelper.getString(applicationContext, R.string.main_err_fetch_install_cert)
                        mainHandler.post {
                            result.success(
                                mapOf(
                                    "ok" to false,
                                    "errorCode" to CertManager.classifyDesktopFetchError(e),
                                    "errorDetail" to detail,
                                    "error" to detail,
                                )
                            )
                        }
                    }
                }
            }

            "pairDesktopCert" -> {
                val controlAddr = call.argument<String>("controlAddr") ?: ""
                val token = call.argument<String>("token") ?: ""
                val desktopName = call.argument<String>("desktopName") ?: ""
                bgExec.execute {
                    try {
                        QingVpnService.ensureCoreStarted(applicationContext)
                        val clean = controlAddr.trim().removePrefix("http://").removePrefix("https://").substringBefore("/")
                        val url = java.net.URL("http://$clean/qing/collab/pair-cert")
                        val reqBody = org.json.JSONObject().apply {
                            put("deviceId", QingPrefs.getDeviceId(applicationContext))
                            put("deviceName", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
                        }.toString()
                        val (code, body) = NetworkMonitor.executeLanAwareHttp(
                            url,
                            connectTimeoutMs = 6000,
                            readTimeoutMs = 8000,
                        ) { conn ->
                            conn.requestMethod = "POST"
                            conn.doOutput = true
                            conn.setRequestProperty("Content-Type", "application/json")
                            if (token.isNotEmpty()) conn.setRequestProperty("X-Qing-Collab-Token", token)
                            conn.outputStream.use { it.write(reqBody.toByteArray(Charsets.UTF_8)) }
                            val c = conn.responseCode
                            val b = (if (c in 200..299) conn.inputStream else conn.errorStream)
                                ?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                            c to b
                        }
                        if (code !in 200..299) {
                            mainHandler.post { result.success(mapOf("ok" to false, "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_issue_subca_http, code, body))) }
                            return@execute
                        }
                        val j = org.json.JSONObject(body)
                        if (!j.optBoolean("ok", false)) {
                            mainHandler.post { result.success(mapOf("ok" to false, "error" to j.optString("error", QingLocaleHelper.getString(applicationContext, R.string.main_err_issue_subca)))) }
                            return@execute
                        }
                        val dName = j.optString("desktopName", desktopName).ifEmpty { desktopName }
                        val installRaw = QingCoreJni.nativeInstallCollabSubCA(
                            j.optString("rootPem", ""),
                            j.optString("subCertPem", ""),
                            j.optString("subKeyPem", ""),
                            dName,
                        )
                        val ij = org.json.JSONObject(installRaw)
                        val ok = ij.optBoolean("ok", false)
                        QingVpnService.notifyStateChanged(applicationContext)
                        mainHandler.post {
                            result.success(
                                mapOf(
                                    "ok" to ok,
                                    "rootUpgraded" to j.optBoolean("rootUpgraded", false),
                                    "rootHashFile" to j.optString("rootHashFile", ""),
                                    "desktopName" to dName,
                                    "error" to ij.optString("error", ""),
                                )
                            )
                        }
                    } catch (e: Exception) {
                        mainHandler.post { result.success(mapOf("ok" to false, "error" to (e.message ?: QingLocaleHelper.getString(applicationContext, R.string.main_err_sync_subca)))) }
                    }
                }
            }

            "clearCollabCert" -> {
                val regenerate = call.argument<Boolean>("regenerate") ?: true
                bgExec.execute {
                    try {
                        QingVpnService.ensureCoreStarted(applicationContext)
                        val raw = QingCoreJni.nativeClearCollabSubCA(regenerate)
                        val j = org.json.JSONObject(raw)
                        QingVpnService.notifyStateChanged(applicationContext)
                        mainHandler.post {
                            result.success(mapOf("ok" to j.optBoolean("ok", false), "error" to j.optString("error", "")))
                        }
                    } catch (e: Exception) {
                        mainHandler.post { result.success(mapOf("ok" to false, "error" to (e.message ?: QingLocaleHelper.getString(applicationContext, R.string.main_err_switch_local_ca)))) }
                    }
                }
            }

            "requestDesktopStartCapture" -> {
                val controlAddr = call.argument<String>("controlAddr") ?: ""
                val token = call.argument<String>("token") ?: ""
                val targetProfileId = call.argument<String>("profileId").orEmpty()
                val expectedDesktopId = call.argument<String>("expectedDesktopId").orEmpty()
                bgExec.execute {
                    val prevProxyAddr = QingPrefs.getCollabAddr(applicationContext)
                    val active = if (targetProfileId.isNotBlank()) {
                        QingPrefs.getDesktopById(applicationContext, targetProfileId)
                    } else {
                        QingPrefs.getActiveDesktop(applicationContext)
                    }
                    val res = CollabControlClient.requestDesktopStartCaptureWithRediscover(
                        ctx = applicationContext,
                        controlAddr = controlAddr,
                        token = token,
                        targetProfileId = targetProfileId.ifBlank { active?.id.orEmpty() },
                        expectedDesktopId = expectedDesktopId.ifBlank { active?.desktopId.orEmpty() },
                        manual = true,
                    )
                    val updatedProxyAddr = QingPrefs.getCollabAddr(applicationContext)
                    val updatedControlAddr = QingPrefs.getCollabApiAddr(applicationContext)
                    if (res.ok) {
                        val endpointChanged = updatedProxyAddr != prevProxyAddr
                        if (QingVpnService.running.get() && endpointChanged) {
                            QingVpnService.clearCollabHealthState(applicationContext, dismissNotif = true)
                            QingVpnService.reloadMode(applicationContext)
                        } else if (QingVpnService.running.get()) {
                            // 端点未变化时仅更新健康态，不触发重复 reloadMode / 重复 App 同步。
                            QingVpnService.markCollabConnectedFromExternal(applicationContext)
                        } else {
                            QingVpnService.clearCollabHealthState(applicationContext, dismissNotif = true)
                            QingVpnService.refreshRuntimeTargetCache(applicationContext)
                            QingVpnService.notifyStateChanged(applicationContext)
                        }
                    } else if (res.rediscovered && active != null && res.newProxyAddr.isNotBlank()) {
                        QingVpnService.recordCollabCandidate(
                            ctx = applicationContext,
                            profile = active,
                            newProxyAddr = res.newProxyAddr,
                            newControlAddr = res.newControlAddr,
                            candidateName = res.candidateName,
                            candidateDesktopId = res.candidateDesktopId,
                            candidateCaSha256 = res.candidateCaSha256,
                            candidateCaHashFile = res.candidateCaHashFile,
                            postNotif = false,
                        )
                    }
                    mainHandler.post {
                        result.success(
                            mapOf(
                                "ok" to res.ok,
                                "capturing" to res.capturing,
                                "proxyPort" to res.proxyPort,
                                "desktopId" to res.desktopId,
                                "proxyAddr" to updatedProxyAddr,
                                "controlAddr" to updatedControlAddr,
                                "rediscovered" to res.rediscovered,
                                "candidateProxyAddr" to res.newProxyAddr,
                                "candidateControlAddr" to res.newControlAddr,
                                "candidateName" to res.candidateName,
                                "candidateDesktopId" to res.candidateDesktopId,
                                "candidateCaSha256" to res.candidateCaSha256,
                                "candidateCaHashFile" to res.candidateCaHashFile,
                                "statusCode" to res.statusCode,
                                "needsRePair" to res.needsRePair,
                                "error" to res.error,
                            )
                        )
                    }
                }
            }

            "confirmDesktopEndpointUpdate" -> {
                val args = call.arguments as? Map<*, *> ?: emptyMap<String, Any>()
                val profileId = (args["profileId"] as? String).orEmpty().trim()
                val desktopId = (args["desktopId"] as? String).orEmpty().trim()
                val proxyAddr = (args["proxyAddr"] as? String).orEmpty().trim()
                val controlAddr = (args["controlAddr"] as? String).orEmpty().trim()
                val defaultName = (args["defaultName"] as? String).orEmpty().trim()
                val caSha256 = (args["caSha256"] as? String).orEmpty().trim()
                val caHashFile = (args["caHashFile"] as? String).orEmpty().trim()
                val reconnect = (args["reconnect"] as? Boolean) ?: true
                bgExec.execute {
                    val updated = QingPrefs.updateDesktopEndpoints(
                        ctx = applicationContext,
                        targetId = profileId,
                        proxyAddr = proxyAddr,
                        controlAddr = controlAddr,
                        defaultName = defaultName,
                        desktopId = desktopId,
                        caSha256 = caSha256,
                        caHashFile = caHashFile,
                    )
                    if (updated == null) {
                        mainHandler.post {
                            result.success(
                                mapOf(
                                    "ok" to false,
                                    "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_desktop_not_found),
                                )
                            )
                        }
                        return@execute
                    }
                    QingVpnService.clearCollabHealthState(applicationContext, dismissNotif = true)
                    if (reconnect) {
                        val ctrl = updated.effectiveControlAddr
                        if (ctrl.isNotEmpty()) {
                            CollabControlClient.requestDesktopStartCapture(ctrl, updated.token, applicationContext, manual = true)
                        }
                    }
                    if (QingVpnService.running.get()) {
                        QingVpnService.reloadMode(applicationContext)
                    } else {
                        QingVpnService.refreshRuntimeTargetCache(applicationContext)
                        QingTileService.requestRefresh(applicationContext)
                        QingVpnService.notifyStateChanged(applicationContext)
                    }
                    mainHandler.post {
                        result.success(
                            mapOf(
                                "ok" to true,
                                "desktop" to updated.toMap(),
                                "prefs" to QingPrefs.toMap(applicationContext),
                            )
                        )
                    }
                }
            }

            "getBatteryOptimizationStatus" -> {
                val ignoring = isIgnoringBatteryOptimizations()
                val restricted = QingVpnService.isBackgroundRestricted(applicationContext)
                val dismissed = QingPrefs.isBatteryOptDismissed(applicationContext)
                result.success(
                    mapOf(
                        "ignoring" to ignoring,
                        "backgroundRestricted" to restricted,
                        "dismissed" to dismissed,
                        "effectiveIgnored" to (ignoring || (!restricted && dismissed)),
                        "underlyingNetwork" to NetworkMonitor.activeNetworkLabel(),
                    )
                )
            }

            "requestIgnoreBatteryOptimizations" -> {
                val ok = openBatteryOptimizationSettings()
                result.success(
                    mapOf(
                        "ok" to ok,
                        "ignoring" to isIgnoringBatteryOptimizations(),
                        "backgroundRestricted" to QingVpnService.isBackgroundRestricted(applicationContext),
                        "dismissed" to QingPrefs.isBatteryOptDismissed(applicationContext),
                    )
                )
            }

            "setBatteryOptDismissed" -> {
                val dismissed = call.argument<Boolean>("dismissed") ?: true
                QingPrefs.setBatteryOptDismissed(applicationContext, dismissed)
                pushStateSnapshotAsync()
                result.success(
                    mapOf(
                        "ok" to true,
                        "dismissed" to dismissed,
                        "ignoring" to isIgnoringBatteryOptimizations(),
                        "backgroundRestricted" to QingVpnService.isBackgroundRestricted(applicationContext),
                    )
                )
            }

            "getNotificationStatus" -> {
                result.success(
                    mapOf(
                        "granted" to QingVpnService.areNotificationsEnabled(applicationContext),
                    )
                )
            }

            "openNotificationSettings" -> {
                val ok = openAppNotificationSettings()
                result.success(
                    mapOf(
                        "ok" to ok,
                        "granted" to QingVpnService.areNotificationsEnabled(applicationContext),
                    )
                )
            }

            "showCollabAlertNotification" -> {
                val title = call.argument<String>("title") ?: QingLocaleHelper.getString(applicationContext, R.string.vpn_title_collab_error)
                val message = call.argument<String>("message") ?: ""
                val needsRePair = call.argument<Boolean>("needsRePair") ?: false
                if (message.isNotBlank()) {
                    QingVpnService.showCollabAlertNotification(applicationContext, title, message, needsRePair)
                }
                result.success(mapOf("ok" to true))
            }

            "clearCollabAlertNotification" -> {
                QingVpnService.clearCollabAlertNotification(applicationContext)
                result.success(mapOf("ok" to true))
            }

            "certModuleAction" -> {
                val action = call.argument<String>("action") ?: "install"
                val deleteNames = (call.argument<List<*>>("deleteNames") ?: emptyList<Any>()).filterIsInstance<String>()
                val forceReinstall = call.argument<Boolean>("forceReinstall") ?: false
                bgExec.execute {
                    try {
                        QingVpnService.ensureCoreStarted(applicationContext)
                        val snap = QingVpnService.buildStateSnapshot(applicationContext)
                        val caPath = snap["caPath"] as? String ?: ""
                        val caHash = snap["caHash"] as? String ?: ""
                        val pem = if (caPath.isNotEmpty() && File(caPath).exists()) File(caPath).readBytes() else ByteArray(0)
                        val knownOwners = HashMap<String, String>()
                        for (d in QingPrefs.getDesktops(applicationContext)) {
                            val dSha = d.caSha256.replace(":", "").uppercase()
                            if (dSha.isNotEmpty()) knownOwners[dSha] = QingLocaleHelper.getString(applicationContext, R.string.cert_owner_desktop_fmt, d.displayName)
                        }
                        val progOpType = if (action == "install" || forceReinstall) "flash" else "hot_update"
                        val emitProg = action == "install" ||
                            action == "overwrite" ||
                            action == "add" ||
                            action == "reapply"
                        val progCb: ((String, Double, String) -> Unit)? = if (emitProg) {
                            { stage, progress, detail ->
                                val op = when (stage) {
                                    "pack_module", "flash_module" -> "flash"
                                    "system_mount" -> "system_install"
                                    else -> progOpType
                                }
                                emitCertProgress(op, stage, progress, detail)
                            }
                        } else null
                        val res = CertManager.performModuleAction(
                            applicationContext,
                            pem,
                            caHash,
                            action,
                            deleteNames,
                            forceReinstall,
                            knownOwners,
                            onProgress = progCb,
                        )
                        mainHandler.post { result.success(res) }
                    } catch (e: Exception) {
                        val detail = e.message ?: QingLocaleHelper.getString(applicationContext, R.string.main_err_module_op)
                        val fallbackCode = if (action == "install" || forceReinstall) "module_flash_failed" else "hot_update_failed"
                        mainHandler.post {
                            result.success(
                                mapOf(
                                    "ok" to false,
                                    "errorCode" to fallbackCode,
                                    "errorDetail" to detail,
                                    "error" to detail,
                                )
                            )
                        }
                    }
                }
            }

            "deleteStaleCerts" -> {
                val fileNames = (call.argument<List<*>>("fileNames") ?: emptyList<Any>()).filterIsInstance<String>()
                val force = call.argument<Boolean>("force") ?: false
                bgExec.execute {
                    val snap = QingVpnService.buildStateSnapshot(applicationContext)
                    val caPath = snap["caPath"] as? String ?: ""
                    val pem = if (caPath.isNotEmpty() && File(caPath).exists()) File(caPath).readBytes() else ByteArray(0)
                    val knownOwners = HashMap<String, String>()
                    for (d in QingPrefs.getDesktops(applicationContext)) {
                        val dSha = d.caSha256.replace(":", "").uppercase()
                        if (dSha.isNotEmpty()) knownOwners[dSha] = QingLocaleHelper.getString(applicationContext, R.string.cert_owner_desktop_fmt, d.displayName)
                    }
                    val res = CertManager.deleteStaleCerts(
                        applicationContext,
                        fileNames,
                        force = force,
                        currentPemBytes = pem,
                        knownOwners = knownOwners,
                    )
                    mainHandler.post { result.success(res) }
                }
            }

            "rebootDevice" -> bgExec.execute {
                val res = CertManager.rebootDevice()
                mainHandler.post { result.success(res) }
            }

            "installUserCert" -> {
                val collabAddr = call.argument<String>("collabAddr") ?: ""
                bgExec.execute {
                    try {
                        val pem = if (collabAddr.isNotBlank()) {
                            CertManager.fetchDesktopCert(collabAddr)
                        } else {
                            QingVpnService.ensureCoreStarted(applicationContext)
                            val snap = QingVpnService.buildStateSnapshot(applicationContext)
                            val caPath = snap["caPath"] as? String ?: ""
                            File(caPath).readBytes()
                        }
                        val fileName = if (collabAddr.isNotBlank()) "qing-desktop-ca.crt" else "qing-mobile-ca.crt"
                        mainHandler.post {
                            val res = CertManager.installUserCert(this@MainActivity, pem, fileName)
                            result.success(res)
                        }
                    } catch (e: Exception) {
                        mainHandler.post { result.success(mapOf("ok" to false, "error" to (e.message ?: QingLocaleHelper.getString(applicationContext, R.string.main_err_export_cert)))) }
                    }
                }
            }

            "installSystemCertRoot" -> {
                val collabAddr = call.argument<String>("collabAddr") ?: ""
                bgExec.execute {
                    val progCb: (String, Double, String) -> Unit = { stage, progress, detail ->
                        emitCertProgress("system_install", stage, progress, detail)
                    }
                    try {
                        QingVpnService.ensureCoreStarted(applicationContext)
                        val snap = QingVpnService.buildStateSnapshot(applicationContext)
                        val (pem, hashFile) = if (collabAddr.isNotBlank()) {
                            progCb("fetch_desktop_ca", 0.08, collabAddr)
                            val fetched = CertManager.fetchDesktopCertBundle(collabAddr)
                            Pair(fetched.pemBytes, fetched.hashFile)
                        } else {
                            val caPath = snap["caPath"] as? String ?: ""
                            val caHash = snap["caHash"] as? String ?: ""
                            Pair(File(caPath).readBytes(), caHash)
                        }
                        val res = CertManager.installSystemCertRoot(applicationContext, pem, hashFile, onProgress = progCb)
                        mainHandler.post { result.success(res) }
                    } catch (e: CertManager.DesktopCertFetchException) {
                        progCb("failed", 0.12, e.detail)
                        mainHandler.post {
                            result.success(
                                mapOf(
                                    "ok" to false,
                                    "errorCode" to e.errorCode,
                                    "httpCode" to e.httpCode,
                                    "errorDetail" to e.detail,
                                    "error" to e.detail,
                                )
                            )
                        }
                    } catch (e: Exception) {
                        val detail = e.message ?: QingLocaleHelper.getString(applicationContext, R.string.main_err_root_install_generic)
                        progCb("failed", 0.95, detail)
                        mainHandler.post {
                            result.success(
                                mapOf(
                                    "ok" to false,
                                    "errorCode" to "system_install_failed",
                                    "errorDetail" to detail,
                                    "error" to detail,
                                )
                            )
                        }
                    }
                }
            }

            "removeSystemCertDirect" -> {
                val reqSha = (call.argument<String>("sha256") ?: "").replace(":", "").trim()
                val reqHashFile = (call.argument<String>("hashFile") ?: "").trim()
                bgExec.execute {
                    val progCb: (String, Double, String) -> Unit = { stage, progress, detail ->
                        emitCertProgress("system_remove", stage, progress, detail)
                    }
                    try {
                        val (targetSha, targetHash) = if (reqSha.isNotEmpty() && reqHashFile.isNotEmpty()) {
                            Pair(reqSha, reqHashFile)
                        } else {
                            QingVpnService.ensureCoreStarted(applicationContext)
                            val snap = QingVpnService.buildStateSnapshot(applicationContext)
                            val caPath = snap["caPath"] as? String ?: ""
                            val caHash = snap["caHash"] as? String ?: ""
                            val caFile = File(caPath)
                            val certBytes = if (caFile.exists()) caFile.readBytes() else ByteArray(0)
                            val (computedSha, computedHash) = if (certBytes.isNotEmpty()) {
                                val cf = java.security.cert.CertificateFactory.getInstance("X.509")
                                val x509 = cf.generateCertificate(java.io.ByteArrayInputStream(certBytes)) as java.security.cert.X509Certificate
                                val sha = java.security.MessageDigest.getInstance("SHA-256")
                                    .digest(x509.encoded)
                                    .joinToString("") { "%02X".format(it) }
                                Pair(sha, CertManager.computeAndroidCertHash(x509))
                            } else {
                                Pair("", "")
                            }
                            Pair(reqSha.ifEmpty { computedSha }, reqHashFile.ifEmpty { computedHash.ifEmpty { caHash } })
                        }
                        val res = CertManager.removeSystemCertDirect(applicationContext, targetSha, targetHash, onProgress = progCb)
                        mainHandler.post { result.success(res) }
                    } catch (e: Exception) {
                        val detail = e.message ?: QingLocaleHelper.getString(applicationContext, R.string.main_err_root_install_generic)
                        progCb("failed", 0.95, detail)
                        mainHandler.post {
                            result.success(
                                mapOf(
                                    "ok" to false,
                                    "errorCode" to "delete_failed",
                                    "errorDetail" to detail,
                                    "error" to detail,
                                )
                            )
                        }
                    }
                }
            }

            "requestAddTile" -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    val sbm = getSystemService(StatusBarManager::class.java)
                    if (sbm == null) {
                        result.success(mapOf("ok" to false, "supported" to false, "message" to QingLocaleHelper.getString(applicationContext, R.string.main_tile_unsupported)))
                    } else {
                        sbm.requestAddTileService(
                            ComponentName(this, QingTileService::class.java),
                            QingLocaleHelper.getString(applicationContext, R.string.tile_label),
                            Icon.createWithResource(this, R.drawable.ic_qs_qing),
                            mainExecutor,
                        ) { status ->
                            result.success(mapOf("ok" to true, "status" to status, "supported" to true))
                        }
                    }
                } else {
                    result.success(mapOf("ok" to true, "supported" to false, "message" to QingLocaleHelper.getString(applicationContext, R.string.main_tile_manual_hint)))
                }
            }

            // ---- M2：悬浮窗（按需授权） ----

            "getOverlayStatus" -> {
                result.success(
                    mapOf(
                        "granted" to QingOverlayService.canDraw(this),
                        "running" to QingOverlayService.isRunning.get(),
                    )
                )
            }

            "setOverlayEnabled" -> {
                val enabled = call.argument<Boolean>("enabled") ?: false
                if (!enabled) {
                    QingOverlayService.hide(this)
                    result.success(mapOf("ok" to true, "running" to false, "granted" to QingOverlayService.canDraw(this)))
                } else if (!QingOverlayService.canDraw(this)) {
                    openOverlayPermissionPage()
                    result.success(
                        mapOf(
                            "ok" to false,
                            "needsPermission" to true,
                            "granted" to false,
                            "running" to false,
                            "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_overlay_perm),
                        )
                    )
                } else {
                    QingOverlayService.show(this)
                    result.success(mapOf("ok" to true, "running" to true, "granted" to true))
                }
            }

            "openOverlayPermissionSettings" -> {
                openOverlayPermissionPage()
                result.success(mapOf("ok" to true))
            }

            "updateOverlayAccent" -> {
                val col = call.argument<Number>("color")?.toInt()
                if (col != null) {
                    QingOverlayService.updateAccent(this, col)
                }
                result.success(null)
            }

            "setAppLocale" -> {
                val mode = call.argument<String>("mode") ?: "system"
                QingPrefs.setAppLocale(applicationContext, mode)
                QingTileService.requestRefresh(applicationContext)
                QingOverlayService.refreshLocale(applicationContext)
                QingVpnService.refreshLocale(applicationContext)
                result.success(null)
            }

            "getAppLocale" -> {
                result.success(QingPrefs.getAppLocale(applicationContext))
            }

            // ---- M2：HAR / 文本文件导出与分享 ----

            "exportAndShareFile" -> {
                val fileName = (call.argument<String>("fileName") ?: "qing_export.har")
                    .replace(Regex("[\\\\/:*?\"<>|]"), "_")
                val content = call.argument<String>("content") ?: ""
                val base64Content = call.argument<String>("base64")
                val mimeType = call.argument<String>("mimeType")
                    ?: if (!base64Content.isNullOrEmpty()) "application/octet-stream" else "application/json"
                val share = call.argument<Boolean>("share") ?: true

                bgExec.execute {
                    try {
                        val bytes = if (!base64Content.isNullOrEmpty()) {
                            Base64.decode(base64Content, Base64.DEFAULT)
                        } else {
                            content.toByteArray(Charsets.UTF_8)
                        }
                        val exportDir = File(cacheDir, "exports").apply { mkdirs() }
                        val cacheFile = File(exportDir, fileName)
                        cacheFile.writeBytes(bytes)

                        // 同时保存一份到 Downloads/Qing/，方便用户直接在文件管理器里取用
                        val savedPath = saveBytesToDownloads(fileName, bytes, mimeType)

                        mainHandler.post {
                            if (share) {
                                val uri = FileProvider.getUriForFile(
                                    this@MainActivity,
                                    "$packageName.fileprovider",
                                    cacheFile,
                                )
                                val sendIntent = Intent(Intent.ACTION_SEND).apply {
                                    type = mimeType
                                    putExtra(Intent.EXTRA_STREAM, uri)
                                    putExtra(Intent.EXTRA_SUBJECT, fileName)
                                    clipData = ClipData.newRawUri("", uri)
                                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                                }
                                startActivity(Intent.createChooser(sendIntent, QingLocaleHelper.getString(applicationContext, R.string.main_share_file, fileName)))
                            }
                            if (!share && savedPath.isEmpty()) {
                                result.success(
                                    mapOf(
                                        "ok" to false,
                                        "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_write_downloads_cached, cacheFile.absolutePath),
                                        "path" to cacheFile.absolutePath,
                                    )
                                )
                            } else {
                                result.success(
                                    mapOf(
                                        "ok" to true,
                                        "path" to (savedPath.ifEmpty { cacheFile.absolutePath }),
                                    )
                                )
                            }
                        }
                    } catch (e: Exception) {
                        mainHandler.post {
                            result.success(mapOf("ok" to false, "error" to (e.message ?: QingLocaleHelper.getString(applicationContext, R.string.main_err_export_failed))))
                        }
                    }
                }
            }

            "pickTextFile" -> {
                pendingPickFileResult = result
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                }
                @Suppress("DEPRECATION")
                startActivityForResult(intent, REQ_PICK_FILE)
            }

            "pickBinaryFile" -> {
                pendingPickBinaryResult = result
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                }
                @Suppress("DEPRECATION")
                startActivityForResult(intent, REQ_PICK_BINARY_FILE)
            }

            "consumePendingRoute" -> {
                val r = pendingRoute
                pendingRoute = ""
                result.success(r)
            }

            "getAppInfo" -> bgExec.execute {
                val info = buildAppInfoMap()
                mainHandler.post { result.success(info) }
            }

            "getStoragePaths" -> {
                val internalDir = File(filesDir, "qing_core").absolutePath
                val extBase = getExternalFilesDir(null)
                val externalDir = if (extBase != null) File(extBase, "qing_storage").absolutePath else ""
                result.success(
                    mapOf(
                        "internalDir" to internalDir,
                        "externalDir" to externalDir,
                    ),
                )
            }

            "hasAllFilesAccess" -> {
                result.success(
                    mapOf(
                        "granted" to hasAllFilesAccess(),
                        "sdkInt" to Build.VERSION.SDK_INT,
                    ),
                )
            }

            "requestAllFilesAccess" -> {
                if (hasAllFilesAccess()) {
                    result.success(mapOf("granted" to true, "requested" to false))
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    pendingAllFilesResult?.success(mapOf("granted" to false, "cancelled" to true))
                    pendingAllFilesResult = result
                    val launched = try {
                        val intent = Intent(
                            Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                            Uri.parse("package:$packageName"),
                        )
                        @Suppress("DEPRECATION")
                        startActivityForResult(intent, REQ_ALL_FILES_ACCESS)
                        true
                    } catch (_: Exception) {
                        try {
                            @Suppress("DEPRECATION")
                            startActivityForResult(
                                Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION),
                                REQ_ALL_FILES_ACCESS,
                            )
                            true
                        } catch (_: Exception) {
                            false
                        }
                    }
                    if (!launched) {
                        pendingAllFilesResult = null
                        result.success(
                            mapOf(
                                "granted" to false,
                                "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_open_all_files),
                            ),
                        )
                    }
                } else {
                    pendingLegacyStorageResult?.success(mapOf("granted" to false, "cancelled" to true))
                    pendingLegacyStorageResult = result
                    requestPermissions(
                        arrayOf(
                            Manifest.permission.READ_EXTERNAL_STORAGE,
                            Manifest.permission.WRITE_EXTERNAL_STORAGE,
                        ),
                        REQ_LEGACY_STORAGE,
                    )
                }
            }

            "pickStorageFolder" -> {
                pendingPickFolderResult?.success(mapOf("ok" to false, "cancelled" to true))
                pendingPickFolderResult = result
                try {
                    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                        addFlags(
                            Intent.FLAG_GRANT_READ_URI_PERMISSION or
                                Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
                        )
                        putExtra("android.content.extra.SHOW_ADVANCED", true)
                    }
                    @Suppress("DEPRECATION")
                    startActivityForResult(intent, REQ_PICK_FOLDER)
                } catch (_: Exception) {
                    pendingPickFolderResult = null
                    result.success(
                        mapOf(
                            "ok" to false,
                            "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_no_dir_picker),
                        ),
                    )
                }
            }

            "readNoticeAsset" -> bgExec.execute {
                val fileName = call.argument<String>("fileName").orEmpty().trim()
                val res = readNoticeAssetSafe(fileName)
                mainHandler.post { result.success(res) }
            }

            "openExternalUrl" -> {
                val rawUrl = call.argument<String>("url").orEmpty().trim()
                result.success(openExternalHttpUrl(rawUrl))
            }

            "getUpdateConfig" -> {
                result.success(UpdateManager.getUpdateConfig(applicationContext))
            }

            "isNetworkAvailable" -> {
                result.success(UpdateManager.isNetworkAvailable(applicationContext))
            }

            "setUpdateConfig" -> {
                val source = call.argument<String>("source").orEmpty()
                val customMirror = call.argument<String>("customMirror").orEmpty()
                result.success(UpdateManager.setUpdateConfig(applicationContext, source, customMirror))
            }

            "checkLatestRelease" -> bgExec.execute {
                val curVer = call.argument<String>("currentVersion").orEmpty().trim().ifEmpty { "dev" }
                val overrideSource = call.argument<String>("source")
                val overrideMirror = call.argument<String>("customMirror")
                val res = UpdateManager.checkLatestRelease(
                    applicationContext,
                    curVer,
                    overrideSource,
                    overrideMirror,
                )
                mainHandler.post { result.success(res) }
            }

            "startUpdateDownload" -> {
                val fileName = call.argument<String>("fileName").orEmpty().trim()
                val githubUrl = call.argument<String>("githubUrl").orEmpty().trim()
                val cnUrls = (call.argument<List<*>>("cnUrls") ?: emptyList<Any>()).mapNotNull { it?.toString() }
                val mirrors = (call.argument<List<*>>("mirrors") ?: emptyList<Any>()).mapNotNull { it?.toString() }
                val expectedSha = call.argument<String>("sha256").orEmpty().trim()
                val checksumUrl = call.argument<String>("checksumUrl").orEmpty().trim()
                val expectedSize = (call.argument<Number>("size")?.toLong()) ?: 0L
                val sourceMode = call.argument<String>("source").orEmpty().ifBlank {
                    QingPrefs.getUpdateSource(applicationContext)
                }
                val customMirror = call.argument<String>("customMirror") ?: QingPrefs.getUpdateCustomMirror(applicationContext)
                val initStatus = UpdateManager.markDownloadPending(fileName, expectedSize, githubUrl)
                bgExec.execute {
                    UpdateManager.downloadApk(
                        ctx = applicationContext,
                        fileName = fileName,
                        githubUrl = githubUrl,
                        cnUrls = cnUrls,
                        mirrors = mirrors,
                        rawExpectedSha256 = expectedSha,
                        checksumUrl = checksumUrl,
                        expectedSize = expectedSize,
                        sourceMode = sourceMode,
                        customMirror = customMirror,
                        onProgress = {},
                    )
                }
                result.success(initStatus)
            }

            "getUpdateDownloadStatus" -> {
                result.success(UpdateManager.getDownloadStatus())
            }

            "cancelUpdateDownload" -> {
                result.success(UpdateManager.cancelDownload(applicationContext))
            }

            "installUpdateApk" -> {
                val filePath = call.argument<String>("filePath").orEmpty().trim()
                result.success(launchApkInstaller(filePath))
            }

            else -> result.notImplemented()
        }
    }

    private fun openOverlayPermissionPage() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:$packageName"),
            )
            startActivity(intent)
        }
    }

    private fun isIgnoringBatteryOptimizations(): Boolean =
        QingVpnService.isIgnoringBatteryOptimizations(applicationContext)

    private fun openBatteryOptimizationSettings(): Boolean {
        return try {
            val intent = Intent(
                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:$packageName"),
            )
            @Suppress("DEPRECATION")
            startActivityForResult(intent, REQ_BATTERY_OPT)
            true
        } catch (_: Exception) {
            try {
                @Suppress("DEPRECATION")
                startActivityForResult(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS), REQ_BATTERY_OPT)
                true
            } catch (_: Exception) {
                false
            }
        }
    }

    private fun openAppNotificationSettings(): Boolean {
        return try {
            val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
            }
            @Suppress("DEPRECATION")
            startActivityForResult(intent, REQ_NOTIF_SETTINGS)
            true
        } catch (_: Exception) {
            try {
                val intent = Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:$packageName"),
                )
                @Suppress("DEPRECATION")
                startActivityForResult(intent, REQ_NOTIF_SETTINGS)
                true
            } catch (_: Exception) {
                false
            }
        }
    }

    private fun saveBytesToDownloads(fileName: String, bytes: ByteArray, mimeType: String): String {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, fileName)
                    put(MediaStore.Downloads.MIME_TYPE, mimeType)
                    put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/Qing")
                }
                val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                if (uri != null) {
                    contentResolver.openOutputStream(uri)?.use { os ->
                        os.write(bytes)
                    }
                    "Download/Qing/$fileName"
                } else {
                    ""
                }
            } else {
                @Suppress("DEPRECATION")
                val dir = File(
                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                    "Qing",
                ).apply { mkdirs() }
                val out = File(dir, fileName)
                out.writeBytes(bytes)
                out.absolutePath
            }
        } catch (_: Exception) {
            ""
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        when (requestCode) {
            REQ_VPN_CONSENT -> {
                val cb = pendingStartResult
                pendingStartResult = null
                if (resultCode == Activity.RESULT_OK) {
                    QingVpnService.startService(this)
                    cb?.success(mapOf("ok" to true, "started" to true))
                } else {
                    cb?.success(mapOf("ok" to false, "started" to false, "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_vpn_cancelled)))
                }
            }
            REQ_PICK_FILE -> {
                val cb = pendingPickFileResult
                pendingPickFileResult = null
                if (resultCode != Activity.RESULT_OK || data?.data == null) {
                    cb?.success(mapOf("ok" to false, "cancelled" to true))
                    return
                }
                val uri = data.data!!
                bgExec.execute {
                    try {
                        var displayName = "imported.har"
                        contentResolver.query(uri, null, null, null, null)?.use { cursor ->
                            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                            if (idx >= 0 && cursor.moveToFirst()) {
                                displayName = cursor.getString(idx) ?: displayName
                            }
                        }
                        val maxTextBytes = 16 * 1024 * 1024
                        val bytes = contentResolver.openInputStream(uri)?.use { stream ->
                            val buf = ByteArray(8192)
                            val out = ByteArrayOutputStream()
                            var total = 0
                            while (true) {
                                val n = stream.read(buf)
                                if (n < 0) break
                                total += n
                                if (total > maxTextBytes) {
                                    throw IllegalStateException(QingLocaleHelper.getString(applicationContext, R.string.main_err_file_too_large))
                                }
                                out.write(buf, 0, n)
                            }
                            out.toByteArray()
                        } ?: ByteArray(0)
                        val content = String(bytes, Charsets.UTF_8)
                        mainHandler.post {
                            cb?.success(mapOf("ok" to true, "name" to displayName, "content" to content))
                        }
                    } catch (e: Exception) {
                        mainHandler.post {
                            cb?.success(mapOf("ok" to false, "error" to (e.message ?: QingLocaleHelper.getString(applicationContext, R.string.main_err_read_file))))
                        }
                    }
                }
            }
            REQ_BATTERY_OPT, REQ_NOTIF_SETTINGS -> {
                pushStateSnapshotAsync()
                mainHandler.postDelayed({ pushStateSnapshotAsync() }, 400L)
            }
            REQ_ALL_FILES_ACCESS -> {
                val cb = pendingAllFilesResult
                pendingAllFilesResult = null
                // 部分 ROM 即便用户已打开授权开关也返回 RESULT_CANCELED，以系统 API 实测为准。
                cb?.success(mapOf("granted" to hasAllFilesAccess(), "requested" to true))
            }
            REQ_INSTALL_PACKAGES -> {
                val apkPath = pendingInstallApkPath
                pendingInstallApkPath = ""
                if (apkPath.isNotEmpty() &&
                    (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || packageManager.canRequestPackageInstalls())
                ) {
                    launchApkInstaller(apkPath)
                }
            }
            REQ_PICK_FOLDER -> {
                val cb = pendingPickFolderResult
                pendingPickFolderResult = null
                if (resultCode != Activity.RESULT_OK || data?.data == null) {
                    cb?.success(mapOf("ok" to false, "cancelled" to true))
                    return
                }
                val uri = data.data!!
                val pickedPath = resolveDocumentTreeToPath(uri)
                if (pickedPath == null) {
                    cb?.success(
                        mapOf(
                            "ok" to false,
                            "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_local_dir_only),
                        ),
                    )
                    return
                }
                val pickedFile = File(pickedPath)
                val appendedQing = !pickedFile.name.equals("Qing", ignoreCase = true)
                val resolvedPath = if (appendedQing) {
                    File(pickedFile, "Qing").absolutePath
                } else {
                    pickedFile.absolutePath
                }
                cb?.success(
                    mapOf(
                        "ok" to true,
                        "pickedPath" to pickedFile.absolutePath,
                        "resolvedPath" to resolvedPath,
                        "appendedQing" to appendedQing,
                    ),
                )
            }
            REQ_PICK_BINARY_FILE -> {
                val cb = pendingPickBinaryResult
                pendingPickBinaryResult = null
                if (resultCode != Activity.RESULT_OK || data?.data == null) {
                    cb?.success(mapOf("ok" to false, "cancelled" to true))
                    return
                }
                val uri = data.data!!
                bgExec.execute {
                    try {
                        var displayName = "body.bin"
                        contentResolver.query(uri, null, null, null, null)?.use { cursor ->
                            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                            if (idx >= 0 && cursor.moveToFirst()) {
                                displayName = cursor.getString(idx) ?: displayName
                            }
                        }
                        val maxBinBytes = 16 * 1024 * 1024
                        var reportedSize = -1L
                        contentResolver.query(uri, null, null, null, null)?.use { cursor ->
                            val idx = cursor.getColumnIndex(OpenableColumns.SIZE)
                            if (idx >= 0 && cursor.moveToFirst() && !cursor.isNull(idx)) {
                                reportedSize = cursor.getLong(idx)
                            }
                        }
                        if (reportedSize > maxBinBytes) {
                            mainHandler.post {
                                cb?.success(mapOf("ok" to false, "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_file_too_large)))
                            }
                            return@execute
                        }
                        val mimeType = contentResolver.getType(uri) ?: "application/octet-stream"
                        val bytes = contentResolver.openInputStream(uri)?.use { stream ->
                            val buf = ByteArray(8192)
                            val out = ByteArrayOutputStream()
                            var total = 0
                            while (true) {
                                val n = stream.read(buf)
                                if (n < 0) break
                                total += n
                                if (total > maxBinBytes) {
                                    throw IllegalStateException(QingLocaleHelper.getString(applicationContext, R.string.main_err_file_too_large))
                                }
                                out.write(buf, 0, n)
                            }
                            out.toByteArray()
                        } ?: ByteArray(0)
                        val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                        mainHandler.post {
                            cb?.success(
                                mapOf(
                                    "ok" to true,
                                    "name" to displayName,
                                    "mimeType" to mimeType,
                                    "size" to bytes.size,
                                    "base64" to b64,
                                )
                            )
                        }
                    } catch (e: Exception) {
                        mainHandler.post {
                            cb?.success(mapOf("ok" to false, "error" to (e.message ?: QingLocaleHelper.getString(applicationContext, R.string.main_err_read_file))))
                        }
                    }
                }
            }
        }
    }

    private fun buildAppInfoMap(): Map<String, Any> {
        val pm = packageManager
        val pkgName = packageName
        var versionName = "1.0.0"
        var versionCode = 1L
        var signingKind = "unknown"
        try {
            val pkgInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getPackageInfo(
                    pkgName,
                    PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong()),
                )
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(pkgName, PackageManager.GET_SIGNING_CERTIFICATES)
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(pkgName, PackageManager.GET_SIGNATURES)
            }
            versionName = pkgInfo.versionName?.takeIf { it.isNotBlank() } ?: versionName
            versionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                pkgInfo.longVersionCode
            } else {
                @Suppress("DEPRECATION")
                pkgInfo.versionCode.toLong()
            }
            val sigBytes = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val si = pkgInfo.signingInfo
                when {
                    si == null -> null
                    si.hasMultipleSigners() -> si.apkContentsSigners.firstOrNull()?.toByteArray()
                    else -> si.signingCertificateHistory.firstOrNull()?.toByteArray()
                }
            } else {
                @Suppress("DEPRECATION")
                pkgInfo.signatures?.firstOrNull()?.toByteArray()
            }
            if (sigBytes != null && sigBytes.isNotEmpty()) {
                val cf = CertificateFactory.getInstance("X.509")
                val cert = cf.generateCertificate(ByteArrayInputStream(sigBytes)) as? X509Certificate
                val dn = cert?.subjectX500Principal?.name.orEmpty()
                signingKind = if (dn.contains("CN=Android Debug", ignoreCase = true)) {
                    "debug"
                } else {
                    "release"
                }
            }
        } catch (_: Exception) {
        }

        val abis = Build.SUPPORTED_ABIS?.filter { it.isNotBlank() } ?: emptyList()
        val isDebuggable = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

        return mapOf(
            "versionName" to versionName,
            "versionCode" to versionCode,
            "packageName" to pkgName,
            "supportedAbis" to abis,
            "primaryAbi" to (abis.firstOrNull() ?: ""),
            "androidRelease" to (Build.VERSION.RELEASE ?: ""),
            "sdkInt" to Build.VERSION.SDK_INT,
            "manufacturer" to (Build.MANUFACTURER ?: ""),
            "brand" to (Build.BRAND ?: ""),
            "model" to (Build.MODEL ?: ""),
            "isDebuggable" to isDebuggable,
            "signingKind" to signingKind,
            "appIconPng" to loadOwnAppIconBase64(),
        )
    }

    private fun loadOwnAppIconBase64(): String {
        cachedAppIconPngBase64?.let { return it }
        return try {
            val drawable = packageManager.getApplicationIcon(applicationInfo)
            val size = 192
            val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bmp)
            drawable.setBounds(0, 0, size, size)
            drawable.draw(canvas)
            val out = ByteArrayOutputStream()
            bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
            bmp.recycle()
            Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP).also {
                cachedAppIconPngBase64 = it
            }
        } catch (_: Exception) {
            ""
        }
    }

    private fun readNoticeAssetSafe(fileName: String): Map<String, Any> {
        if (fileName !in ALLOWED_NOTICE_FILES) {
            return mapOf("ok" to false, "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_unsupported_license))
        }
        return try {
            val text = assets.open("notices/$fileName").bufferedReader(Charsets.UTF_8).use {
                it.readText()
            }
            mapOf("ok" to true, "fileName" to fileName, "content" to text)
        } catch (e: Exception) {
            mapOf("ok" to false, "error" to (e.message ?: QingLocaleHelper.getString(applicationContext, R.string.main_err_read_license)))
        }
    }

    private fun openExternalHttpUrl(rawUrl: String): Map<String, Any> {
        val uri = try {
            URI(rawUrl)
        } catch (_: Exception) {
            return mapOf("ok" to false, "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_invalid_url))
        }
        val scheme = uri.scheme?.lowercase().orEmpty()
        if (scheme != "https" && scheme != "http") {
            return mapOf("ok" to false, "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_http_url_only))
        }
        return try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(rawUrl)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(intent)
            mapOf("ok" to true)
        } catch (e: Exception) {
            mapOf("ok" to false, "error" to (e.message ?: QingLocaleHelper.getString(applicationContext, R.string.main_err_no_browser)))
        }
    }

    private fun launchApkInstaller(filePath: String): Map<String, Any> {
        if (filePath.isBlank()) {
            return mapOf(
                "ok" to false,
                "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_upd_install_failed, "empty path"),
            )
        }
        return try {
            val updatesRoot = UpdateManager.updatesDir(applicationContext).canonicalFile
            val apkFile = File(filePath).canonicalFile
            if (!apkFile.isFile || !apkFile.path.startsWith(updatesRoot.path + File.separator)) {
                return mapOf(
                    "ok" to false,
                    "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_upd_install_failed, "invalid apk path"),
                )
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
                pendingInstallApkPath = apkFile.absolutePath
                val permIntent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:$packageName"),
                )
                @Suppress("DEPRECATION")
                startActivityForResult(permIntent, REQ_INSTALL_PACKAGES)
                return mapOf(
                    "ok" to false,
                    "needsPermission" to true,
                    "error" to QingLocaleHelper.getString(applicationContext, R.string.main_err_upd_install_perm),
                )
            }
            val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", apkFile)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(intent)
            mapOf("ok" to true)
        } catch (e: Exception) {
            mapOf(
                "ok" to false,
                "error" to QingLocaleHelper.getString(
                    applicationContext,
                    R.string.main_err_upd_install_failed,
                    e.message ?: e.javaClass.simpleName,
                ),
            )
        }
    }

    private fun hasAllFilesAccess(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) ==
                PackageManager.PERMISSION_GRANTED
        }
    }

    private fun resolveDocumentTreeToPath(uri: Uri): String? {
        if (uri.authority != "com.android.externalstorage.documents") {
            return null
        }
        val docId = try {
            DocumentsContract.getTreeDocumentId(uri)
        } catch (_: Exception) {
            return null
        }
        val sep = docId.indexOf(':')
        if (sep <= 0) return null
        val volumeId = docId.substring(0, sep)
        val rawRel = docId.substring(sep + 1).replace('\\', '/').trim('/')
        val safeSegments = rawRel.split('/').filter { it.isNotEmpty() && it != "." }
        if (safeSegments.any { it == ".." }) return null

        val baseDir: File? = when {
            volumeId.equals("primary", ignoreCase = true) -> {
                @Suppress("DEPRECATION")
                Environment.getExternalStorageDirectory()
            }
            volumeId.equals("home", ignoreCase = true) -> {
                @Suppress("DEPRECATION")
                File(Environment.getExternalStorageDirectory(), "Documents")
            }
            else -> {
                val sm = getSystemService(Context.STORAGE_SERVICE) as? StorageManager
                var matched: File? = null
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && sm != null) {
                    for (vol in sm.storageVolumes) {
                        if (vol.uuid?.equals(volumeId, ignoreCase = true) == true) {
                            matched = vol.directory
                            break
                        }
                    }
                }
                matched ?: File("/storage/$volumeId").takeIf { it.exists() && it.isDirectory }
            }
        }
        if (baseDir == null) return null
        var target = baseDir
        for (seg in safeSegments) {
            target = File(target, seg)
        }
        return target.absolutePath
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_LEGACY_STORAGE) {
            val cb = pendingLegacyStorageResult
            pendingLegacyStorageResult = null
            cb?.success(mapOf("granted" to hasAllFilesAccess(), "requested" to true))
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_POST_NOTIF)
            }
        }
    }
}
