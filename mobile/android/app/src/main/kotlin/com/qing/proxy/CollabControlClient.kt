package com.qing.proxy

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * 移动端与桌面端协同控制通道的共享客户端：
 * - 所有局域网控制请求统一经由 NetworkMonitor.openLanAwareConnection 发出（优先走物理 Wi-Fi/有线网卡并强制 NO_PROXY），
 *   彻底解决手机 Wi-Fi + 蜂窝双开或系统代理干扰导致的无法连接桌面端；
 * - 桌面端 DHCP 换 IP 或多网卡选错时，自动通过局域网 UDP 发现 + 证书 SHA-256 指纹精准寻回新地址并无缝重连；
 * - 供主界面、状态栏磁贴、悬浮窗、通知栏一键重连与 VPN 后台守护共同复用。
 */
object CollabControlClient {
    private val exec = Executors.newSingleThreadExecutor()
    private val hedgeExec: ScheduledExecutorService = Executors.newScheduledThreadPool(2) { r ->
        Thread(r, "qing-collab-hedge").apply { isDaemon = true }
    }
    private val mainHandler = Handler(Looper.getMainLooper())
    private val waking = AtomicBoolean(false)

    data class WakeupResult(
        val ok: Boolean,
        val capturing: Boolean = false,
        val proxyPort: Int = 0,
        val uiPort: Int = 0,
        val desktopId: String = "",
        val instanceId: String = "",
        val statusCode: Int = 0,
        val needsRePair: Boolean = false,
        val identityMismatch: Boolean = false,
        val rediscovered: Boolean = false,
        val newProxyAddr: String = "",
        val newControlAddr: String = "",
        val candidateName: String = "",
        val candidateDesktopId: String = "",
        val candidateCaSha256: String = "",
        val candidateCaHashFile: String = "",
        val error: String = "",
    )

    data class RediscoveredDesktop(
        val proxyAddr: String,
        val controlAddr: String,
        val name: String,
        val desktopId: String,
        val capturing: Boolean,
        val caSha256: String,
        val caHashFile: String,
        val proxyPort: Int,
        val uiPort: Int,
    )

    fun replacePort(rawAddr: String, port: Int): String {
        var s = rawAddr.trim()
        if (s.isEmpty()) return ""
        val schemeIdx = s.indexOf("://")
        if (schemeIdx >= 0) s = s.substring(schemeIdx + 3)
        val slashIdx = s.indexOf('/')
        if (slashIdx >= 0) s = s.substring(0, slashIdx)
        val qIdx = s.indexOf('?')
        if (qIdx >= 0) s = s.substring(0, qIdx)
        if (s.isEmpty()) return ""
        val host = if (s.startsWith("[")) {
            val closeIdx = s.indexOf(']')
            if (closeIdx > 1) s.substring(1, closeIdx) else s.substring(1)
        } else {
            val firstColon = s.indexOf(':')
            val lastColon = s.lastIndexOf(':')
            if (firstColon != -1 && firstColon != lastColon) {
                s
            } else if (lastColon > 0) {
                s.substring(0, lastColon)
            } else {
                s
            }
        }.trim()
        if (host.isEmpty()) return ""
        return if (host.contains(':')) "[$host]:$port" else "$host:$port"
    }

    fun requestDesktopStartCapture(
        controlAddr: String,
        token: String = "",
        ctx: Context? = null,
        manual: Boolean = false,
    ): WakeupResult {
        val clean = controlAddr.trim()
            .removePrefix("http://")
            .removePrefix("https://")
            .substringBefore("/")
            .substringBefore("?")
            .trim()
        if (clean.isEmpty()) {
            return WakeupResult(
                ok = false,
                error = if (ctx != null) QingLocaleHelper.getString(ctx, R.string.collab_err_empty_ctrl)
                else "Desktop control address is empty. Configure it in the Collab tab first.",
            )
        }
        val cleanToken = token.trim()
        return try {
            val url = URL("http://$clean/qing/collab/start-capture")
            val isLan = NetworkMonitor.isLanHost(url.host.orEmpty())
            val connectTimeout = if (isLan) 1200 else 3000
            val readTimeout = if (isLan) 3000 else 5000
            val (code, body) = NetworkMonitor.executeLanAwareHttp(
                url,
                connectTimeoutMs = connectTimeout,
                readTimeoutMs = readTimeout,
            ) { conn ->
                conn.requestMethod = "POST"
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                if (cleanToken.isNotEmpty()) {
                    conn.setRequestProperty("X-Qing-Collab-Token", cleanToken)
                }
                val payload = if (manual) """{"manual":true}""" else """{"manual":false}"""
                conn.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
                val c = conn.responseCode
                val b = (if (c in 200..299) conn.inputStream else conn.errorStream)
                    ?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                c to b
            }
            if (code in 200..299) {
                val j = try {
                    JSONObject(body)
                } catch (_: Exception) {
                    JSONObject()
                }
                WakeupResult(
                    ok = j.optBoolean("ok", true),
                    capturing = j.optBoolean("capturing", true),
                    proxyPort = j.optInt("proxyPort", 0),
                    uiPort = j.optInt("uiPort", 0),
                    desktopId = j.optString("desktopId", "").trim(),
                    instanceId = j.optString("instanceId", ""),
                    statusCode = code,
                    error = j.optString("error", ""),
                )
            } else {
                val serverErr = extractServerError(body)
                when (code) {
                    403 -> WakeupResult(
                        ok = false,
                        statusCode = 403,
                        error = if (serverErr.isNotEmpty()) {
                            if (ctx != null) QingLocaleHelper.getString(ctx, R.string.collab_err_forbidden_detail, serverErr)
                            else "Desktop denied access (HTTP 403): $serverErr"
                        } else {
                            if (ctx != null) QingLocaleHelper.getString(ctx, R.string.collab_err_forbidden_lan)
                            else "Desktop denied access (HTTP 403). Make sure both devices are on the same LAN."
                        },
                    )
                    else -> WakeupResult(
                        ok = false,
                        statusCode = code,
                        error = if (serverErr.isNotEmpty()) {
                            if (ctx != null) QingLocaleHelper.getString(ctx, R.string.collab_err_remote_start_detail, code, serverErr)
                            else "Failed to start desktop capture remotely (HTTP $code): $serverErr"
                        } else {
                            if (ctx != null) QingLocaleHelper.getString(ctx, R.string.collab_err_remote_start_http, code)
                            else "Failed to start desktop capture remotely: HTTP $code"
                        },
                    )
                }
            }
        } catch (e: Exception) {
            val hint = e.message ?: if (ctx != null) QingLocaleHelper.getString(ctx, R.string.collab_err_check_lan_hint)
                else "Ensure desktop qing is running on the same LAN"
            WakeupResult(
                ok = false,
                error = if (ctx != null) QingLocaleHelper.getString(ctx, R.string.collab_err_unreachable_fmt, clean, hint)
                else "Cannot reach desktop ($clean): $hint",
            )
        }
    }

    /**
     * 仅按独立持久化的 desktopId 在局域网查找同一台桌面端的候选新地址（供 UI 展示并由用户手动确认，绝不静默改写配置）。
     * 严禁按 caSha256 或主机名回退匹配，彻底避免多台共用证书/同主机名电脑串台。
     */
    fun findCandidateDesktopByIdentity(
        ctx: Context,
        expectedDesktopId: String,
        currentControlAddr: String,
        timeoutMs: Int = 900,
    ): RediscoveredDesktop? {
        val normWantId = expectedDesktopId.trim()
        if (normWantId.isEmpty()) return null
        return try {
            QingVpnService.ensureCoreStarted(ctx.applicationContext)
            val raw = QingCoreJni.nativeDiscoverDesktops(timeoutMs)
            val root = JSONObject(raw)
            val arr = root.optJSONArray("desktops") ?: JSONArray()
            if (arr.length() == 0) return null

            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i) ?: continue
                val host = item.optString("host", "").trim()
                if (host.isEmpty()) continue
                var pPort = item.optInt("proxyPort", 9000).let { if (it > 0) it else 9000 }
                var uPort = item.optInt("uiPort", 9001).let { if (it > 0) it else 9001 }
                var name = item.optString("name", "").trim()
                var did = item.optString("desktopId", "").trim()
                var capturing = item.optBoolean("capturing", false)
                var sha = item.optString("caSha256", "").trim().replace(":", "").uppercase()
                var hashFile = item.optString("caHashFile", "").trim()

                if (did.isEmpty()) {
                    try {
                        val pingRaw = QingCoreJni.nativePingDesktop("$host:$uPort")
                        val pj = JSONObject(pingRaw)
                        if (pj.optBoolean("ok", false)) {
                            val info = pj.optJSONObject("info")
                            if (info != null) {
                                did = info.optString("desktopId", "").trim()
                                sha = info.optString("caSha256", sha).trim().replace(":", "").uppercase()
                                hashFile = info.optString("caHashFile", hashFile).trim()
                                name = info.optString("name", name).trim()
                                capturing = info.optBoolean("capturing", capturing)
                                val pp = info.optInt("proxyPort", 0)
                                val up = info.optInt("uiPort", 0)
                                if (pp > 0) pPort = pp
                                if (up > 0) uPort = up
                            }
                        }
                    } catch (_: Exception) {
                    }
                }

                if (did.isNotEmpty() && did.equals(normWantId, ignoreCase = true)) {
                    val ctrlAddr = "$host:$uPort"
                    if (ctrlAddr.equals(currentControlAddr.trim(), ignoreCase = true)) {
                        continue
                    }
                    return RediscoveredDesktop(
                        proxyAddr = "$host:$pPort",
                        controlAddr = ctrlAddr,
                        name = name.ifEmpty { host },
                        desktopId = did,
                        capturing = capturing,
                        caSha256 = sha,
                        caHashFile = hashFile,
                        proxyPort = pPort,
                        uiPort = uPort,
                    )
                }
            }
            null
        } catch (_: Exception) {
            null
        }
    }

    /**
     * 远程唤起指定桌面端（禁止静默改写已保存 IP）：
     * - 直连成功且 desktopId 不冲突时，仅同步同主机代理监听端口；
     * - 直连发现 desktopId 冲突，或网络层不可达时，仅查找同 desktopId 的候选新地址返回给上层，由用户手动确认后再更新。
     */
    fun requestDesktopStartCaptureWithRediscover(
        ctx: Context,
        controlAddr: String,
        token: String,
        targetProfileId: String = "",
        expectedDesktopId: String = "",
        manual: Boolean = false,
    ): WakeupResult {
        val appCtx = ctx.applicationContext
        NetworkMonitor.start(appCtx)
        val active = if (targetProfileId.isNotBlank()) {
            QingPrefs.getDesktopById(appCtx, targetProfileId)
        } else {
            QingPrefs.getActiveDesktop(appCtx)
        }
        val resolvedProfileId = targetProfileId.ifBlank { active?.id.orEmpty() }
        val resolvedExpectedDid = expectedDesktopId.ifBlank { active?.desktopId.orEmpty() }

        // 若已知 desktopId，在直连超过 250ms 仍未响应时并行发起一次局域网 UDP 寻回，
        // 正常直连（通常 < 50ms）不会发出额外广播；若桌面端换了 IP 或断网则可几乎零额外等待完成识别。
        val hedgedRef = AtomicReference<Future<RediscoveredDesktop?>?>(null)
        val hedgeTask = if (resolvedExpectedDid.isNotBlank() && controlAddr.isNotBlank()) {
            hedgeExec.schedule({
                val fut = hedgeExec.submit<RediscoveredDesktop?> {
                    findCandidateDesktopByIdentity(appCtx, resolvedExpectedDid, controlAddr, timeoutMs = 900)
                }
                hedgedRef.set(fut)
            }, 250L, TimeUnit.MILLISECONDS)
        } else {
            null
        }

        fun awaitCandidate(): RediscoveredDesktop? {
            hedgeTask?.cancel(false)
            val existing = hedgedRef.get()
            if (existing != null) {
                return try {
                    existing.get(1100L, TimeUnit.MILLISECONDS)
                } catch (_: Exception) {
                    null
                }
            }
            return findCandidateDesktopByIdentity(appCtx, resolvedExpectedDid, controlAddr, timeoutMs = 900)
        }

        val first = try {
            requestDesktopStartCapture(controlAddr, token, ctx, manual = manual)
        } finally {
            hedgeTask?.cancel(false)
        }
        if (first.ok) {
            if (resolvedExpectedDid.isNotBlank() &&
                first.desktopId.isNotBlank() &&
                !resolvedExpectedDid.equals(first.desktopId, ignoreCase = true)
            ) {
                val cand = awaitCandidate()
                val mismatchMsg = QingLocaleHelper.getString(
                    appCtx,
                    R.string.vpn_alert_identity_mismatch_msg,
                    active?.displayName ?: controlAddr,
                    controlAddr,
                    controlAddr,
                )
                return WakeupResult(
                    ok = false,
                    desktopId = first.desktopId,
                    identityMismatch = true,
                    rediscovered = cand != null,
                    newProxyAddr = cand?.proxyAddr.orEmpty(),
                    newControlAddr = cand?.controlAddr.orEmpty(),
                    candidateName = cand?.name.orEmpty(),
                    candidateDesktopId = cand?.desktopId.orEmpty(),
                    candidateCaSha256 = cand?.caSha256.orEmpty(),
                    candidateCaHashFile = cand?.caHashFile.orEmpty(),
                    error = mismatchMsg,
                )
            }
            hedgedRef.get()?.cancel(true)
            if (first.proxyPort > 0 && resolvedProfileId.isNotBlank()) {
                QingPrefs.updateDesktopProxyPort(
                    ctx = appCtx,
                    targetId = resolvedProfileId,
                    proxyPort = first.proxyPort,
                    expectedDesktopId = first.desktopId.ifBlank { resolvedExpectedDid },
                )
            }
            return first
        }
        if (first.statusCode != 0) {
            hedgedRef.get()?.cancel(true)
            return first
        }

        val found = awaitCandidate() ?: return first

        return first.copy(
            rediscovered = true,
            newProxyAddr = found.proxyAddr,
            newControlAddr = found.controlAddr,
            candidateName = found.name,
            candidateDesktopId = found.desktopId,
            candidateCaSha256 = found.caSha256,
            candidateCaHashFile = found.caHashFile,
            error = QingLocaleHelper.getString(
                appCtx,
                R.string.vpn_alert_ip_changed_msg,
                active?.displayName ?: found.name,
                active?.proxyAddr ?: controlAddr,
                found.proxyAddr,
            ),
        )
    }

    /**
     * 供状态栏磁贴、悬浮窗与 VPN 授权回调复用：
     * - 单体模式或通用外部代理直接启动 VPN；
     * - Qing 协同模式先软尝试远程唤起桌面端抓包（含自动寻回新 IP 与同步监听端口），
     *   即使唤起失败也不阻塞启动 VPN，直接按已配置代理端口转发。
     */
    fun startCaptureWithDesktopWakeup(
        ctx: Context,
        onComplete: ((ok: Boolean, error: String?) -> Unit)? = null,
    ) {
        val appCtx = ctx.applicationContext
        NetworkMonitor.start(appCtx)
        if (QingPrefs.getMode(appCtx) != QingPrefs.MODE_COLLABORATIVE) {
            QingVpnService.startService(appCtx)
            onComplete?.invoke(true, null)
            return
        }

        val proxyAddr = QingPrefs.getCollabAddr(appCtx).trim()
        if (proxyAddr.isBlank()) {
            val msg = QingLocaleHelper.getString(appCtx, R.string.collab_err_unconfigured_addr)
            notifyFailure(appCtx, QingLocaleHelper.getString(appCtx, R.string.collab_title_start_failed), msg, needsRePair = false)
            onComplete?.invoke(false, msg)
            return
        }

        val active = QingPrefs.getActiveDesktop(appCtx)
        if (active != null && !active.isQingDesktop) {
            QingVpnService.clearCollabAlertNotification(appCtx)
            QingVpnService.startService(appCtx)
            onComplete?.invoke(true, null)
            return
        }

        val ctrlAddr = QingPrefs.getCollabApiAddr(appCtx)
            .ifBlank { replacePort(proxyAddr, 9001) }
        val token = QingPrefs.getCollabToken(appCtx)
        if (ctrlAddr.isBlank()) {
            QingVpnService.startService(appCtx)
            onComplete?.invoke(true, null)
            return
        }

        if (!waking.compareAndSet(false, true)) {
            return
        }
        exec.execute {
            try {
                val res = requestDesktopStartCaptureWithRediscover(
                    ctx = appCtx,
                    controlAddr = ctrlAddr,
                    token = token,
                    targetProfileId = active?.id.orEmpty(),
                    expectedDesktopId = active?.desktopId.orEmpty(),
                    manual = true,
                )
                if (res.ok) {
                    QingVpnService.clearCollabAlertNotification(appCtx)
                } else if (res.identityMismatch) {
                    // 身份冲突：旧 IP 当前响应的是另一台电脑，磁贴/悬浮窗必须中止起 VPN 防止流量串台外泄。
                    if (res.rediscovered && active != null && res.newProxyAddr.isNotBlank()) {
                        QingVpnService.recordCollabCandidate(
                            ctx = appCtx,
                            profile = active,
                            newProxyAddr = res.newProxyAddr,
                            newControlAddr = res.newControlAddr,
                            candidateName = res.candidateName,
                            candidateDesktopId = res.candidateDesktopId,
                            candidateCaSha256 = res.candidateCaSha256,
                            candidateCaHashFile = res.candidateCaHashFile,
                            postNotif = true,
                        )
                    } else {
                        val title = QingLocaleHelper.getString(appCtx, R.string.vpn_alert_identity_mismatch_title)
                        val msg = res.error.ifBlank {
                            QingLocaleHelper.getString(
                                appCtx,
                                R.string.vpn_alert_identity_mismatch_msg,
                                active?.displayName ?: ctrlAddr,
                                ctrlAddr,
                                ctrlAddr,
                            )
                        }
                        QingVpnService.recordCollabIdentityMismatch(appCtx, title, msg)
                        mainHandler.post {
                            try {
                                Toast.makeText(appCtx, msg, Toast.LENGTH_LONG).show()
                            } catch (_: Exception) {
                            }
                        }
                    }
                    mainHandler.post { onComplete?.invoke(false, res.error) }
                    return@execute
                } else if (res.rediscovered && active != null && res.newProxyAddr.isNotBlank()) {
                    QingVpnService.recordCollabCandidate(
                        ctx = appCtx,
                        profile = active,
                        newProxyAddr = res.newProxyAddr,
                        newControlAddr = res.newControlAddr,
                        candidateName = res.candidateName,
                        candidateDesktopId = res.candidateDesktopId,
                        candidateCaSha256 = res.candidateCaSha256,
                        candidateCaHashFile = res.candidateCaHashFile,
                        postNotif = true,
                    )
                }
                QingVpnService.startService(appCtx)
                mainHandler.post { onComplete?.invoke(true, null) }
            } finally {
                waking.set(false)
            }
        }
    }

    private fun extractServerError(body: String): String {
        val trimmed = body.trim()
        if (trimmed.isEmpty()) return ""
        return try {
            val j = JSONObject(trimmed)
            j.optString("error", "").trim().ifEmpty { trimmed.take(160) }
        } catch (_: Exception) {
            trimmed.take(160)
        }
    }

    private fun notifyFailure(ctx: Context, title: String, msg: String, needsRePair: Boolean) {
        QingVpnService.showCollabAlertNotification(ctx, title, msg, needsRePair)
        mainHandler.post {
            try {
                Toast.makeText(ctx, msg, Toast.LENGTH_LONG).show()
            } catch (_: Exception) {
            }
        }
    }
}
