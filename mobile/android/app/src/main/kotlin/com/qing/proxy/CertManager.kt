package com.qing.proxy

import android.app.Activity
import android.content.ContentValues
import android.content.Context
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.security.KeyChain
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream

/**
 * 安卓 CA 证书管理（独立 CA 与多桌面端 CA 彻底解耦 + 共存）：
 * - 严格按 SHA-256 指纹核验系统证书 / 用户证书 / Magisk·KernelSU·APatch 证书模块，杜绝文件名碰撞误判；
 * - 手机本机独立根 CA 与各台已配对桌面端根 CA 独立检测、支持在证书模块中免重启热追加共存；
 * - 仅将真正已过期或不属于本机与任何已保存桌面端的孤立 qing CA 判定为失效可清理证书。
 */
object CertManager {

    private const val MODULE_ASSET_NAME = "qing-cert-magisk-v1.1.0.zip"
    private const val LAST_FAILED_MODULE_ZIP = "qing-cert-module-last-failed.zip"
    private const val MODULE_TARGET_VERSION = "v1.1.0"
    private const val MODULE_TARGET_VERSION_CODE = 10100
    private const val MODULE_HOTPATCH_MIN_VERSION_CODE = 10000
    private const val MODULE_TARGET_CAP_VERSION = 2
    private const val MODULE_DIR = "/data/adb/modules/qing-cert-magisk"
    private const val MODULE_UPDATE_DIR = "/data/adb/modules_update/qing-cert-magisk"
    private const val MODULE_CTL = "/data/adb/modules/qing-cert-magisk/bin/ctl.sh"
    private const val MODULE_LIB = "/data/adb/modules/qing-cert-magisk/bin/lib.sh"
    private const val MODULE_STORE_DIR = "/data/adb/cacerts-store/certs"
    private const val MODULE_LEGACY_CERTS_DIR = "/data/adb/modules/qing-cert-magisk/certs"
    private const val MODULE_BUILTIN_CERTS_DIR = "/data/adb/modules/qing-cert-magisk/builtin-certs"
    private const val MODULE_UPDATE_BUILTIN_DIR = "/data/adb/modules_update/qing-cert-magisk/builtin-certs"
    private const val MODULE_STATE_DIR = "/data/adb/cacerts-store/state"
    private const val MODULE_DIRECT_SESSION_DIR = "/data/adb/cacerts-store/state/direct-certs"
    private const val MODULE_PLACEHOLDER = "/data/adb/modules/qing-cert-magisk/bin/slot-placeholder.pem"
    private val CERT_FILE_REGEX = Regex("^[0-9a-fA-F]{8}\\.\\d{1,2}$")
    private val HASH8_REGEX = Regex("^[0-9a-fA-F]{8}$")

    data class RootCheckResult(
        val ok: Boolean,
        val errorCode: String = "",
        val detail: String = "",
    )

    class DesktopCertFetchException(
        val errorCode: String,
        val httpCode: Int = 0,
        val detail: String,
        cause: Throwable? = null,
    ) : RuntimeException(detail, cause)

    data class FetchedCert(
        val pemBytes: ByteArray,
        val sha256: String, // 带冒号大写
        val sha256Compact: String, // 无冒号大写
        val hashFile: String, // 8 位小端 MD5 + .0
        val subjectCN: String,
    )

    /**
     * 将模块刷入脚本退出码与输出归类为结构化错误码，供 Flutter 端渲染 5 语种原因与排查建议。
     */
    fun classifyModuleFlashError(exitCode: Int, output: String): String {
        val low = output.lowercase(Locale.US)
        return when {
            output.contains("__NO_CLI__") -> "module_no_cli"
            low.contains("uapi version mismatch") ||
                (low.contains("uapi") && low.contains("mismatch")) ||
                (low.contains("kernel=0") && low.contains("ksud=")) -> "module_uapi_mismatch"
            low.contains("api 26") || low.contains("android 8.0") -> "module_api_unsupported"
            low.contains("no space left") || low.contains("enospc") || low.contains("not enough space") -> "module_no_space"
            low.contains("read-only file system") || low.contains("erofs") -> "module_read_only"
            low.contains("unzip") || low.contains("corrupt") || low.contains("bad archive") || low.contains("invalid zip") -> "module_zip_corrupt"
            low.contains("reboot") || low.contains("pending") || low.contains("already updated") -> "module_pending_reboot"
            low.contains("permission denied") || low.contains("eacces") || low.contains("operation not permitted") -> "module_perm_denied"
            exitCode == 127 -> "module_no_cli"
            else -> "module_flash_failed"
        }
    }

    /**
     * 将 ctl.sh put 热更新退出码与输出归类为结构化错误码。
     */
    fun classifyHotUpdateError(exitCode: Int, output: String): String {
        val low = output.lowercase(Locale.US)
        return when {
            low.contains("error=busy") || low.contains("lock") && low.contains("busy") -> "hot_lock_busy"
            low.contains("bad file descriptor") || low.contains("flock") || low.contains("syntax error") -> "hot_script_error"
            low.contains("no space left") || low.contains("enospc") -> "module_no_space"
            low.contains("read-only file system") || low.contains("erofs") -> "module_read_only"
            exitCode == 2 -> "hot_invalid_hash"
            exitCode == 3 -> "hot_src_missing"
            exitCode == 4 || exitCode == 5 -> "hot_invalid_pem"
            exitCode == 6 -> "hot_write_failed"
            exitCode == 7 -> "hot_slot_exhausted"
            exitCode == 8 -> "hot_mount_failed"
            exitCode == 127 || low.contains("not found") -> "hot_script_error"
            else -> "hot_update_failed"
        }
    }

    /**
     * 将移除/清理证书退出码与输出归类为结构化错误码。
     */
    fun classifyDeleteError(exitCode: Int, output: String): String {
        val low = output.lowercase(Locale.US)
        return when {
            low.contains("error=busy") || (low.contains("lock") && low.contains("busy")) -> "hot_lock_busy"
            low.contains("bad file descriptor") || low.contains("flock") || low.contains("syntax error") -> "hot_script_error"
            low.contains("read-only file system") || low.contains("erofs") -> "module_read_only"
            low.contains("permission denied") || low.contains("eacces") || low.contains("operation not permitted") -> "module_perm_denied"
            else -> "delete_failed"
        }
    }

    /**
     * 将 Root 系统直装退出码与输出归类为结构化错误码。
     */
    fun classifySystemInstallError(exitCode: Int, output: String): String {
        val low = output.lowercase(Locale.US)
        return when {
            low.contains("no space left") || low.contains("enospc") -> "module_no_space"
            low.contains("read-only file system") || low.contains("erofs") -> "module_read_only"
            low.contains("permission denied") || low.contains("eacces") || low.contains("operation not permitted") -> "module_perm_denied"
            else -> "system_install_failed"
        }
    }

    fun classifyDesktopFetchError(t: Throwable, httpCode: Int = 0): String {
        if (httpCode in 401..401 || httpCode == 403) return "desktop_http_401_403"
        if (httpCode == 404) return "desktop_http_404"
        if (httpCode in 500..599) return "desktop_http_5xx"
        if (httpCode > 0) return "desktop_http_other"
        return when (t) {
            is DesktopCertFetchException -> t.errorCode
            is SocketTimeoutException -> "desktop_timeout"
            is ConnectException, is UnknownHostException, is NoRouteToHostException -> "desktop_unreachable"
            else -> "desktop_unreachable"
        }
    }

    fun inspectStatus(
        ctx: Context,
        caPath: String,
        caHashFile: String,
        caSource: String = "standalone",
        caDesktopName: String = "",
        caNotAfter: String = "",
        caExpired: Boolean = false,
        knownDesktops: List<QingPrefs.DesktopProfile> = emptyList(),
    ): Map<String, Any> {
        val caFile = File(caPath)
        val pemBytes = if (caFile.exists()) caFile.readBytes() else ByteArray(0)
        val curCert = parsePemCert(pemBytes)
        val sha256 = if (curCert != null) certSha256(curCert) else ""
        val sha256Compact = sha256.replace(":", "").uppercase(Locale.US)
        // 始终从磁盘 PEM 本体派生真实 subject_hash_old，避免上游缓存旧 caHash 查错槽位
        val effectiveHashFile = if (curCert != null) {
            computeAndroidCertHash(curCert)
        } else {
            caHashFile.trim()
        }

        val hasRoot = checkRootAvailable()
        val rootFramework = if (hasRoot) detectRootFramework() else ""
        val rootFamily = rootFrameworkFamily(rootFramework)

        // 建立已知有效指纹映射表（本机独立 CA + 所有已保存 Qing 桌面端 CA，过滤通用外部代理）
        val qingDesktops = knownDesktops.filter { it.isQingDesktop }
        val knownOwners = HashMap<String, String>()
        if (sha256Compact.isNotEmpty()) {
            knownOwners[sha256Compact] = QingLocaleHelper.getString(ctx, R.string.cert_owner_local)
        }
        for (d in qingDesktops) {
            val dSha = d.caSha256.replace(":", "").uppercase(Locale.US)
            if (dSha.isNotEmpty() && !knownOwners.containsKey(dSha)) {
                knownOwners[dSha] = QingLocaleHelper.getString(ctx, R.string.cert_owner_desktop_fmt, d.displayName)
            }
        }

        // 1. 区分 AndroidCAStore 中的用户证书（user:）与系统证书（system:），避免把系统证书误算成用户级 CA
        val (userStoreShas, systemStoreShas) = loadAndroidCAStoreShas()
        val userInstalled = sha256Compact.isNotEmpty() && userStoreShas.contains(sha256Compact)

        // 2. 严格按 SHA-256 指纹检测本机独立 CA 是否已真实生效于系统信任库（兼容 Android 14+ APEX 槽位错位 .1/.2）
        val systemInstalled = checkSystemCertInstalled(effectiveHashFile, sha256Compact, hasRoot, systemStoreShas)

        // 3. 检测与桌面端一致的证书模块（/data/adb/modules/qing-cert-magisk + /data/adb/cacerts-store/certs）
        val modInfo = if (hasRoot) {
            inspectCertModule(sha256Compact, knownOwners)
        } else {
            ModuleInspectResult()
        }
        // 已知模块框架或检测到 /data/adb/modules 目录即视为具备模块安装能力，兼容未列举的 Root 管理器分支
        val supportsModule = hasRoot && (
            rootFamily == "magisk" ||
                rootFamily == "ksu" ||
                rootFamily == "apatch" ||
                modInfo.modulesDirAvailable
        )
        val directSystemCerts = QingPrefs.getDirectSystemCerts(ctx, modInfo.kernelBootId)
        val moduleShaToFile = HashMap<String, String>()
        for (mc in modInfo.certs) {
            if (mc["expired"] == true) continue
            val sha = (mc["sha256"] as? String)?.uppercase(Locale.US).orEmpty()
            val fn = (mc["fileName"] as? String).orEmpty()
            if (sha.isNotEmpty() && fn.isNotEmpty() && !moduleShaToFile.containsKey(sha)) {
                moduleShaToFile[sha] = fn
            }
        }
        val moduleShaSet = moduleShaToFile.keys

        // 4. 检测每台已保存 Qing 桌面端根 CA 的安装状态（外部代理不提供 Qing 证书管理端口，直接过滤）
        val desktopCerts = qingDesktops.map { d ->
            val dSha = d.caSha256.replace(":", "").uppercase(Locale.US)
            val dHash = d.caHashFile.trim().ifBlank { moduleShaToFile[dSha].orEmpty() }
            val inMod = dSha.isNotEmpty() && moduleShaSet.contains(dSha)
            val sysOk = if (dSha.isNotEmpty()) {
                checkSystemCertInstalled(dHash, dSha, hasRoot, systemStoreShas)
            } else {
                false
            }
            val usrOk = dSha.isNotEmpty() && userStoreShas.contains(dSha)
            val modActiveForDesk = modInfo.installed && modInfo.state == "active" && inMod && sysOk
            val effOk = sysOk
            val effVia = when {
                modActiveForDesk -> "module"
                sysOk && directSystemCerts.containsKey(dSha) -> "system_direct"
                sysOk -> "system_other"
                usrOk -> "user"
                else -> "none"
            }
            mapOf(
                "desktopId" to d.id,
                "displayName" to d.displayName,
                "defaultName" to d.defaultName,
                "proxyAddr" to d.proxyAddr,
                "controlAddr" to d.effectiveControlAddr,
                "caSha256" to dSha,
                "caHashFile" to dHash,
                "inModule" to inMod,
                "systemInstalled" to sysOk,
                "userInstalled" to usrOk,
                "effectiveInstalled" to effOk,
                "effectiveVia" to effVia,
            )
        }

        // 5. 汇总真正已过期或无主的孤立 qing CA 证书（绝不误伤本机或已保存桌面端的有效证书）
        val staleCerts = ArrayList<Map<String, Any>>()
        val seenStale = HashSet<String>()
        for (mc in modInfo.certs) {
            if (mc["stale"] == true) {
                val fn = (mc["fileName"] as? String).orEmpty()
                if (fn.isNotEmpty() && seenStale.add("mod:$fn")) {
                    staleCerts.add(mc + mapOf("location" to "module"))
                }
            }
        }
        if (hasRoot) {
            val sysStale = scanStaleSystemQingCerts(sha256Compact, knownOwners)
            for (sc in sysStale) {
                val fn = (sc["fileName"] as? String).orEmpty()
                if (fn.isNotEmpty() && seenStale.add("sys:$fn")) {
                    staleCerts.add(sc)
                }
            }
        }

        // 若模块在磁盘为 active 且存在在用有效证书（本机 / 已配对桌面端 / 其他非过期非孤立证）未挂载生效，才标注为 inactive_mount；
        // 模块内旧证/过期证或已被系统信任库 SHA-256 实测命中的证书不误触发降级。
        val verifiedSysShas = HashSet<String>()
        if (systemInstalled && sha256Compact.isNotEmpty()) {
            verifiedSysShas.add(sha256Compact)
        }
        for (dc in desktopCerts) {
            if (dc["systemInstalled"] == true) {
                val ds = (dc["caSha256"] as? String).orEmpty().uppercase(Locale.US)
                if (ds.isNotEmpty()) verifiedSysShas.add(ds)
            }
        }
        val anyDesktopInModMissing = desktopCerts.any {
            it["inModule"] == true && it["systemInstalled"] != true
        }
        val unverifiedInactiveInMod = modInfo.ctlChecked && modInfo.certs.any { mc ->
            if (mc["expired"] == true || mc["stale"] == true) return@any false
            val fn = (mc["fileName"] as? String).orEmpty()
            val sha = (mc["sha256"] as? String).orEmpty().uppercase(Locale.US)
            if (sha.isNotEmpty() && verifiedSysShas.contains(sha)) return@any false
            fn.isNotEmpty() && modInfo.inactiveNames.contains(fn)
        }
        val effectiveModState = if (modInfo.installed && modInfo.state == "active" &&
            ((modInfo.currentCAInModule && !systemInstalled) ||
                anyDesktopInModMissing ||
                unverifiedInactiveInMod)
        ) {
            "inactive_mount"
        } else {
            modInfo.state
        }

        // 本机独立 CA 绝对可用判据：证书未过期且系统信任库 SHA-256 实测命中（模块仅写入目录未挂载不算生效）；
        // 只要模块处于 active 且包含本机 CA 且本机 CA 已在系统信任库命中，即归因于 module（不受模块内其他旧证状态牵连）。
        val curExpired = caExpired || (curCert != null && Date().after(curCert.notAfter))
        val effectiveInstalled = !curExpired && systemInstalled
        val effectiveVia = when {
            effectiveInstalled && modInfo.installed && modInfo.state == "active" && modInfo.currentCAInModule -> "module"
            effectiveInstalled && directSystemCerts.containsKey(sha256Compact) -> "system_direct"
            effectiveInstalled -> "system_other"
            !curExpired && userInstalled -> "user"
            else -> "none"
        }

        return mapOf(
            "caExists" to caFile.exists(),
            "caPath" to caPath,
            "caHashFile" to effectiveHashFile,
            "sha256" to sha256,
            "caSource" to caSource,
            "caDesktopName" to caDesktopName,
            "caNotAfter" to caNotAfter,
            "caExpired" to curExpired,
            "userInstalled" to userInstalled,
            "systemInstalled" to systemInstalled,
            "effectiveInstalled" to effectiveInstalled,
            "effectiveVia" to effectiveVia,
            "hasRoot" to hasRoot,
            "rootFramework" to rootFramework,
            "supportsModule" to supportsModule,
            "moduleInstalled" to modInfo.installed,
            "moduleState" to effectiveModState,
            "moduleVersion" to modInfo.version,
            "moduleVersionCode" to modInfo.versionCode,
            "moduleTargetVersion" to MODULE_TARGET_VERSION,
            "moduleNeedsUpgrade" to (modInfo.installed && (modInfo.versionCode < MODULE_HOTPATCH_MIN_VERSION_CODE || modInfo.capVersion < MODULE_TARGET_CAP_VERSION || modInfo.hasLegacyLock)),
            "currentCAInModule" to modInfo.currentCAInModule,
            "moduleCerts" to modInfo.certs,
            "desktopCerts" to desktopCerts,
            "staleCerts" to staleCerts,
            "sdkInt" to Build.VERSION.SDK_INT,
            "release" to (Build.VERSION.RELEASE ?: ""),
        )
    }

    private data class ModuleInspectResult(
        val installed: Boolean = false,
        val state: String = "not_installed",
        val version: String = "",
        val versionCode: Int = 0,
        val currentCAInModule: Boolean = false,
        val certs: List<Map<String, Any>> = emptyList(),
        val ctlChecked: Boolean = false,
        val inactiveCount: Int = 0,
        val inactiveNames: Set<String> = emptySet(),
        val kernelBootId: String = "",
        val capVersion: Int = 0,
        val hasLegacyLock: Boolean = false,
        val modulesDirAvailable: Boolean = false,
    )

    /**
     * 严格按 SHA-256 指纹核验系统证书目录中是否已真实安装了指定 CA：
     * - 先查当前进程 AndroidCAStore 的 system: 信任库（零 Root 开销）；
     * - 再遍历 /system 与 /apex 目录下同主题哈希的全部槽位（<hash8>.*），兼容 Android 14+ .0 占位 / .1 真证错位；
     * - Android 14+ 有 Root 时同步校验全局 pid=1 命名空间下的 /apex/<hash8>.*。
     */
    private fun checkSystemCertInstalled(
        hashFileName: String,
        expectedSha256Compact: String,
        hasRoot: Boolean,
        androidSystemShas: Set<String> = emptySet(),
    ): Boolean {
        if (expectedSha256Compact.isBlank()) return false

        if (androidSystemShas.contains(expectedSha256Compact)) {
            return true
        }

        val hash8 = hashFileName.trim().substringBefore(".").lowercase(Locale.US)
        if (!HASH8_REGEX.matches(hash8)) return false

        fun dirHasMatchingSlot(dirPath: String): Boolean {
            val dir = File(dirPath)
            val files = dir.listFiles { _, name ->
                name.startsWith("$hash8.", ignoreCase = true) && CERT_FILE_REGEX.matches(name)
            }
            if (files != null && files.isNotEmpty()) {
                for (f in files) {
                    if (f.isFile && fileMatchesSha256(f, expectedSha256Compact)) {
                        return true
                    }
                }
                return false
            }
            // 部分精简沙箱目录不支持 listFiles，回退探测常见前 4 个槽位。
            for (slot in 0..3) {
                val cand = File(dirPath, "$hash8.$slot")
                if (cand.isFile && fileMatchesSha256(cand, expectedSha256Compact)) {
                    return true
                }
            }
            return false
        }

        // 1. 本地命名空间 /system 与 /apex 全槽位核验
        if (dirHasMatchingSlot("/system/etc/security/cacerts")) return true
        if (dirHasMatchingSlot("/apex/com.android.conscrypt/cacerts")) return true

        // 2. 有 Root 时跨命名空间核验全局 pid=1 及 zygote/zygote64（兼容 Android 14+ APEX 与 Android 8-13 /system tmpfs 挂载），
        // 避免仅 pid=1 挂载成功而 zygote 未同步时误报，也避免热更新后本进程尚未重启仍读旧命名空间而漏报。
        if (hasRoot) {
            val rootTarget = if (Build.VERSION.SDK_INT >= 34) {
                "/apex/com.android.conscrypt/cacerts"
            } else {
                "/system/etc/security/cacerts"
            }
            val script = """
                TARGET="$rootTarget"
                NS_BIN=""
                if [ -x /system/bin/nsenter ]; then
                  NS_BIN="/system/bin/nsenter"
                else
                  for bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
                    if [ -x "${'$'}bb" ] && "${'$'}bb" nsenter --help >/dev/null 2>&1; then
                      NS_BIN="${'$'}bb nsenter"
                      break
                    fi
                  done
                fi
                check_pid() {
                  local p="${'$'}1"
                  [ -e "/proc/${'$'}p/ns/mnt" ] || return 0
                  echo "___PID_CHECK___:${'$'}p"
                  local found=0
                  for f in "/proc/${'$'}p/root${'$'}TARGET/$hash8".*; do
                    [ -f "${'$'}f" ] || continue
                    found=1
                    echo "___SLOT_BEGIN___:${'$'}p"
                    cat "${'$'}f" 2>/dev/null || true
                    echo ""
                    echo "___SLOT_END___"
                  done
                  if [ "${'$'}found" = "0" ] && [ -n "${'$'}NS_BIN" ]; then
                    ${'$'}NS_BIN -t "${'$'}p" -m -- /system/bin/sh -c '
                      for f in "${'$'}1/${'$'}2".*; do
                        [ -f "${'$'}f" ] || continue
                        echo "___SLOT_BEGIN___:${'$'}3"
                        cat "${'$'}f" 2>/dev/null || true
                        echo ""
                        echo "___SLOT_END___"
                      done
                    ' _ "${'$'}TARGET" "$hash8" "${'$'}p" 2>/dev/null || true
                  fi
                }
                check_pid 1
                for zp in $(pidof zygote64 zygote 2>/dev/null); do
                  check_pid "${'$'}zp"
                done
            """.trimIndent()
            val (rc, out) = runRootCommand(script)
            if (rc == 0 && out.isNotBlank()) {
                val checkedPids = LinkedHashSet<String>()
                val matchedPids = HashSet<String>()
                val buf = StringBuilder()
                var curPid = ""
                var inBlock = false
                for (rawLine in out.lines()) {
                    val line = rawLine.trimEnd('\r')
                    if (line.startsWith("___PID_CHECK___:")) {
                        checkedPids.add(line.removePrefix("___PID_CHECK___:").trim())
                        continue
                    }
                    if (line.startsWith("___SLOT_BEGIN___:")) {
                        curPid = line.removePrefix("___SLOT_BEGIN___:").trim()
                        checkedPids.add(curPid)
                        buf.clear()
                        inBlock = true
                        continue
                    }
                    if (line == "___SLOT_END___") {
                        if (inBlock && curPid.isNotEmpty() && buf.isNotEmpty()) {
                            val cert = parsePemCert(buf.toString().toByteArray())
                            if (cert != null && certSha256(cert).replace(":", "").equals(expectedSha256Compact, ignoreCase = true)) {
                                matchedPids.add(curPid)
                            }
                        }
                        buf.clear()
                        curPid = ""
                        inBlock = false
                        continue
                    }
                    if (inBlock) buf.append(line).append('\n')
                }
                if (checkedPids.isNotEmpty() && matchedPids.contains("1") && matchedPids.containsAll(checkedPids)) {
                    return true
                }
            }
        }
        return false
    }

    private fun fileMatchesSha256(file: File, expectedSha256Compact: String): Boolean {
        return try {
            val cert = parsePemCert(file.readBytes()) ?: return false
            certSha256(cert).replace(":", "").equals(expectedSha256Compact, ignoreCase = true)
        } catch (_: Exception) {
            false
        }
    }

    /**
     * 将细分 Root 管理器标识归并到 CLI 族（ksu / apatch / magisk / root），
     * 供刷入命令顺序与权限能力判断复用，同时保留细分标识用于前端展示与诊断日志。
     */
    internal fun rootFrameworkFamily(framework: String): String {
        return when (framework.trim().lowercase(Locale.US)) {
            "finasu", "sukisu", "ksun", "ksu" -> "ksu"
            "folkpatch", "apatch" -> "apatch"
            "magisk" -> "magisk"
            else -> "root"
        }
    }

    private fun detectRootFramework(): String {
        val out = runRootCommand(
            """
            SU_V=$(su -v 2>/dev/null || true)
            detect_ksu_fork() {
              # FinaSU reports *:KernelSU in su -v; check FinaSU markers before falling back to generic ksu
              if [ -d /data/adb/ksu/plugin_state/finasu ] || [ -d /data/adb/ksu/plugin_locks/finasu ] || [ -f /data/adb/ksu/mount_mode ] || [ -f /data/adb/ksu/mount_runtime ]; then
                echo "finasu"; return 0
              fi
              KSUD_V=""
              if [ -x /data/adb/ksu/bin/ksud ]; then KSUD_V=$(/data/adb/ksu/bin/ksud --version 2>/dev/null || true)
              elif [ -x /data/adb/ksud ]; then KSUD_V=$(/data/adb/ksud --version 2>/dev/null || true)
              elif command -v ksud >/dev/null 2>&1; then KSUD_V=$(ksud --version 2>/dev/null || true)
              fi
              case "${'$'}KSUD_V" in
                *[Ff]ina[Ss][Uu]*) echo "finasu"; return 0 ;;
                *[Ss]uki[Ss][Uu]*) echo "sukisu"; return 0 ;;
                *KSUN*|*[Kk]ernel[Ss][Uu]-[Nn]ext*|*[Kk][Ss][Uu][Nn]ext*) echo "ksun"; return 0 ;;
              esac
              echo "ksu"
            }
            detect_apatch_fork() {
              APD_V=""
              if [ -x /data/adb/ap/bin/apd ]; then APD_V=$(/data/adb/ap/bin/apd --version 2>/dev/null || true)
              elif [ -x /data/adb/apd ]; then APD_V=$(/data/adb/apd --version 2>/dev/null || true)
              elif command -v apd >/dev/null 2>&1; then APD_V=$(apd --version 2>/dev/null || true)
              fi
              case "${'$'}APD_V" in
                *[Ff]olk[Pp]atch*) echo "folkpatch"; return 0 ;;
              esac
              echo "apatch"
            }
            case "${'$'}SU_V" in
              *[Ff]ina[Ss][Uu]*) echo "finasu"; exit 0 ;;
              *[Ss]uki[Ss][Uu]*) echo "sukisu"; exit 0 ;;
              *KSUN*|*[Kk]ernel[Ss][Uu]-[Nn]ext*|*[Kk][Ss][Uu][Nn]ext*) echo "ksun"; exit 0 ;;
              *[Kk]ernel[Ss][Uu]*|*KSU*|*MKSU*|*RKSU*) detect_ksu_fork; exit 0 ;;
              *[Ff]olk[Pp]atch*) echo "folkpatch"; exit 0 ;;
              *[Aa][Pp]atch*|*[Kk]ernel[Pp]atch*) detect_apatch_fork; exit 0 ;;
              *[Mm]agisk*|*[Kk]itsune*|*[Dd]elta*|*[Aa]lpha*) echo "magisk"; exit 0 ;;
            esac
            if command -v ksud >/dev/null 2>&1 || [ -x /data/adb/ksud ] || [ -x /data/adb/ksu/bin/ksud ] || [ -d /data/adb/ksu ]; then detect_ksu_fork
            elif command -v apd >/dev/null 2>&1 || [ -x /data/adb/apd ] || [ -x /data/adb/ap/bin/apd ] || [ -d /data/adb/ap ]; then detect_apatch_fork
            elif command -v magisk >/dev/null 2>&1 || [ -x /sbin/magisk ] || [ -x /debug_ramdisk/magisk ] || [ -x /system/bin/magisk ] || [ -x /data/adb/magisk/magisk ] || [ -d /data/adb/magisk ]; then echo "magisk"
            else echo "root"; fi
            """.trimIndent()
        ).second.trim()
        return out.ifEmpty { "root" }
    }

    private fun inspectCertModule(
        currentSha256Compact: String,
        knownOwners: Map<String, String>,
    ): ModuleInspectResult {
        val script = """
            MOD="$MODULE_DIR"
            MOD_UPD="$MODULE_UPDATE_DIR"
            STORE="$MODULE_STORE_DIR"
            LEGACY="$MODULE_LEGACY_CERTS_DIR"
            MOD_BUILTIN="$MODULE_BUILTIN_CERTS_DIR"
            UPD_BUILTIN="$MODULE_UPDATE_BUILTIN_DIR"
            NS_BIN=""
            if [ -x /system/bin/nsenter ]; then
              NS_BIN="/system/bin/nsenter"
            else
              for bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
                if [ -x "${'$'}bb" ] && "${'$'}bb" nsenter --help >/dev/null 2>&1; then
                  NS_BIN="${'$'}bb nsenter"
                  break
                fi
              done
            fi
            echo "KERNEL_BOOT_ID=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)"
            [ -d /data/adb/modules ] && echo "MODULES_DIR_AVAILABLE=1"
            ACTIVE_MOD=""
            if [ -d "${'$'}MOD" ]; then
              echo "MOD_PRESENT=1"
              ACTIVE_MOD="${'$'}MOD"
              if [ -f "${'$'}MOD/remove" ]; then echo "MOD_STATE=pending_remove"
              elif [ -f "${'$'}MOD/disable" ]; then echo "MOD_STATE=disabled"
              elif [ -f "${'$'}MOD/update" ] || [ -d "${'$'}MOD_UPD" ]; then
                echo "MOD_STATE=pending_reboot"
                [ -d "${'$'}MOD_UPD" ] && ACTIVE_MOD="${'$'}MOD_UPD"
              else
                echo "MOD_STATE=active"
                if [ -x "$MODULE_CTL" ]; then
                  if [ -n "${'$'}NS_BIN" ]; then
                    ${'$'}NS_BIN -t 1 -m -- /system/bin/sh "$MODULE_CTL" status 2>/dev/null | while IFS= read -r l; do
                      echo "CTL_${'$'}l"
                    done
                  else
                    sh "$MODULE_CTL" status 2>/dev/null | while IFS= read -r l; do
                      echo "CTL_${'$'}l"
                    done
                  fi
                fi
              fi
            elif [ -d "${'$'}MOD_UPD" ]; then
              echo "MOD_PRESENT=1"
              echo "MOD_STATE=pending_reboot"
              ACTIVE_MOD="${'$'}MOD_UPD"
            else
              echo "MOD_PRESENT=0"
              echo "MOD_STATE=not_installed"
            fi
            if [ -n "${'$'}ACTIVE_MOD" ]; then
              if [ -f "${'$'}ACTIVE_MOD/module.prop" ]; then
                grep -E '^(version|versionCode)=' "${'$'}ACTIVE_MOD/module.prop" 2>/dev/null || true
              fi
              if [ -f "${'$'}ACTIVE_MOD/bin/lib.sh" ]; then
                CAP=$(grep -m1 '^QING_MOD_CAP_VERSION=' "${'$'}ACTIVE_MOD/bin/lib.sh" 2>/dev/null | cut -d= -f2 | tr -dc '0-9')
                [ -n "${'$'}CAP" ] && echo "MOD_CAP_VER=${'$'}CAP"
                sed 's/#.*//' "${'$'}ACTIVE_MOD/bin/lib.sh" 2>/dev/null | grep -qE 'exec 9>|flock -n' && echo "MOD_LEGACY_LOCK=1"
              fi
            fi
            SCAN_DIR=""
            for cand_dir in "${'$'}STORE" "${'$'}LEGACY" "${'$'}UPD_BUILTIN" "${'$'}MOD_BUILTIN"; do
              [ -d "${'$'}cand_dir" ] || continue
              for f in "${'$'}cand_dir"/*; do
                if [ -f "${'$'}f" ]; then
                  SCAN_DIR="${'$'}cand_dir"
                  break
                fi
              done
              [ -n "${'$'}SCAN_DIR" ] && break
            done
            if [ -n "${'$'}SCAN_DIR" ]; then
              for f in "${'$'}SCAN_DIR"/*; do
                [ -f "${'$'}f" ] || continue
                bn=${'$'}(basename "${'$'}f")
                echo "___CERT_BEGIN___:${'$'}bn"
                cat "${'$'}f" 2>/dev/null || true
                echo ""
                echo "___CERT_END___"
              done
            fi
        """.trimIndent()

        val (code, out) = runRootCommand(script)
        if (code != 0 && out.isBlank()) return ModuleInspectResult()

        var installed = false
        var state = "not_installed"
        var ver = ""
        var verCode = 0
        var kernelBootId = ""
        var capVersion = 0
        var hasLegacyLock = false
        var modulesDirAvailable = false
        var ctlChecked = false
        var inactiveCount = 0
        val inactiveNames = HashSet<String>()
        var curName = ""
        val pemBuf = StringBuilder()
        var currentInMod = false
        val certs = ArrayList<Map<String, Any>>()

        for (rawLine in out.lines()) {
            val line = rawLine.trimEnd('\r')
            if (line.startsWith("___CERT_BEGIN___:")) {
                curName = line.removePrefix("___CERT_BEGIN___:").trim()
                pemBuf.clear()
                continue
            }
            if (line == "___CERT_END___") {
                if (curName.isNotEmpty()) {
                    val item = parseCertMeta(curName, pemBuf.toString().toByteArray(), currentSha256Compact, knownOwners)
                    if (item != null) {
                        if (item["isCurrentCA"] == true && item["expired"] != true) currentInMod = true
                        certs.add(item)
                    }
                }
                curName = ""
                pemBuf.clear()
                continue
            }
            if (curName.isNotEmpty()) {
                pemBuf.append(line).append('\n')
                continue
            }
            val t = line.trim()
            when {
                t.startsWith("KERNEL_BOOT_ID=") -> kernelBootId = t.removePrefix("KERNEL_BOOT_ID=").trim()
                t == "MOD_PRESENT=1" -> installed = true
                t.startsWith("MOD_STATE=") -> state = t.removePrefix("MOD_STATE=")
                t.startsWith("version=") -> ver = t.removePrefix("version=")
                t.startsWith("versionCode=") -> verCode = t.removePrefix("versionCode=").toIntOrNull() ?: 0
                t.startsWith("MOD_CAP_VER=") -> capVersion = t.removePrefix("MOD_CAP_VER=").toIntOrNull() ?: 0
                t == "MOD_LEGACY_LOCK=1" -> hasLegacyLock = true
                t == "MODULES_DIR_AVAILABLE=1" -> modulesDirAvailable = true
                t.startsWith("CTL_inactive=") -> {
                    ctlChecked = true
                    inactiveCount = t.removePrefix("CTL_inactive=").trim().toIntOrNull() ?: 0
                }
                t.startsWith("CTL_inactive_names=") -> {
                    ctlChecked = true
                    val rawNames = t.removePrefix("CTL_inactive_names=").trim()
                    if (rawNames.isNotEmpty()) {
                        rawNames.split(Regex("\\s+")).filter { it.isNotEmpty() }.forEach { inactiveNames.add(it) }
                    }
                }
            }
        }
        certs.sortWith(
            compareByDescending<Map<String, Any>> { it["isCurrentCA"] == true }
                .thenByDescending { it["isKnownDesktopCA"] == true }
                .thenByDescending { it["stale"] == true }
                .thenBy { (it["fileName"] as? String).orEmpty() }
        )
        return ModuleInspectResult(
            installed = installed,
            state = state,
            version = ver,
            versionCode = verCode,
            currentCAInModule = currentInMod,
            certs = certs,
            ctlChecked = ctlChecked,
            inactiveCount = inactiveCount,
            inactiveNames = inactiveNames,
            kernelBootId = kernelBootId,
            capVersion = capVersion,
            hasLegacyLock = hasLegacyLock,
            modulesDirAvailable = modulesDirAvailable,
        )
    }

    /**
     * 扫描系统证书目录中已过期或无主的旧版 qing Root CA（跳过本机和已保存桌面端的有效证书）。
     */
    private fun scanStaleSystemQingCerts(
        currentSha256Compact: String,
        knownOwners: Map<String, String>,
    ): List<Map<String, Any>> {
        val dir = if (Build.VERSION.SDK_INT >= 34) "/apex/com.android.conscrypt/cacerts" else "/system/etc/security/cacerts"
        val script = """
            D="$dir"
            PH="$MODULE_PLACEHOLDER"
            if [ -d "${'$'}D" ]; then
              for f in "${'$'}D"/*.[0-9] "${'$'}D"/*.[0-9][0-9]; do
                [ -f "${'$'}f" ] || continue
                if [ -f "${'$'}PH" ] && cmp -s "${'$'}f" "${'$'}PH" 2>/dev/null; then
                  continue
                fi
                if grep -qiE 'qing|Qing' "${'$'}f" 2>/dev/null; then
                  bn=${'$'}(basename "${'$'}f")
                  echo "___CERT_BEGIN___:${'$'}bn"
                  cat "${'$'}f" 2>/dev/null || true
                  echo ""
                  echo "___CERT_END___"
                fi
              done
            fi
        """.trimIndent()
        val (_, out) = runRootCommand(script)
        if (out.isBlank()) return emptyList()

        val result = ArrayList<Map<String, Any>>()
        var curName = ""
        val pemBuf = StringBuilder()
        for (rawLine in out.lines()) {
            val line = rawLine.trimEnd('\r')
            if (line.startsWith("___CERT_BEGIN___:")) {
                curName = line.removePrefix("___CERT_BEGIN___:").trim()
                pemBuf.clear()
                continue
            }
            if (line == "___CERT_END___") {
                if (curName.isNotEmpty()) {
                    val item = parseCertMeta(curName, pemBuf.toString().toByteArray(), currentSha256Compact, knownOwners)
                    if (item != null && item["stale"] == true) {
                        result.add(item + mapOf("location" to "system"))
                    }
                }
                curName = ""
                pemBuf.clear()
                continue
            }
            if (curName.isNotEmpty()) {
                pemBuf.append(line).append('\n')
            }
        }
        return result
    }

    private fun parseCertMeta(
        fileName: String,
        pemBytes: ByteArray,
        currentSha256Compact: String,
        knownOwners: Map<String, String>,
    ): Map<String, Any>? {
        val cert = parsePemCert(pemBytes) ?: return null
        val sha = certSha256(cert).replace(":", "").uppercase(Locale.US)
        val cn = extractCN(cert.subjectX500Principal.name)
        val fmt = SimpleDateFormat("yyyy-MM-dd", Locale.US)
        val notAfter = fmt.format(cert.notAfter)
        val expired = Date().after(cert.notAfter)
        val actualHash8 = computeAndroidCertHash(cert).substringBefore(".").lowercase(Locale.US)
        val fileHash8 = fileName.trim().substringBefore(".").lowercase(Locale.US)
        val hashMismatch = HASH8_REGEX.matches(fileHash8) && fileHash8 != actualHash8
        val isCurrent = !hashMismatch && currentSha256Compact.isNotEmpty() && sha.equals(currentSha256Compact, ignoreCase = true)
        val ownerLabel = knownOwners[sha].orEmpty()
        val isKnownDesktop = !hashMismatch && !isCurrent && ownerLabel.isNotEmpty()
        val isQing = cn.contains("qing", ignoreCase = true) || cert.subjectX500Principal.name.contains("O=qing", ignoreCase = true)
        val stale = expired || (isQing && (hashMismatch || (!isCurrent && !isKnownDesktop)))
        return mapOf(
            "fileName" to fileName,
            "subjectCN" to cn.ifEmpty { "Unknown certificate" },
            "ownerLabel" to ownerLabel,
            "notAfter" to notAfter,
            "sha256" to sha,
            "isCurrentCA" to isCurrent,
            "isKnownDesktopCA" to isKnownDesktop,
            "isQingCA" to isQing,
            "expired" to expired,
            "hashMismatch" to hashMismatch,
            "stale" to stale,
        )
    }

    private fun extractCN(dn: String): String {
        val m = Regex("(?:^|,\\s*)CN=([^,]+)").find(dn)
        return m?.groupValues?.getOrNull(1)?.trim() ?: dn.take(48)
    }

    /**
     * 与桌面端一致的证书模块操作：
     * - action="install": 打包内置 qing-cert-magisk-v1.0.0.zip 并刷入；
     * - action="add": 调用 ctl.sh put 免重启热追加证书（与模块中其他证书共存，不覆盖）；
     * - action="overwrite": 清理旧失效证书并覆盖为当前 CA（若模块需升级则同步升级模块包）；
     * - action="delete_certs": 删除指定证书文件名（支持模块 + 系统目录）。
     */
    fun performModuleAction(
        ctx: Context,
        pemBytes: ByteArray,
        hashFileName: String,
        action: String,
        deleteNames: List<String> = emptyList(),
        forceReinstall: Boolean = false,
        knownOwners: Map<String, String> = emptyMap(),
        onProgress: ((stage: String, progress: Double, detail: String) -> Unit)? = null,
    ): Map<String, Any> {
        val act = action.lowercase(Locale.US).ifEmpty { "install" }
        // 按需导出模块包不需要 Root 权限，直接把上次失败缓存或即时打包的模块 ZIP 保存到 Download/
        if (act == "export_zip") {
            return exportModuleZipToDownloads(ctx, pemBytes, hashFileName)
        }
        onProgress?.invoke("check_root", 0.08, "")
        val rootCheck = checkRootDetailed()
        if (!rootCheck.ok) {
            onProgress?.invoke("failed", 0.08, rootCheck.detail)
            return mapOf(
                "ok" to false,
                "errorCode" to rootCheck.errorCode,
                "errorDetail" to rootCheck.detail,
                "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_no_root),
            )
        }
        val cleanNames = deleteNames.filter { CERT_FILE_REGEX.matches(it) }

        if (act == "delete_certs") {
            return deleteStaleCerts(ctx, cleanNames)
        }

        if (act == "reapply") {
            onProgress?.invoke("inspect_module", 0.22, "")
            val modInfoReapply = inspectCertModule("", knownOwners)
            if (!modInfoReapply.installed) {
                onProgress?.invoke("failed", 0.22, "")
                return mapOf(
                    "ok" to false,
                    "errorCode" to "module_not_installed",
                    "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_module_not_installed),
                )
            }
            if (modInfoReapply.state == "pending_reboot") {
                onProgress?.invoke("failed", 0.28, "pending_reboot")
                return mapOf(
                    "ok" to false,
                    "errorCode" to "module_pending_reboot",
                    "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_module_write, "pending_reboot"),
                )
            }
            onProgress?.invoke("patch_scripts", 0.45, "")
            ensureModuleScriptsCompatible(ctx, modInfoReapply.versionCode)
            onProgress?.invoke("hot_mount", 0.65, MODULE_TARGET_VERSION)
            val applyCmd = """
                if [ -x "$MODULE_CTL" ]; then
                  sh "$MODULE_CTL" apply
                else
                  echo "ctl.sh not found" >&2
                  exit 127
                fi
            """.trimIndent()
            var applyStep = 0
            val (applyRc, applyOut) = runRootCommandStreaming(applyCmd) { line ->
                applyStep++
                val pct = (0.68 + (applyStep * 0.04)).coerceAtMost(0.94)
                onProgress?.invoke("hot_mount", pct, line)
            }
            val applyOk = applyRc == 0
            onProgress?.invoke(if (applyOk) "done" else "failed", if (applyOk) 1.0 else 0.94, "")
            return if (applyOk) {
                mapOf(
                    "ok" to true,
                    "needsReboot" to false,
                    "message" to QingLocaleHelper.getString(ctx, R.string.cert_msg_module_reapplied),
                )
            } else {
                val trimmed = applyOut.trim()
                mapOf(
                    "ok" to false,
                    "errorCode" to classifyHotUpdateError(applyRc, trimmed),
                    "exitCode" to applyRc,
                    "errorDetail" to trimmed,
                    "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_module_write, trimmed),
                )
            }
        }

        val curCert = parsePemCert(pemBytes)
        // 始终以证书本体派生 subject_hash_old，防止上游旧缓存哈希写错模块证书名
        val finalHashFile = if (curCert != null) {
            computeAndroidCertHash(curCert)
        } else {
            hashFileName.trim()
        }
        if (finalHashFile.isBlank() || !CERT_FILE_REGEX.matches(finalHashFile) || pemBytes.isEmpty()) {
            val detail = "hash=$finalHashFile, bytes=${pemBytes.size}"
            onProgress?.invoke("failed", 0.12, detail)
            return mapOf(
                "ok" to false,
                "errorCode" to "module_invalid_ca",
                "errorDetail" to detail,
                "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_invalid_ca),
            )
        }
        val hash8 = finalHashFile.substringBefore(".")
        onProgress?.invoke("inspect_module", 0.22, "")
        val framework = detectRootFramework()
        val curSha = if (curCert != null) certSha256(curCert).replace(":", "").uppercase(Locale.US) else ""
        val modInfo = inspectCertModule(curSha, knownOwners)

        fun writeCertToModuleStoreOnly(): Triple<Int, Boolean, String> {
            val tmp = File(ctx.cacheDir, "qing-mod-store-$hash8.pem")
            try {
                tmp.writeBytes(pemBytes)
                tmp.setReadable(true, false)
                val cmd = """
                    mkdir -p "$MODULE_STORE_DIR" && chmod 755 "$MODULE_STORE_DIR" || exit 6
                    NAME=""
                    for existing in "$MODULE_STORE_DIR/$hash8".*; do
                      if [ -f "${'$'}existing" ] && cmp -s "${tmp.absolutePath}" "${'$'}existing" 2>/dev/null; then
                        NAME="${'$'}{existing##*/}"
                        break
                      fi
                    done
                    if [ -z "${'$'}NAME" ]; then
                      SLOT=0
                      while [ "${'$'}SLOT" -lt 100 ]; do
                        CAND="$hash8.${'$'}SLOT"
                        if [ ! -e "$MODULE_STORE_DIR/${'$'}CAND" ]; then
                          NAME="${'$'}CAND"
                          break
                        fi
                        SLOT=$((SLOT + 1))
                      done
                      [ -n "${'$'}NAME" ] || exit 7
                      cp -f "${tmp.absolutePath}" "$MODULE_STORE_DIR/${'$'}NAME" && chmod 644 "$MODULE_STORE_DIR/${'$'}NAME" || exit 6
                    fi
                    echo "name=${'$'}NAME"
                """.trimIndent()
                val (rc, out) = runRootCommand(cmd)
                return Triple(rc, rc == 0, out.trim())
            } finally {
                try {
                    tmp.delete()
                } catch (_: Exception) {
                }
            }
        }

        fun putTargetCA(): Triple<Int, Boolean, String> {
            onProgress?.invoke("patch_scripts", 0.48, "")
            ensureModuleScriptsCompatible(ctx, modInfo.versionCode)
            onProgress?.invoke("hot_mount", 0.68, finalHashFile)
            val tmp = File(ctx.cacheDir, "qing-mod-ca-$hash8.pem")
            try {
                tmp.writeBytes(pemBytes)
                tmp.setReadable(true, false)
                val cmd = """
                    STAGE="/data/local/tmp/.qing-put-${'$'}${'$'}.pem"
                    trap 'rm -f "${'$'}STAGE"' EXIT
                    cp -f "${tmp.absolutePath}" "${'$'}STAGE" && chmod 644 "${'$'}STAGE"
                    if [ -x "$MODULE_CTL" ]; then
                      sh "$MODULE_CTL" put "$hash8" "${'$'}STAGE"
                    else
                      mkdir -p "$MODULE_STORE_DIR" && cp -f "${'$'}STAGE" "$MODULE_STORE_DIR/$finalHashFile" && chmod 644 "$MODULE_STORE_DIR/$finalHashFile"
                    fi
                """.trimIndent()
                var step = 0
                val (rc, out) = runRootCommandStreaming(cmd) { line ->
                    step++
                    val pct = (0.70 + (step * 0.04)).coerceAtMost(0.94)
                    onProgress?.invoke("hot_mount", pct, line)
                }
                if (rc == 0 && curSha.isNotEmpty()) {
                    QingPrefs.removeDirectSystemCertRecord(ctx, curSha, modInfo.kernelBootId)
                }
                return Triple(rc, rc == 0, out.trim())
            } finally {
                try {
                    tmp.delete()
                } catch (_: Exception) {
                }
            }
        }

        when (act) {
            "install" -> {
                onProgress?.invoke("pack_module", 0.44, MODULE_TARGET_VERSION)
                val zipBytes = buildCertModuleZip(ctx, pemBytes, finalHashFile)
                    ?: run {
                        onProgress?.invoke("failed", 0.44, MODULE_ASSET_NAME)
                        return mapOf(
                            "ok" to false,
                            "errorCode" to "module_pack_failed",
                            "errorDetail" to "asset=$MODULE_ASSET_NAME, file=$finalHashFile",
                            "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_pack_module),
                        )
                    }
                return flashModuleZip(ctx, zipBytes, framework, finalHashFile, onProgress)
            }
            "add" -> {
                if (!modInfo.installed) {
                    onProgress?.invoke("pack_module", 0.44, MODULE_TARGET_VERSION)
                    val zipBytes = buildCertModuleZip(ctx, pemBytes, finalHashFile)
                        ?: run {
                            onProgress?.invoke("failed", 0.44, MODULE_ASSET_NAME)
                            return mapOf(
                                "ok" to false,
                                "errorCode" to "module_pack_failed",
                                "errorDetail" to "asset=$MODULE_ASSET_NAME, file=$finalHashFile",
                                "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_pack_module),
                            )
                        }
                    return flashModuleZip(ctx, zipBytes, framework, finalHashFile, onProgress)
                }
                if (cleanNames.isNotEmpty()) {
                    onProgress?.invoke("clean_stale", 0.36, "${cleanNames.size}")
                    deleteStaleCerts(ctx, cleanNames)
                }
                // 若模块处于待重启（仅在 modules_update）或 ctl.sh 尚未就位，则先持久化写入模块证书仓库，
                // 再同步执行本次开机临时直装，让证书立刻可用并在重启后自动转永久。
                val ctlReady = modInfo.state == "active" &&
                    runRootCommand("[ -x \"$MODULE_CTL\" ]").first == 0
                if (modInfo.state == "pending_reboot" || !ctlReady) {
                    onProgress?.invoke("hot_mount", 0.45, finalHashFile)
                    val (wRc, wOk, wOut) = writeCertToModuleStoreOnly()
                    if (!wOk) {
                        onProgress?.invoke("failed", 0.55, wOut)
                        return mapOf(
                            "ok" to false,
                            "errorCode" to classifyHotUpdateError(wRc, wOut),
                            "exitCode" to wRc,
                            "errorDetail" to wOut,
                            "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_module_write, wOut),
                        )
                    }
                    val directRes = installSystemCertRoot(
                        ctx,
                        pemBytes,
                        finalHashFile,
                        onProgress = { stage, progress, detail ->
                            if (stage != "done" && stage != "failed" && stage != "partial") {
                                val mapped = (0.55 + progress * 0.40).coerceAtMost(0.96)
                                onProgress?.invoke(stage, mapped, detail)
                            }
                        },
                    )
                    val directOk = directRes["ok"] == true
                    onProgress?.invoke("done", 1.0, finalHashFile)
                    return if (directOk) {
                        mapOf(
                            "ok" to true,
                            "needsReboot" to true,
                            "tempDirectApplied" to true,
                            "partialAppFail" to (directRes["partialAppFail"] ?: 0),
                            "message" to QingLocaleHelper.getString(
                                ctx,
                                R.string.cert_msg_module_added_pending_reboot,
                                finalHashFile,
                            ),
                        )
                    } else {
                        mapOf(
                            "ok" to true,
                            "needsReboot" to true,
                            "tempDirectApplied" to false,
                            "message" to QingLocaleHelper.getString(
                                ctx,
                                R.string.cert_msg_module_added_need_reboot,
                                finalHashFile,
                            ),
                        )
                    }
                }
                val (rc, ok, out) = putTargetCA()
                if (!ok && rc == 8 && !out.lowercase(Locale.US).contains("error=busy")) {
                    // ctl.sh put 已将证书写入持久化仓库，但本次热挂载失败；兜底执行本次开机临时直装让抓包立即可用。
                    val directRes = installSystemCertRoot(
                        ctx,
                        pemBytes,
                        finalHashFile,
                        onProgress = { stage, progress, detail ->
                            if (stage != "done" && stage != "failed" && stage != "partial") {
                                val mapped = (0.72 + progress * 0.24).coerceAtMost(0.96)
                                onProgress?.invoke(stage, mapped, detail)
                            }
                        },
                    )
                    if (directRes["ok"] == true) {
                        onProgress?.invoke("done", 1.0, finalHashFile)
                        return mapOf(
                            "ok" to true,
                            "needsReboot" to true,
                            "tempDirectApplied" to true,
                            "partialAppFail" to (directRes["partialAppFail"] ?: 0),
                            "message" to QingLocaleHelper.getString(
                                ctx,
                                R.string.cert_msg_module_added_pending_reboot,
                                finalHashFile,
                            ),
                        )
                    }
                }
                onProgress?.invoke(if (ok) "done" else "failed", if (ok) 1.0 else 0.94, "")
                return if (ok) {
                    mapOf("ok" to true, "needsReboot" to false, "message" to QingLocaleHelper.getString(ctx, R.string.cert_msg_module_hot_added, finalHashFile))
                } else {
                    mapOf(
                        "ok" to false,
                        "errorCode" to classifyHotUpdateError(rc, out),
                        "exitCode" to rc,
                        "errorDetail" to out,
                        "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_module_write, out),
                    )
                }
            }
            "clean_stale" -> {
                if (!modInfo.installed) {
                    return mapOf(
                        "ok" to false,
                        "errorCode" to "module_not_installed",
                        "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_module_not_installed),
                    )
                }
                val staleOnly = modInfo.certs
                    .filter {
                        (it["stale"] == true || it["expired"] == true) &&
                            it["isCurrentCA"] != true &&
                            it["isKnownDesktopCA"] != true
                    }
                    .mapNotNull { it["fileName"] as? String }
                if (staleOnly.isEmpty()) {
                    return mapOf("ok" to true, "needsReboot" to false, "removed" to 0, "message" to QingLocaleHelper.getString(ctx, R.string.cert_msg_module_no_stale))
                }
                return deleteStaleCerts(ctx, staleOnly, force = true)
            }
            "overwrite" -> {
                val staleOnly = modInfo.certs
                    .filter {
                        (it["stale"] == true || it["expired"] == true) &&
                            it["isCurrentCA"] != true &&
                            it["isKnownDesktopCA"] != true
                    }
                    .mapNotNull { it["fileName"] as? String }
                // 已激活且主版本布局兼容的模块可直接热更新脚本与证书（免重启），
                // 仅未安装、强制重刷、非 active 或主版本布局落后的老模块才走完整刷包并提示重启。
                val requiresFullReflash = !modInfo.installed ||
                    forceReinstall ||
                    modInfo.state != "active" ||
                    modInfo.versionCode < MODULE_HOTPATCH_MIN_VERSION_CODE
                if (requiresFullReflash) {
                    if (staleOnly.isNotEmpty()) {
                        onProgress?.invoke("clean_stale", 0.34, "${staleOnly.size}")
                        deleteStaleCerts(ctx, staleOnly, force = true)
                    }
                    onProgress?.invoke("pack_module", 0.44, MODULE_TARGET_VERSION)
                    val zipBytes = buildCertModuleZip(ctx, pemBytes, finalHashFile)
                        ?: run {
                            onProgress?.invoke("failed", 0.44, MODULE_ASSET_NAME)
                            return mapOf(
                                "ok" to false,
                                "errorCode" to "module_pack_failed",
                                "errorDetail" to "asset=$MODULE_ASSET_NAME, file=$finalHashFile",
                                "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_pack_module),
                            )
                        }
                    return flashModuleZip(ctx, zipBytes, framework, finalHashFile, onProgress)
                }
                if (staleOnly.isNotEmpty()) {
                    onProgress?.invoke("clean_stale", 0.36, "${staleOnly.size}")
                    deleteStaleCerts(ctx, staleOnly, force = true)
                }
                val (rc, ok, out) = putTargetCA()
                onProgress?.invoke(if (ok) "done" else "failed", if (ok) 1.0 else 0.94, "")
                return if (ok) {
                    mapOf("ok" to true, "needsReboot" to false, "message" to QingLocaleHelper.getString(ctx, R.string.cert_msg_module_cleaned))
                } else {
                    mapOf(
                        "ok" to false,
                        "errorCode" to classifyHotUpdateError(rc, out),
                        "exitCode" to rc,
                        "errorDetail" to out,
                        "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_module_write, out),
                    )
                }
            }
            else -> {
                onProgress?.invoke("failed", 0.22, act)
                return mapOf(
                    "ok" to false,
                    "errorCode" to "module_bad_action",
                    "errorDetail" to act,
                    "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_unsupported_module_action, act),
                )
            }
        }
    }

    /**
     * 在线热修补已安装模块的 bin/lib.sh、bin/ctl.sh、post-fs-data.sh：
     * - 修复旧版 Android mksh 下 exec 9> + flock 报 Bad file descriptor；
     * - 同步补齐 pid=1 命名空间切换、Android 8–13 统一 tmpfs 挂载与直装会话共存能力。
     */
    private fun ensureModuleScriptsCompatible(ctx: Context, installedVersionCode: Int = 0) {
        val (checkRc, _) = runRootCommand(
            """
            [ -f "$MODULE_LIB" ] && {
              sed 's/#.*//' "$MODULE_LIB" 2>/dev/null | grep -qE 'exec 9>|flock -n' || ! grep -q '^QING_MOD_CAP_VERSION=$MODULE_TARGET_CAP_VERSION' "$MODULE_LIB"
            }
            """.trimIndent()
        )
        if (checkRc != 0) return

        val filesToExtract = mutableMapOf(
            "bin/lib.sh" to Pair("$MODULE_DIR/bin/lib.sh", "644"),
            "bin/ctl.sh" to Pair("$MODULE_DIR/bin/ctl.sh", "755"),
            "post-fs-data.sh" to Pair("$MODULE_DIR/post-fs-data.sh", "755"),
        )
        if (installedVersionCode >= MODULE_HOTPATCH_MIN_VERSION_CODE) {
            filesToExtract["module.prop"] = Pair("$MODULE_DIR/module.prop", "644")
        }

        val extracted = HashMap<String, File>()
        try {
            ctx.assets.open(MODULE_ASSET_NAME).use { assetIn ->
                ZipInputStream(assetIn).use { zin ->
                    var entry = zin.nextEntry
                    while (entry != null) {
                        if (!entry.isDirectory && filesToExtract.containsKey(entry.name)) {
                            val safe = entry.name.replace("/", "_")
                            val tmp = File(ctx.cacheDir, "qing-hotpatch-$safe")
                            tmp.writeBytes(zin.readBytes())
                            tmp.setReadable(true, false)
                            extracted[entry.name] = tmp
                        }
                        zin.closeEntry()
                        entry = zin.nextEntry
                    }
                }
            }
            if (extracted.isEmpty()) return

            val sb = StringBuilder()
            sb.append("rm -f /data/adb/cacerts-store/state/.lock 2>/dev/null || true\n")
            sb.append("rm -rf \"$MODULE_DIR/system\" 2>/dev/null || true\n")
            for ((entryName, meta) in filesToExtract) {
                val tmp = extracted[entryName] ?: continue
                val (destPath, mode) = meta
                sb.append("""cp -f "${tmp.absolutePath}" "$destPath" && chmod $mode "$destPath" && """)
            }
            sb.append("true")
            runRootCommand(sb.toString())
        } catch (_: Exception) {
        } finally {
            for (f in extracted.values) {
                try {
                    f.delete()
                } catch (_: Exception) {
                }
            }
        }
    }

    /**
     * 配对桌面端后：若证书模块已激活且具备 Root，自动免重启热追加桌面端根 CA（与本机及其他桌面端 CA 共存）。
     */
    fun autoAppendCertToActiveModule(
        ctx: Context,
        cert: FetchedCert,
        onProgress: ((stage: String, progress: Double, detail: String) -> Unit)? = null,
    ): Map<String, Any> {
        onProgress?.invoke("check_root", 0.20, "")
        if (!checkRootAvailable()) {
            return mapOf("ok" to true, "autoInstalled" to false, "needsManualInstall" to true, "reason" to "no_root")
        }
        onProgress?.invoke("inspect_module", 0.34, "")
        val modInfo = inspectCertModule(cert.sha256Compact, emptyMap())
        if (!modInfo.installed || modInfo.state != "active") {
            return mapOf("ok" to true, "autoInstalled" to false, "needsManualInstall" to true, "reason" to "module_not_active")
        }
        val alreadyIn = modInfo.certs.any {
            it["expired"] != true && (it["sha256"] as? String).equals(cert.sha256Compact, ignoreCase = true)
        }
        if (alreadyIn) {
            onProgress?.invoke("done", 1.0, cert.hashFile)
            return mapOf(
                "ok" to true,
                "autoInstalled" to true,
                "alreadyInstalled" to true,
                "message" to QingLocaleHelper.getString(ctx, R.string.cert_msg_desktop_ca_exists, cert.hashFile),
            )
        }
        val res = performModuleAction(ctx, cert.pemBytes, cert.hashFile, action = "add", onProgress = onProgress)
        return if (res["ok"] == true) {
            mapOf(
                "ok" to true,
                "autoInstalled" to true,
                "alreadyInstalled" to false,
                "message" to QingLocaleHelper.getString(ctx, R.string.cert_msg_desktop_ca_appended),
            )
        } else {
            mapOf(
                "ok" to true,
                "autoInstalled" to false,
                "needsManualInstall" to true,
                "errorCode" to ((res["errorCode"] as? String) ?: ""),
                "exitCode" to ((res["exitCode"] as? Int) ?: 0),
                "errorDetail" to ((res["errorDetail"] as? String) ?: ""),
                "error" to ((res["error"] as? String) ?: QingLocaleHelper.getString(ctx, R.string.cert_err_auto_write_module)),
            )
        }
    }

    fun deleteStaleCerts(
        ctx: Context,
        fileNames: List<String>,
        force: Boolean = false,
        currentPemBytes: ByteArray = ByteArray(0),
        knownOwners: Map<String, String> = emptyMap(),
    ): Map<String, Any> {
        if (!checkRootAvailable()) {
            return mapOf("ok" to false, "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_root_delete))
        }
        val valid = fileNames.filter { CERT_FILE_REGEX.matches(it) }.distinct()
        if (valid.isEmpty()) {
            return mapOf("ok" to false, "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_no_valid_selected))
        }
        // 非显式强制确认时，按“路径+内容指纹+文件名哈希一致性”逐副本判定保护，
        // 防止 /apex/<hash>.0 的错名旧证与模块内同名的有效桌面端 CA（如 72981d00.0）互相误伤或误拦。
        val protectedOwners = HashMap<String, String>()
        if (!force) {
            for ((k, v) in knownOwners) {
                val nk = k.replace(":", "").trim().uppercase(Locale.US)
                if (nk.isNotEmpty()) protectedOwners[nk] = v
            }
            if (currentPemBytes.isNotEmpty()) {
                val curCert = parsePemCert(currentPemBytes)
                val curSha = if (curCert != null) certSha256(curCert).replace(":", "").uppercase(Locale.US) else ""
                if (curSha.isNotEmpty()) {
                    protectedOwners[curSha] = QingLocaleHelper.getString(ctx, R.string.cert_owner_local_current)
                }
            }
        }
        val protectedPathsByName = HashMap<String, Set<String>>()
        val blockedDesc = ArrayList<String>()
        if (!force && protectedOwners.isNotEmpty()) {
            val namesExpr = valid.joinToString(" ") { "\"$it\"" }
            val probeScript = """
                NS_BIN=""
                if [ -x /system/bin/nsenter ]; then
                  NS_BIN="/system/bin/nsenter"
                else
                  for bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
                    if [ -x "${'$'}bb" ] && "${'$'}bb" nsenter --help >/dev/null 2>&1; then
                      NS_BIN="${'$'}bb nsenter"
                      break
                    fi
                  done
                fi
                dump_file() {
                  local tag="${'$'}1" p="${'$'}2"
                  if [ -f "${'$'}p" ]; then
                    echo "___P_BEGIN___:${'$'}tag"
                    cat "${'$'}p" 2>/dev/null || true
                    echo ""
                    echo "___P_END___"
                  fi
                }
                for n in $namesExpr; do
                  dump_file "mod:${'$'}n" "$MODULE_STORE_DIR/${'$'}n"
                  dump_file "leg:${'$'}n" "$MODULE_LEGACY_CERTS_DIR/${'$'}n"
                  if [ -n "${'$'}NS_BIN" ]; then
                    ${'$'}NS_BIN -t 1 -m -- /system/bin/sh -c "
                      if [ -f \"/apex/com.android.conscrypt/cacerts/${'$'}n\" ]; then
                        echo \"___P_BEGIN___:apex:${'$'}n\"
                        cat \"/apex/com.android.conscrypt/cacerts/${'$'}n\" 2>/dev/null || true
                        echo \"\"
                        echo \"___P_END___\"
                      fi
                      if [ -f \"/system/etc/security/cacerts/${'$'}n\" ]; then
                        echo \"___P_BEGIN___:sys:${'$'}n\"
                        cat \"/system/etc/security/cacerts/${'$'}n\" 2>/dev/null || true
                        echo \"\"
                        echo \"___P_END___\"
                      fi
                    " 2>/dev/null || true
                  else
                    dump_file "apex:${'$'}n" "/apex/com.android.conscrypt/cacerts/${'$'}n"
                    dump_file "sys:${'$'}n" "/system/etc/security/cacerts/${'$'}n"
                  fi
                done
            """.trimIndent()
            val (_, probeOut) = runRootCommand(probeScript)
            val existingByName = HashMap<String, MutableSet<String>>()
            val protLocsByName = HashMap<String, MutableMap<String, String>>()
            var curTag = ""
            val pBuf = StringBuilder()
            var inBlock = false
            for (rawLine in probeOut.lines()) {
                val line = rawLine.trimEnd('\r')
                if (line.startsWith("___P_BEGIN___:")) {
                    curTag = line.removePrefix("___P_BEGIN___:").trim()
                    pBuf.clear()
                    inBlock = true
                    continue
                }
                if (line == "___P_END___") {
                    if (inBlock && curTag.contains(":")) {
                        val loc = curTag.substringBefore(":")
                        val fn = curTag.substringAfter(":")
                        existingByName.getOrPut(fn) { LinkedHashSet() }.add(loc)
                        val cert = parsePemCert(pBuf.toString().toByteArray())
                        if (cert != null && !Date().after(cert.notAfter)) {
                            val sha = certSha256(cert).replace(":", "").uppercase(Locale.US)
                            val owner = protectedOwners[sha]
                            val expectedH8 = computeAndroidCertHash(cert).substringBefore(".").lowercase(Locale.US)
                            val fileH8 = fn.substringBefore(".").lowercase(Locale.US)
                            if (owner != null && fileH8 == expectedH8) {
                                protLocsByName.getOrPut(fn) { LinkedHashMap() }[loc] = owner
                            }
                        }
                    }
                    curTag = ""
                    pBuf.clear()
                    inBlock = false
                    continue
                }
                if (inBlock) pBuf.append(line).append('\n')
            }
            for (name in valid) {
                val exists = existingByName[name].orEmpty()
                val prots = protLocsByName[name].orEmpty()
                protectedPathsByName[name] = prots.keys
                if (exists.isNotEmpty() && prots.size == exists.size) {
                    val label = prots.values.firstOrNull().orEmpty()
                    blockedDesc.add("$name（$label）")
                }
            }
            if (blockedDesc.isNotEmpty()) {
                val desc = blockedDesc.joinToString("、")
                return mapOf(
                    "ok" to false,
                    "blockedProtected" to true,
                    "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_protected_delete, desc),
                )
            }
        }
        ensureModuleScriptsCompatible(ctx, 0)
        val tmpPh = extractPlaceholderPem(ctx)
        tmpPh?.setReadable(true, false)
        val phPathEsc = tmpPh?.absolutePath.orEmpty()
        var removed = 0
        val errors = ArrayList<String>()
        try {
        for (name in valid) {
            val skipLocs = protectedPathsByName[name].orEmpty()
            val delMod = if (skipLocs.contains("mod")) 0 else 1
            val delLeg = if (skipLocs.contains("leg")) 0 else 1
            val delApex = if (skipLocs.contains("apex")) 0 else 1
            val delSys = if (skipLocs.contains("sys")) 0 else 1
            val h8 = name.substringBefore(".").lowercase(Locale.US)
            val isSlot0 = name.endsWith(".0")
            val cmd = """
                DEL=0
                NS_BIN=""
                if [ -x /system/bin/nsenter ]; then
                  NS_BIN="/system/bin/nsenter"
                else
                  for bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
                    if [ -x "${'$'}bb" ] && "${'$'}bb" nsenter --help >/dev/null 2>&1; then
                      NS_BIN="${'$'}bb nsenter"
                      break
                    fi
                  done
                fi
                PH_SRC="$phPathEsc"
                if [ "$delMod" = "1" ] && [ -f "$MODULE_STORE_DIR/$name" ]; then
                  if [ -x "$MODULE_CTL" ]; then sh "$MODULE_CTL" rm "$name" && DEL=1; else rm -f "$MODULE_STORE_DIR/$name" && DEL=1; fi
                fi
                if [ "$delLeg" = "1" ] && [ -f "$MODULE_LEGACY_CERTS_DIR/$name" ]; then
                  rm -f "$MODULE_LEGACY_CERTS_DIR/$name" 2>/dev/null && DEL=1 || true
                fi
                if [ -f "$MODULE_DIRECT_SESSION_DIR/$name" ]; then
                  rm -f "$MODULE_DIRECT_SESSION_DIR/$name" 2>/dev/null && DEL=1 || true
                fi
                if [ "$delApex" = "1" ]; then
                  clean_apex_in_cur_ns() {
                    local f="/apex/com.android.conscrypt/cacerts/$name"
                    [ -f "${'$'}f" ] || return 1
                    if [ "${if (isSlot0) "1" else "0"}" = "1" ] && [ -f "/apex/com.android.conscrypt/cacerts/$h8.1" ] && [ -n "${'$'}PH_SRC" ] && [ -f "${'$'}PH_SRC" ]; then
                      cp -f "${'$'}PH_SRC" "${'$'}f" 2>/dev/null && chmod 0644 "${'$'}f" 2>/dev/null && return 0
                    fi
                    rm -f "${'$'}f" 2>/dev/null
                  }
                  if [ -n "${'$'}NS_BIN" ]; then
                    for pid in 1 $(pidof zygote zygote64 system_server 2>/dev/null) ${'$'}${'$'}; do
                      [ -e "/proc/${'$'}pid/ns/mnt" ] || continue
                      ${'$'}NS_BIN -t "${'$'}pid" -m -- /system/bin/sh -c '
                        f="/apex/com.android.conscrypt/cacerts/${'$'}1"
                        h8="${'$'}2"
                        is0="${'$'}3"
                        ph="${'$'}4"
                        [ -f "${'$'}f" ] || exit 1
                        if [ "${'$'}is0" = "1" ] && [ -f "/apex/com.android.conscrypt/cacerts/${'$'}h8.1" ] && [ -n "${'$'}ph" ] && [ -f "${'$'}ph" ]; then
                          cp -f "${'$'}ph" "${'$'}f" 2>/dev/null && chmod 0644 "${'$'}f" 2>/dev/null && exit 0
                        fi
                        rm -f "${'$'}f" 2>/dev/null || exit 1
                        if [ "${'$'}is0" = "0" ] && [ -f "/apex/com.android.conscrypt/cacerts/${'$'}h8.0" ] && [ ! -f "/apex/com.android.conscrypt/cacerts/${'$'}h8.1" ] && [ -n "${'$'}ph" ] && cmp -s "/apex/com.android.conscrypt/cacerts/${'$'}h8.0" "${'$'}ph" 2>/dev/null; then
                          rm -f "/apex/com.android.conscrypt/cacerts/${'$'}h8.0" 2>/dev/null || true
                        fi
                        exit 0
                      ' _ "$name" "$h8" "${if (isSlot0) "1" else "0"}" "${'$'}PH_SRC" 2>/dev/null && DEL=1 || true
                    done
                  else
                    clean_apex_in_cur_ns && DEL=1 || true
                  fi
                fi
                if [ "$delSys" = "1" ] && [ -f "/system/etc/security/cacerts/$name" ]; then
                  if [ -n "${'$'}NS_BIN" ]; then
                    ${'$'}NS_BIN -t 1 -m -- rm -f "/system/etc/security/cacerts/$name" 2>/dev/null && DEL=1 || {
                      mount -o rw,remount /system 2>/dev/null || mount -o rw,remount / 2>/dev/null || true
                      rm -f "/system/etc/security/cacerts/$name" 2>/dev/null && DEL=1 || true
                    }
                  else
                    mount -o rw,remount /system 2>/dev/null || mount -o rw,remount / 2>/dev/null || true
                    rm -f "/system/etc/security/cacerts/$name" 2>/dev/null && DEL=1 || true
                  fi
                fi
                [ "${'$'}DEL" = "1" ] && echo "REMOVED" || exit 1
            """.trimIndent()
            val (rc, out) = runRootCommand(cmd)
            if (rc == 0 || out.contains("REMOVED")) {
                removed++
            } else {
                errors.add("$name: ${out.trim()}")
            }
        }
        } finally {
            try {
                tmpPh?.delete()
            } catch (_: Exception) {
            }
        }
        return if (removed > 0) {
            mapOf("ok" to true, "removed" to removed, "message" to QingLocaleHelper.getString(ctx, R.string.cert_msg_deleted_count, removed))
        } else {
            mapOf("ok" to false, "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_delete_failed, errors.joinToString("; ")))
        }
    }

    private fun buildCertModuleZip(ctx: Context, pemBytes: ByteArray, certFileName: String): ByteArray? {
        return try {
            val out = ByteArrayOutputStream()
            ctx.assets.open(MODULE_ASSET_NAME).use { assetIn ->
                ZipInputStream(assetIn).use { zin ->
                    ZipOutputStream(out).use { zout ->
                        var hasBuiltinDir = false
                        var entry = zin.nextEntry
                        while (entry != null) {
                            val name = entry.name
                            if (name.startsWith("builtin-certs/")) {
                                if (name == "builtin-certs/") {
                                    hasBuiltinDir = true
                                } else {
                                    zin.closeEntry()
                                    entry = zin.nextEntry
                                    continue
                                }
                            }
                            zout.putNextEntry(ZipEntry(name))
                            if (!entry.isDirectory) {
                                zin.copyTo(zout)
                            }
                            zout.closeEntry()
                            zin.closeEntry()
                            entry = zin.nextEntry
                        }
                        if (!hasBuiltinDir) {
                            zout.putNextEntry(ZipEntry("builtin-certs/"))
                            zout.closeEntry()
                        }
                        zout.putNextEntry(ZipEntry("builtin-certs/$certFileName"))
                        zout.write(pemBytes)
                        zout.closeEntry()
                    }
                }
            }
            out.toByteArray()
        } catch (_: Exception) {
            null
        }
    }

    private fun exportModuleZipToDownloads(
        ctx: Context,
        pemBytes: ByteArray,
        hashFileName: String,
    ): Map<String, Any> {
        return try {
            val cached = File(ctx.cacheDir, LAST_FAILED_MODULE_ZIP)
            val zipBytes: ByteArray? = if (cached.exists() && cached.length() > 0L) {
                cached.readBytes()
            } else {
                val curCert = parsePemCert(pemBytes)
                val finalHashFile = if (curCert != null) {
                    computeAndroidCertHash(curCert)
                } else {
                    hashFileName.trim()
                }
                if (finalHashFile.isNotBlank() && CERT_FILE_REGEX.matches(finalHashFile) && pemBytes.isNotEmpty()) {
                    buildCertModuleZip(ctx, pemBytes, finalHashFile)
                } else {
                    null
                }
            }
            if (zipBytes == null || zipBytes.isEmpty()) {
                return mapOf(
                    "ok" to false,
                    "errorCode" to "module_pack_failed",
                    "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_export_module),
                )
            }
            val saved = saveToDownloads(ctx, zipBytes, "qing-cert-module.zip", "application/zip")
            mapOf(
                "ok" to true,
                "savedPath" to saved,
                "message" to QingLocaleHelper.getString(ctx, R.string.cert_msg_module_exported, saved),
            )
        } catch (e: Exception) {
            mapOf(
                "ok" to false,
                "errorCode" to "module_pack_failed",
                "errorDetail" to (e.message ?: ""),
                "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_export_module),
            )
        }
    }

    private fun flashModuleZip(
        ctx: Context,
        zipBytes: ByteArray,
        framework: String,
        certFileName: String,
        onProgress: ((stage: String, progress: Double, detail: String) -> Unit)? = null,
    ): Map<String, Any> {
        onProgress?.invoke("flash_module", 0.58, framework.ifEmpty { "root" })
        val tmpZip = File(ctx.cacheDir, "qing-cert-module.zip")
        val failedZipCache = File(ctx.cacheDir, LAST_FAILED_MODULE_ZIP)
        try {
            tmpZip.writeBytes(zipBytes)
            tmpZip.setReadable(true, false)
            val src = tmpZip.absolutePath
            val family = rootFrameworkFamily(framework)
            val installOrder = when (family) {
                "magisk" -> "try_magisk || try_ksu || try_apatch"
                "ksu" -> "try_ksu || try_apatch || try_magisk"
                "apatch" -> "try_apatch || try_ksu || try_magisk"
                else -> "try_ksu || try_apatch || try_magisk"
            }
            val cmd = """
                Z="/data/local/tmp/.qing-mod-${'$'}${'$'}.zip"
                trap 'rm -f "${'$'}Z"' EXIT
                cp -f "$src" "${'$'}Z" && chmod 644 "${'$'}Z" || exit 1
                USED_CLI=""
                try_magisk() {
                  if command -v magisk >/dev/null 2>&1; then USED_CLI=$(command -v magisk); "${'$'}USED_CLI" --install-module "${'$'}Z"; return ${'$'}?; fi
                  if [ -x /sbin/magisk ]; then USED_CLI="/sbin/magisk"; /sbin/magisk --install-module "${'$'}Z"; return ${'$'}?; fi
                  if [ -x /debug_ramdisk/magisk ]; then USED_CLI="/debug_ramdisk/magisk"; /debug_ramdisk/magisk --install-module "${'$'}Z"; return ${'$'}?; fi
                  if [ -x /system/bin/magisk ]; then USED_CLI="/system/bin/magisk"; /system/bin/magisk --install-module "${'$'}Z"; return ${'$'}?; fi
                  if [ -x /data/adb/magisk/magisk ]; then USED_CLI="/data/adb/magisk/magisk"; /data/adb/magisk/magisk --install-module "${'$'}Z"; return ${'$'}?; fi
                  return 127
                }
                try_ksu() {
                  # Prefer official/manager standard paths to avoid stale or incompatible ksud on PATH causing UAPI mismatch
                  if [ -x /data/adb/ksu/bin/ksud ]; then USED_CLI="/data/adb/ksu/bin/ksud"; /data/adb/ksu/bin/ksud module install "${'$'}Z"; return ${'$'}?; fi
                  if [ -x /data/adb/ksud ]; then USED_CLI="/data/adb/ksud"; /data/adb/ksud module install "${'$'}Z"; return ${'$'}?; fi
                  if command -v ksud >/dev/null 2>&1; then USED_CLI=$(command -v ksud); "${'$'}USED_CLI" module install "${'$'}Z"; return ${'$'}?; fi
                  return 127
                }
                try_apatch() {
                  if [ -x /data/adb/ap/bin/apd ]; then USED_CLI="/data/adb/ap/bin/apd"; PATH="/data/adb/ap/bin:${'$'}PATH" /data/adb/ap/bin/apd module install "${'$'}Z"; return ${'$'}?; fi
                  if [ -x /data/adb/apd ]; then USED_CLI="/data/adb/apd"; PATH="/data/adb/ap/bin:${'$'}PATH" /data/adb/apd module install "${'$'}Z"; return ${'$'}?; fi
                  if command -v apd >/dev/null 2>&1; then USED_CLI=$(command -v apd); PATH="/data/adb/ap/bin:${'$'}PATH" "${'$'}USED_CLI" module install "${'$'}Z"; return ${'$'}?; fi
                  return 127
                }
                RC=127
                for fn in $(echo "$installOrder" | tr '|' ' '); do
                  [ "${'$'}fn" = "try_magisk" ] || [ "${'$'}fn" = "try_ksu" ] || [ "${'$'}fn" = "try_apatch" ] || continue
                  USED_CLI=""
                  ${'$'}fn
                  RC=${'$'}?
                  if [ "${'$'}RC" -ne 127 ]; then
                    if [ "${'$'}RC" -ne 0 ]; then
                      SU_V=$(su -v 2>/dev/null || echo "unknown")
                      echo "[diag] framework=$framework family=$family cli=${'$'}{USED_CLI:-none} su=${'$'}{SU_V:-unknown}"
                    fi
                    exit "${'$'}RC"
                  fi
                done
                echo "__NO_CLI__"
                exit 127
            """.trimIndent()
            var lineCount = 0
            val (rc, out) = runRootCommandStreaming(cmd) { rawLine ->
                val clean = rawLine.trim()
                if (clean.isEmpty() || clean == "__NO_CLI__" || clean.startsWith("[diag]")) return@runRootCommandStreaming
                lineCount++
                // 按真实输出行数渐进推进至 0.92，为失败后的通用直写回退留出进度空间。
                val pct = (0.60 + 0.32 * (1.0 - Math.exp(-lineCount / 10.0))).coerceAtMost(0.92)
                onProgress?.invoke("flash_module", pct, clean)
            }
            if (rc == 0) {
                try {
                    failedZipCache.delete()
                } catch (_: Exception) {
                }
                onProgress?.invoke("done", 1.0, certFileName)
                return mapOf(
                    "ok" to true,
                    "needsReboot" to true,
                    "installedVia" to "cli",
                    "message" to QingLocaleHelper.getString(ctx, R.string.cert_msg_module_flashed, MODULE_TARGET_VERSION, certFileName),
                    "detail" to out.trim(),
                )
            }

            // 原生 CLI 失败时自动回退至通用直写安装：本模块为纯脚本模块（无 system/ 覆写文件），
            // 直接原子写入 /data/adb/modules/ 即可被各管理器开机加载。
            onProgress?.invoke("flash_module", 0.93, "fallback -> /data/adb/modules")
            val (fbOk, fbDetail) = installModuleDirectFallback(ctx, zipBytes, framework, certFileName)
            if (fbOk) {
                try {
                    failedZipCache.delete()
                } catch (_: Exception) {
                }
                onProgress?.invoke("done", 1.0, certFileName)
                val combined = buildString {
                    append("[fallback] direct module install succeeded (cli_rc=")
                    append(rc)
                    append(", framework=")
                    append(framework.ifEmpty { "root" })
                    append(")")
                    if (fbDetail.isNotBlank()) {
                        append('\n')
                        append(fbDetail)
                    }
                    val cliTrim = out.trim()
                    if (cliTrim.isNotEmpty()) {
                        append("\n[cli_output]\n")
                        append(cliTrim)
                    }
                }
                return mapOf(
                    "ok" to true,
                    "needsReboot" to true,
                    "installedVia" to "direct_fallback",
                    "message" to QingLocaleHelper.getString(ctx, R.string.cert_msg_module_flashed, MODULE_TARGET_VERSION, certFileName),
                    "detail" to combined,
                )
            }

            if (out.contains("__NO_CLI__")) {
                val saved = saveToDownloads(ctx, zipBytes, "qing-cert-module.zip", "application/zip")
                onProgress?.invoke("failed", 0.95, saved)
                return mapOf(
                    "ok" to false,
                    "manualFallback" to true,
                    "needsReboot" to true,
                    "errorCode" to "module_no_cli",
                    "exitCode" to rc,
                    "savedPath" to saved,
                    "errorDetail" to if (fbDetail.isNotBlank()) "$saved\n[fallback] $fbDetail" else saved,
                    "error" to QingLocaleHelper.getString(ctx, R.string.cert_msg_module_saved_manual, saved),
                )
            }
            // 不自动写入 Download/，仅暂存至应用缓存供用户在错误弹窗按需点击「导出模块包」。
            val canExport = try {
                failedZipCache.writeBytes(zipBytes)
                true
            } catch (_: Exception) {
                false
            }
            val cliDetail = out.trim()
            val errDetail = if (fbDetail.isNotBlank()) {
                "$cliDetail\n[fallback] $fbDetail"
            } else {
                cliDetail
            }
            val errCode = classifyModuleFlashError(rc, cliDetail)
            onProgress?.invoke("failed", 0.95, errDetail)
            return mapOf(
                "ok" to false,
                "errorCode" to errCode,
                "exitCode" to rc,
                "canExportModule" to canExport,
                "errorDetail" to errDetail,
                "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_module_flash, rc, errDetail),
            )
        } finally {
            try {
                tmpZip.delete()
            } catch (_: Exception) {
            }
        }
    }

    /**
     * Universal direct-write module fallback installer:
     * Unpacks the module ZIP inside the app (no device unzip required), validates required scripts
     * and bundled cert, atomically deploys to /data/adb/modules/qing-cert-magisk and
     * /data/adb/cacerts-store/certs via /data/local/tmp, and restores 0755/0644 permissions
     * and u:object_r:system_file:s0 SELinux context.
     */
    private fun installModuleDirectFallback(
        ctx: Context,
        zipBytes: ByteArray,
        framework: String,
        certFileName: String,
    ): Pair<Boolean, String> {
        if (Build.VERSION.SDK_INT < 26) {
            return Pair(false, "API ${Build.VERSION.SDK_INT} < 26")
        }
        val stageRoot = File(ctx.cacheDir, "qing-mod-fb-${System.currentTimeMillis()}")
        val modStage = File(stageRoot, "module")
        val certsStage = File(stageRoot, "certs")
        try {
            if (!modStage.mkdirs() || !certsStage.mkdirs()) {
                return Pair(false, "failed to create local staging dir")
            }
            val modCanon = modStage.canonicalPath + File.separator
            val certsCanon = certsStage.canonicalPath + File.separator
            var unpackedFiles = 0
            var unpackedCerts = 0

            ZipInputStream(ByteArrayInputStream(zipBytes)).use { zin ->
                var entry = zin.nextEntry
                while (entry != null) {
                    val rawName = entry.name.replace('\\', '/').trimStart('/')
                    if (rawName.isEmpty() || rawName.contains("..")) {
                        return Pair(false, "unsafe zip entry: $rawName")
                    }
                    when {
                        rawName == "META-INF" || rawName.startsWith("META-INF/") ||
                            rawName == "system" || rawName.startsWith("system/") -> {
                            // 跳过刷机包元数据与任何 system 覆写目录（本模块走 post-fs-data 无痕挂载）
                        }
                        rawName.startsWith("builtin-certs/") -> {
                            if (!entry.isDirectory) {
                                val baseName = rawName.substringAfterLast('/')
                                if (CERT_FILE_REGEX.matches(baseName)) {
                                    val bytes = zin.readBytes()
                                    if (parsePemCert(bytes) != null) {
                                        val dst = File(certsStage, baseName)
                                        if (!dst.canonicalPath.startsWith(certsCanon)) {
                                            return Pair(false, "unsafe cert path: $baseName")
                                        }
                                        dst.writeBytes(bytes)
                                        unpackedCerts++
                                    }
                                }
                            }
                        }
                        else -> {
                            val dst = File(modStage, rawName)
                            val dstCanon = dst.canonicalPath
                            if (dstCanon != modStage.canonicalPath && !dstCanon.startsWith(modCanon)) {
                                return Pair(false, "unsafe module path: $rawName")
                            }
                            if (entry.isDirectory) {
                                dst.mkdirs()
                            } else {
                                dst.parentFile?.mkdirs()
                                dst.outputStream().use { fout -> zin.copyTo(fout) }
                                unpackedFiles++
                            }
                        }
                    }
                    zin.closeEntry()
                    entry = zin.nextEntry
                }
            }

            val required = listOf(
                "module.prop",
                "post-fs-data.sh",
                "service.sh",
                "bin/ctl.sh",
                "bin/lib.sh",
                "bin/slot-placeholder.pem",
            )
            for (rel in required) {
                val f = File(modStage, rel)
                if (!f.isFile || f.length() <= 0L) {
                    return Pair(false, "incomplete module archive: missing $rel")
                }
            }
            if (certFileName.isNotBlank() && CERT_FILE_REGEX.matches(certFileName)) {
                val cf = File(certsStage, certFileName)
                if (!cf.isFile || cf.length() <= 0L) {
                    return Pair(false, "builtin cert missing after unpack: $certFileName")
                }
            }
            if (unpackedFiles <= 0) {
                return Pair(false, "empty module archive")
            }

            stageRoot.walkTopDown().forEach { f ->
                f.setReadable(true, false)
                if (f.isDirectory) f.setExecutable(true, false)
            }

            val allowCreateModulesDir = rootFrameworkFamily(framework) in setOf("magisk", "ksu", "apatch")
            val safeCertName = if (CERT_FILE_REGEX.matches(certFileName)) certFileName else ""
            val installScript = """
                SRC_MOD="${'$'}1"
                SRC_CERTS="${'$'}2"
                ALLOW_CREATE="${if (allowCreateModulesDir) "1" else "0"}"
                CERT_FILE="$safeCertName"
                MODS_ROOT="/data/adb/modules"
                TARGET="$MODULE_DIR"
                UPDATE_DIR="/data/adb/modules_update/qing-cert-magisk"
                DATA_DIR="/data/adb/cacerts-store"
                CERTS_DIR="$MODULE_STORE_DIR"
                STATE_DIR="$MODULE_STATE_DIR"
                LEGACY_DIR="$MODULE_LEGACY_CERTS_DIR"

                if [ ! -d /data/adb ]; then
                  echo "FALLBACK_ERR: /data/adb missing"
                  exit 20
                fi
                if [ ! -d "${'$'}MODS_ROOT" ]; then
                  # Guard against legacy KernelSU unmounted modules.img
                  if [ -f /data/adb/ksu/modules.img ]; then
                    echo "FALLBACK_ERR: legacy modules.img not mounted"
                    exit 21
                  fi
                  if [ "${'$'}ALLOW_CREATE" != "1" ]; then
                    echo "FALLBACK_ERR: /data/adb/modules not present for generic root"
                    exit 22
                  fi
                  mkdir -p "${'$'}MODS_ROOT" 2>/dev/null || { echo "FALLBACK_ERR: cannot mkdir /data/adb/modules"; exit 23; }
                fi

                STAGE="${'$'}MODS_ROOT/.qing-cert-magisk.staging-${'$'}${'$'}"
                BACKUP="${'$'}MODS_ROOT/.qing-cert-magisk.prev-${'$'}${'$'}"
                trap 'rm -rf "${'$'}STAGE"' EXIT

                mkdir -p "${'$'}STAGE" || { echo "FALLBACK_ERR: /data/adb/modules not writable"; exit 24; }
                cp -rf "${'$'}SRC_MOD"/. "${'$'}STAGE"/ || { echo "FALLBACK_ERR: copy module files failed"; exit 25; }
                rm -rf "${'$'}STAGE/META-INF" "${'$'}STAGE/builtin-certs" "${'$'}STAGE/system" "${'$'}STAGE/disable" "${'$'}STAGE/remove" "${'$'}STAGE/update" 2>/dev/null || true

                chmod 0755 "${'$'}STAGE" "${'$'}STAGE/bin" 2>/dev/null || true
                for f in "${'$'}STAGE"/*; do
                  [ -f "${'$'}f" ] && chmod 0644 "${'$'}f" 2>/dev/null || true
                done
                for s in post-fs-data.sh service.sh action.sh uninstall.sh; do
                  if [ -f "${'$'}STAGE/${'$'}s" ]; then
                    chmod 0755 "${'$'}STAGE/${'$'}s" || { echo "FALLBACK_ERR: chmod ${'$'}s failed"; exit 26; }
                  fi
                done
                for f in "${'$'}STAGE/bin"/*; do
                  [ -f "${'$'}f" ] && chmod 0755 "${'$'}f" 2>/dev/null || true
                done
                [ -f "${'$'}STAGE/bin/slot-placeholder.pem" ] && chmod 0644 "${'$'}STAGE/bin/slot-placeholder.pem" 2>/dev/null || true
                chown -R 0:0 "${'$'}STAGE" 2>/dev/null || true
                chcon -R u:object_r:system_file:s0 "${'$'}STAGE" 2>/dev/null || true

                mkdir -p "${'$'}CERTS_DIR" "${'$'}STATE_DIR" || { echo "FALLBACK_ERR: cannot create cacerts-store"; exit 27; }
                if [ -d "${'$'}LEGACY_DIR" ]; then
                  for f in "${'$'}LEGACY_DIR"/*; do
                    [ -f "${'$'}f" ] || continue
                    head -c 64 "${'$'}f" 2>/dev/null | grep -q -- "-----BEGIN CERTIFICATE-----" || continue
                    bn=${'$'}(basename "${'$'}f")
                    [ -e "${'$'}CERTS_DIR/${'$'}bn" ] || cp -f "${'$'}f" "${'$'}CERTS_DIR/${'$'}bn" 2>/dev/null || true
                  done
                fi
                for f in "${'$'}SRC_CERTS"/*; do
                  [ -f "${'$'}f" ] || continue
                  bn=${'$'}(basename "${'$'}f")
                  cp -f "${'$'}f" "${'$'}CERTS_DIR/${'$'}bn" || { echo "FALLBACK_ERR: copy cert ${'$'}bn failed"; exit 28; }
                done
                chmod 0755 "${'$'}DATA_DIR" "${'$'}CERTS_DIR" "${'$'}STATE_DIR" 2>/dev/null || true
                chmod 0644 "${'$'}CERTS_DIR"/* 2>/dev/null || true
                chown -R 0:0 "${'$'}DATA_DIR" 2>/dev/null || true
                chcon -R u:object_r:system_file:s0 "${'$'}DATA_DIR" 2>/dev/null || true

                # Remove stale pending update dir so reboot does not overwrite fresh install
                rm -rf "${'$'}UPDATE_DIR" 2>/dev/null || true

                if [ -e "${'$'}TARGET" ]; then
                  rm -rf "${'$'}BACKUP" 2>/dev/null || true
                  mv -f "${'$'}TARGET" "${'$'}BACKUP" || { echo "FALLBACK_ERR: backup old module failed"; exit 29; }
                fi
                if mv -f "${'$'}STAGE" "${'$'}TARGET"; then
                  rm -rf "${'$'}BACKUP" 2>/dev/null || true
                else
                  if [ -e "${'$'}BACKUP" ]; then mv -f "${'$'}BACKUP" "${'$'}TARGET" 2>/dev/null || true; fi
                  echo "FALLBACK_ERR: swap module dir failed"
                  exit 30
                fi
                chcon -R u:object_r:system_file:s0 "${'$'}TARGET" 2>/dev/null || true

                if [ ! -s "${'$'}TARGET/module.prop" ] || [ ! -x "${'$'}TARGET/post-fs-data.sh" ] || [ ! -x "${'$'}TARGET/bin/ctl.sh" ]; then
                  echo "FALLBACK_ERR: post-install verify failed"
                  exit 31
                fi
                if [ -n "${'$'}CERT_FILE" ] && [ ! -s "${'$'}CERTS_DIR/${'$'}CERT_FILE" ]; then
                  echo "FALLBACK_ERR: installed cert missing (${'$'}CERT_FILE)"
                  exit 32
                fi
                echo "__DIRECT_FALLBACK_OK__ files=$unpackedFiles certs=$unpackedCerts"
            """.trimIndent()

            val scriptFile = File(stageRoot, "install-fallback.sh")
            scriptFile.writeText(installScript)
            scriptFile.setReadable(true, false)
            scriptFile.setExecutable(true, false)

            val launcher = """
                TMP_WORK="/data/local/tmp/.qing-fb-${'$'}${'$'}"
                trap 'rm -rf "${'$'}TMP_WORK"' EXIT
                mkdir -p "${'$'}TMP_WORK" || { echo "FALLBACK_ERR: cannot create tmp workdir"; exit 19; }
                cp -rf "${stageRoot.absolutePath}"/. "${'$'}TMP_WORK"/ || { echo "FALLBACK_ERR: stage copy to tmp failed"; exit 19; }
                chmod 0755 "${'$'}TMP_WORK/install-fallback.sh" 2>/dev/null || true
                NS_BIN=""
                if [ -x /system/bin/nsenter ]; then
                  NS_BIN="/system/bin/nsenter"
                else
                  for bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
                    if [ -x "${'$'}bb" ] && "${'$'}bb" nsenter --help >/dev/null 2>&1; then
                      NS_BIN="${'$'}bb nsenter"
                      break
                    fi
                  done
                fi
                if [ -n "${'$'}NS_BIN" ] && ${'$'}NS_BIN -t 1 -m -- true 2>/dev/null; then
                  ${'$'}NS_BIN -t 1 -m -- sh "${'$'}TMP_WORK/install-fallback.sh" "${'$'}TMP_WORK/module" "${'$'}TMP_WORK/certs"
                else
                  sh "${'$'}TMP_WORK/install-fallback.sh" "${'$'}TMP_WORK/module" "${'$'}TMP_WORK/certs"
                fi
            """.trimIndent()

            val (fbRc, fbOut) = runRootCommand(launcher)
            val trimmed = fbOut.trim()
            return if (fbRc == 0 && trimmed.contains("__DIRECT_FALLBACK_OK__")) {
                Pair(true, trimmed)
            } else {
                Pair(false, "exit=$fbRc ${trimmed.ifEmpty { "unknown error" }}")
            }
        } catch (e: Exception) {
            return Pair(false, e.message ?: e.javaClass.simpleName)
        } finally {
            try {
                stageRoot.deleteRecursively()
            } catch (_: Exception) {
            }
        }
    }

    fun rebootDevice(): Map<String, Any> {
        val (rc, out) = runRootCommand("reboot")
        return if (rc == 0) mapOf("ok" to true) else mapOf("ok" to false, "error" to out.trim())
    }

    private fun runRootCommand(script: String): Pair<Int, String> {
        return try {
            val p = ProcessBuilder("su", "-c", script).redirectErrorStream(true).start()
            val out = p.inputStream.bufferedReader().readText()
            val code = p.waitFor()
            Pair(code, out)
        } catch (e: Exception) {
            Pair(-1, e.message ?: "su failed")
        }
    }

    private fun runRootCommandStreaming(
        script: String,
        onLine: (String) -> Unit,
    ): Pair<Int, String> {
        return try {
            val p = ProcessBuilder("su", "-c", script).redirectErrorStream(true).start()
            val sb = StringBuilder()
            p.inputStream.bufferedReader().use { reader ->
                var line = reader.readLine()
                while (line != null) {
                    if (sb.isNotEmpty()) sb.append('\n')
                    sb.append(line)
                    try {
                        onLine(line)
                    } catch (_: Exception) {
                    }
                    line = reader.readLine()
                }
            }
            val code = p.waitFor()
            Pair(code, sb.toString())
        } catch (e: Exception) {
            Pair(-1, e.message ?: "su failed")
        }
    }

    private fun parsePemCert(pemBytes: ByteArray): X509Certificate? {
        if (pemBytes.isEmpty()) return null
        return try {
            val cf = CertificateFactory.getInstance("X.509")
            cf.generateCertificate(ByteArrayInputStream(pemBytes)) as X509Certificate
        } catch (_: Exception) {
            null
        }
    }

    private fun certSha256(cert: X509Certificate): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(cert.encoded)
        return digest.joinToString(":") { "%02X".format(it) }
    }

    /**
     * 计算 Android 系统证书文件名（等同 OpenSSL `-subject_hash_old` = MD5(DER Subject) 前 4 字节小端序）。
     */
    fun computeAndroidCertHash(cert: X509Certificate): String {
        val md5 = MessageDigest.getInstance("MD5").digest(cert.subjectX500Principal.encoded)
        val b0 = md5[0].toLong() and 0xFFL
        val b1 = (md5[1].toLong() and 0xFFL) shl 8
        val b2 = (md5[2].toLong() and 0xFFL) shl 16
        val b3 = (md5[3].toLong() and 0xFFL) shl 24
        val hash = b0 or b1 or b2 or b3
        return "%08x.0".format(Locale.US, hash)
    }

    /**
     * 校验 AndroidCAStore 的 system: 别名文件名是否与证书真实 subject_hash_old 一致。
     * Conscrypt TLS 握手仅按 <subject_hash_old>.* 查找根证书，错名证书虽会被 aliases() 列出但无法用于解密。
     */
    internal fun isCanonicalSystemAlias(alias: String, expectedHash8: String): Boolean {
        if (!alias.startsWith("system:", ignoreCase = true)) return false
        val fileName = alias.substringAfter(":", "").trim()
        if (!CERT_FILE_REGEX.matches(fileName)) return false
        val aliasHash8 = fileName.substringBefore(".").lowercase(Locale.US)
        val normExpected = expectedHash8.trim().substringBefore(".").lowercase(Locale.US)
        return HASH8_REGEX.matches(normExpected) && aliasHash8 == normExpected
    }

    private fun loadAndroidCAStoreShas(): Pair<Set<String>, Set<String>> {
        val userOut = HashSet<String>()
        val systemOut = HashSet<String>()
        try {
            val ks = KeyStore.getInstance("AndroidCAStore")
            ks.load(null)
            val aliases = ks.aliases()
            while (aliases.hasMoreElements()) {
                val alias = aliases.nextElement()
                val cert = ks.getCertificate(alias) as? X509Certificate ?: continue
                val sha = certSha256(cert).replace(":", "").uppercase(Locale.US)
                if (alias.startsWith("user:", ignoreCase = true)) {
                    userOut.add(sha)
                } else if (alias.startsWith("system:", ignoreCase = true)) {
                    val expectedHash8 = computeAndroidCertHash(cert).substringBefore(".")
                    if (isCanonicalSystemAlias(alias, expectedHash8)) {
                        systemOut.add(sha)
                    }
                }
            }
        } catch (_: Exception) {
        }
        return Pair(userOut, systemOut)
    }

    fun checkRootDetailed(): RootCheckResult {
        return try {
            val p = ProcessBuilder("su", "-c", "id").redirectErrorStream(true).start()
            val finished = p.waitFor(10, TimeUnit.SECONDS)
            if (!finished) {
                p.destroyForcibly()
                return RootCheckResult(false, "root_denied", "su id timed out after 10s")
            }
            val out = p.inputStream.bufferedReader().readText().trim()
            val code = p.exitValue()
            if (code == 0 && out.contains("uid=0")) {
                RootCheckResult(true)
            } else {
                val low = out.lowercase(Locale.US)
                val errCode = when {
                    low.contains("denied") || low.contains("not allowed") || low.contains("rejected") || low.contains("timeout") -> "root_denied"
                    low.contains("permission") -> "root_denied"
                    code == 127 || low.contains("not found") || low.contains("no such file") -> "root_not_found"
                    out.isEmpty() -> "root_denied"
                    else -> "root_exec_failed"
                }
                RootCheckResult(false, errCode, "exit=$code ${out.take(240)}".trim())
            }
        } catch (e: Exception) {
            val msg = e.message.orEmpty()
            val low = msg.lowercase(Locale.US)
            val errCode = if (low.contains("no such file") || low.contains("not found") || low.contains("error=2")) {
                "root_not_found"
            } else {
                "root_exec_failed"
            }
            RootCheckResult(false, errCode, msg.ifEmpty { "su failed" })
        }
    }

    fun checkRootAvailable(): Boolean = checkRootDetailed().ok

    /**
     * 导出用户证书（同步存一份到 Downloads，并拉起系统 KeyChain 安装界面）。
     */
    fun installUserCert(
        activity: Activity,
        pemBytes: ByteArray,
        fileName: String = "qing-ca.crt",
        displayName: String = "Qing Root CA",
    ): Map<String, Any> {
        val savedPath = saveToDownloads(activity, pemBytes, fileName)
        return try {
            val intent = KeyChain.createInstallIntent()
            intent.putExtra(KeyChain.EXTRA_CERTIFICATE, pemBytes)
            intent.putExtra(KeyChain.EXTRA_NAME, displayName)
            activity.startActivity(intent)
            mapOf("ok" to true, "savedPath" to savedPath, "launchedInstaller" to true)
        } catch (e: Exception) {
            mapOf("ok" to (savedPath.isNotEmpty()), "savedPath" to savedPath, "error" to (e.message ?: QingLocaleHelper.getString(activity, R.string.cert_err_launch_installer)))
        }
    }

    fun saveToDownloads(
        ctx: Context,
        bytes: ByteArray,
        fileName: String,
        mimeType: String = "application/x-x509-ca-cert",
    ): String {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, fileName)
                    put(MediaStore.Downloads.MIME_TYPE, mimeType)
                    put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                }
                val uri = ctx.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                if (uri != null) {
                    ctx.contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                    return "Download/$fileName"
                }
            }
            @Suppress("DEPRECATION")
            val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
            dir.mkdirs()
            val f = File(dir, fileName)
            f.writeBytes(bytes)
            f.absolutePath
        } catch (_: Exception) {
            val fallback = File(ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), fileName)
            fallback.writeBytes(bytes)
            fallback.absolutePath
        }
    }

    private fun extractPlaceholderPem(ctx: Context): File? {
        return try {
            ctx.assets.open(MODULE_ASSET_NAME).use { assetIn ->
                ZipInputStream(assetIn).use { zin ->
                    var entry = zin.nextEntry
                    while (entry != null) {
                        if (!entry.isDirectory && entry.name == "bin/slot-placeholder.pem") {
                            val out = File(ctx.cacheDir, "qing-slot-placeholder.pem")
                            out.writeBytes(zin.readBytes())
                            return out
                        }
                        zin.closeEntry()
                        entry = zin.nextEntry
                    }
                }
            }
            null
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Root 环境下直装系统级证书（复用证书模块同款挂载机制）：
     * - 切入全局 pid=1 挂载命名空间执行，规避 Magisk/KernelSU/APatch 的 su 隔离命名空间；
     * - 单次 tmpfs 暂存 + mount --bind 分发，Android 14+ 同步维护 /apex 槽位错位与 /system 双路径；
     * - Android 13- 同样走 tmpfs + mount --bind，兼容只读 / EROFS 动态分区；
     * - 从未挂载基线目录读取 SELinux 上下文并忽略 tmpfs 标签，确保 Enforcing 真机可读；
     * - 若已有模块或上次直装挂载了 tmpfs，则在 live tmpfs 上安全增量共存，绝不 umount 冲掉现有挂载；
     * - 严格核验全局与核心命名空间（1 / zygote / zygote64 / webview_zygote / usap / system_server），
     *   核心失败立即报错；仅个别已运行 App 进程补挂失败时返回部分生效提示。
     */
    fun installSystemCertRoot(
        ctx: Context,
        pemBytes: ByteArray,
        hashFileName: String,
        onProgress: ((stage: String, progress: Double, detail: String) -> Unit)? = null,
    ): Map<String, Any> {
        val cert = parsePemCert(pemBytes)
        if (cert == null) {
            onProgress?.invoke("failed", 0.10, "invalid pem")
            return mapOf(
                "ok" to false,
                "errorCode" to "hot_invalid_pem",
                "errorDetail" to "invalid PEM certificate",
                "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_invalid_hash_name),
            )
        }
        val sha256Compact = certSha256(cert).replace(":", "").uppercase(Locale.US)
        // 始终以证书本体计算真实 subject_hash_old，杜绝旧缓存哈希写错文件名导致 TLS 拒认
        val finalHash = computeAndroidCertHash(cert)
        if (finalHash.isBlank() || !CERT_FILE_REGEX.matches(finalHash)) {
            return mapOf("ok" to false, "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_invalid_hash_name))
        }
        val hash8 = finalHash.substringBefore(".").lowercase(Locale.US)

        onProgress?.invoke("check_root", 0.16, "")
        val rootCheck = checkRootDetailed()
        if (!rootCheck.ok) {
            onProgress?.invoke("failed", 0.16, rootCheck.detail)
            return mapOf(
                "ok" to false,
                "errorCode" to rootCheck.errorCode,
                "errorDetail" to rootCheck.detail,
                "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_no_root_hint),
            )
        }

        onProgress?.invoke("system_mount", 0.30, finalHash)
        val tmpCert = File(ctx.cacheDir, "qing-direct-$hash8.pem")
        val tmpPh = extractPlaceholderPem(ctx)
        var lineStep = 0
        try {
            tmpCert.writeBytes(pemBytes)
            tmpCert.setReadable(true, false)
            tmpPh?.setReadable(true, false)

            val certPathEsc = tmpCert.absolutePath
            val phPathEsc = tmpPh?.absolutePath.orEmpty()
            val apiLevel = Build.VERSION.SDK_INT

            val script = """
                set -e
                NS_BIN=""
                if [ -x /system/bin/nsenter ]; then
                  NS_BIN="/system/bin/nsenter"
                else
                  for bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
                    if [ -x "${'$'}bb" ] && "${'$'}bb" nsenter --help >/dev/null 2>&1; then
                      NS_BIN="${'$'}bb nsenter"
                      break
                    fi
                  done
                fi
                if [ -z "${'$'}NS_BIN" ]; then
                  echo "ERROR: nsenter not found"
                  exit 11
                fi

                WORKDIR="/data/local/tmp/.qing-direct-${'$'}${'$'}"
                mkdir -p "${'$'}WORKDIR"
                chmod 0700 "${'$'}WORKDIR"
                trap 'rm -rf "${'$'}WORKDIR"' EXIT

                cp "$certPathEsc" "${'$'}WORKDIR/cert.pem"
                chmod 0644 "${'$'}WORKDIR/cert.pem"
                PH_DST=""
                if [ -n "$phPathEsc" ] && [ -f "$phPathEsc" ]; then
                  cp "$phPathEsc" "${'$'}WORKDIR/placeholder.pem"
                  chmod 0644 "${'$'}WORKDIR/placeholder.pem"
                  PH_DST="${'$'}WORKDIR/placeholder.pem"
                fi

                cat <<'__QING_INNER__' > "${'$'}WORKDIR/apply.sh"
                #!/system/bin/sh
                set -e
                APEX_CACERTS="/apex/com.android.conscrypt/cacerts"
                SYSTEM_CACERTS="/system/etc/security/cacerts"
                STAGE_CUR=""

                cleanup_stage() {
                  if [ -n "${'$'}STAGE_CUR" ]; then
                    /system/bin/umount "${'$'}STAGE_CUR" 2>/dev/null || true
                    rmdir "${'$'}STAGE_CUR" 2>/dev/null || true
                    STAGE_CUR=""
                  fi
                }
                trap 'cleanup_stage' EXIT HUP INT TERM

                BOOT_ID=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)
                echo "KERNEL_BOOT_ID=${'$'}BOOT_ID"

                count_files() {
                  local d="${'$'}1" c=0 f
                  [ -d "${'$'}d" ] || { echo 0; return 0; }
                  for f in "${'$'}d"/*; do
                    [ -f "${'$'}f" ] && c=$((c + 1))
                  done
                  echo "${'$'}c"
                }

                is_tmpfs_mounted_on() {
                  local tgt="${'$'}1"
                  [ -r /proc/self/mountinfo ] || return 1
                  awk -v tgt="${'$'}tgt" '
                    {
                      fs = ""
                      for (i = 7; i < NF; i++) {
                        if (${'$'}i == "-") { fs = ${'$'}(i + 1); break }
                      }
                      if (${'$'}5 == tgt) last = fs
                    }
                    END { exit (last == "tmpfs" ? 0 : 1) }
                  ' /proc/self/mountinfo
                }

                find_stock_dir() {
                  local tgt="${'$'}1" cand n
                  if [ "${'$'}tgt" = "${'$'}APEX_CACERTS" ]; then
                    for cand in /apex/com.android.conscrypt@*/cacerts; do
                      [ -d "${'$'}cand" ] || continue
                      n=$(count_files "${'$'}cand")
                      [ "${'$'}n" -ge 10 ] && { echo "${'$'}cand"; return 0; }
                    done
                    if [ -d "${'$'}APEX_CACERTS" ] && ! is_tmpfs_mounted_on "${'$'}APEX_CACERTS"; then
                      n=$(count_files "${'$'}APEX_CACERTS")
                      [ "${'$'}n" -ge 10 ] && { echo "${'$'}APEX_CACERTS"; return 0; }
                    fi
                    if [ -d "${'$'}SYSTEM_CACERTS" ] && ! is_tmpfs_mounted_on "${'$'}SYSTEM_CACERTS"; then
                      n=$(count_files "${'$'}SYSTEM_CACERTS")
                      [ "${'$'}n" -ge 10 ] && { echo "${'$'}SYSTEM_CACERTS"; return 0; }
                    fi
                    return 1
                  fi
                  if [ -d "${'$'}SYSTEM_CACERTS" ] && ! is_tmpfs_mounted_on "${'$'}SYSTEM_CACERTS"; then
                    n=$(count_files "${'$'}SYSTEM_CACERTS")
                    [ "${'$'}n" -ge 10 ] && { echo "${'$'}SYSTEM_CACERTS"; return 0; }
                  fi
                  for cand in /apex/com.android.conscrypt@*/cacerts; do
                    [ -d "${'$'}cand" ] || continue
                    n=$(count_files "${'$'}cand")
                    [ "${'$'}n" -ge 10 ] && { echo "${'$'}cand"; return 0; }
                  done
                  if [ -d "${'$'}SYSTEM_CACERTS" ]; then
                    n=$(count_files "${'$'}SYSTEM_CACERTS")
                    [ "${'$'}n" -ge 10 ] && { echo "${'$'}SYSTEM_CACERTS"; return 0; }
                  fi
                  return 1
                }

                apply_perms_and_ctx() {
                  local dir="${'$'}1" tgt="${'$'}2" stock="${'$'}3" default_ctx ctx=""
                  chown -R 0:0 "${'$'}dir" 2>/dev/null || true
                  chmod 0755 "${'$'}dir" 2>/dev/null || true
                  chmod 0644 "${'$'}dir"/* 2>/dev/null || true
                  [ "$(getenforce 2>/dev/null)" = "Enforcing" ] || return 0
                  case "${'$'}tgt" in
                    "${'$'}APEX_CACERTS") default_ctx="u:object_r:system_security_cacerts_file:s0" ;;
                    *) default_ctx="u:object_r:system_file:s0" ;;
                  esac
                  if [ -n "${'$'}stock" ] && [ -e "${'$'}stock" ]; then
                    ctx=$(ls -Zd "${'$'}stock" 2>/dev/null | awk '{print ${'$'}1}')
                  fi
                  case "${'$'}ctx" in
                    ""|"?"|*:tmpfs:*) ctx="" ;;
                  esac
                  if [ -z "${'$'}ctx" ] && [ -e "${'$'}tgt" ] && ! is_tmpfs_mounted_on "${'$'}tgt"; then
                    ctx=$(ls -Zd "${'$'}tgt" 2>/dev/null | awk '{print ${'$'}1}')
                    case "${'$'}ctx" in
                      ""|"?"|*:tmpfs:*) ctx="" ;;
                    esac
                  fi
                  if [ -n "${'$'}ctx" ]; then
                    chcon -R "${'$'}ctx" "${'$'}dir" 2>/dev/null || chcon -R "${'$'}default_ctx" "${'$'}dir" 2>/dev/null || true
                  else
                    chcon -R "${'$'}default_ctx" "${'$'}dir" 2>/dev/null || true
                  fi
                }

                cert_in_dir() {
                  local cert="${'$'}1" dir="${'$'}2" hash8="${'$'}3" cand
                  [ -d "${'$'}dir" ] || return 1
                  for cand in "${'$'}dir/${'$'}hash8".*; do
                    [ -f "${'$'}cand" ] && cmp -s "${'$'}cert" "${'$'}cand" && return 0
                  done
                  return 1
                }

                next_free_slot() {
                  local dir="${'$'}1" hash8="${'$'}2" slot="${'$'}3"
                  while [ "${'$'}slot" -lt 100 ]; do
                    if [ ! -e "${'$'}dir/${'$'}hash8.${'$'}slot" ]; then
                      echo "${'$'}slot"
                      return 0
                    fi
                    slot=$((slot + 1))
                  done
                  return 1
                }

                place_cert_in_dir() {
                  local cert="${'$'}1" dir="${'$'}2" hash8="${'$'}3" use_offset="${'$'}4" ph="${'$'}5" s ph_s
                  cert_in_dir "${'$'}cert" "${'$'}dir" "${'$'}hash8" && return 0
                  if [ "${'$'}use_offset" = "1" ] && [ -n "${'$'}ph" ] && [ -f "${'$'}ph" ]; then
                    ph_s=$(next_free_slot "${'$'}dir" "${'$'}hash8" 0) || return 1
                    cp "${'$'}ph" "${'$'}dir/${'$'}hash8.${'$'}ph_s" || return 1
                    s=$(next_free_slot "${'$'}dir" "${'$'}hash8" $((ph_s + 1))) || return 1
                    cp "${'$'}cert" "${'$'}dir/${'$'}hash8.${'$'}s" || return 1
                    return 0
                  fi
                  s=$(next_free_slot "${'$'}dir" "${'$'}hash8" 0) || return 1
                  cp "${'$'}cert" "${'$'}dir/${'$'}hash8.${'$'}s" || return 1
                  return 0
                }

                collect_critical_pids() {
                  local p name
                  echo 1
                  for name in zygote zygote64 webview_zygote usap32 usap64 system_server; do
                    for p in $(pidof "${'$'}name" 2>/dev/null); do
                      echo "${'$'}p"
                    done
                  done
                  if /system/bin/ps -A -o PID,NAME >/dev/null 2>&1; then
                    /system/bin/ps -A -o PID,NAME 2>/dev/null | awk '${'$'}1 ~ /^[0-9]+$/ && (${'$'}2 ~ /zygote/ || ${'$'}2 ~ /usap/) { print ${'$'}1 }'
                  fi
                }

                collect_app_pids() {
                  if /system/bin/ps -A -o PID,UID >/dev/null 2>&1; then
                    /system/bin/ps -A -o PID,UID 2>/dev/null | awk '${'$'}1 ~ /^[0-9]+$/ && ${'$'}2 ~ /^[0-9]+$/ && ${'$'}2 >= 10000 { print ${'$'}1 }'
                  fi
                }

                dedup_pids_by_ns() {
                  local pid ns seen=" "
                  for pid in "${'$'}@"; do
                    case "${'$'}pid" in ''|*[!0-9]*) continue ;; esac
                    [ -e "/proc/${'$'}pid/ns/mnt" ] || continue
                    ns=$(readlink "/proc/${'$'}pid/ns/mnt" 2>/dev/null) || ns=""
                    case "${'$'}ns" in
                      mnt:\[*\])
                        case "${'$'}seen" in
                          *" ${'$'}ns "*) continue ;;
                        esac
                        seen="${'$'}seen${'$'}ns "
                        ;;
                    esac
                    echo "${'$'}pid"
                  done
                }

                bind_into_ns() {
                  local stage="${'$'}1" tgt="${'$'}2" pid="${'$'}3"
                  [ -e "/proc/${'$'}pid/ns/mnt" ] || return 1
                  ${'$'}QING_NS_BIN --mount="/proc/${'$'}pid/ns/mnt" -- /system/bin/mount --bind "${'$'}stage" "${'$'}tgt" 2>/dev/null
                }

                TARGETS=""
                USE_OFFSET=0
                if [ "${'$'}QING_API" -ge 34 ] && [ -d "${'$'}APEX_CACERTS" ]; then
                  TARGETS="${'$'}APEX_CACERTS"
                  if [ -d "${'$'}SYSTEM_CACERTS" ]; then
                    TARGETS="${'$'}TARGETS ${'$'}SYSTEM_CACERTS"
                    [ -n "${'$'}QING_PH" ] && [ -f "${'$'}QING_PH" ] && USE_OFFSET=1
                  fi
                else
                  TARGETS="${'$'}SYSTEM_CACERTS"
                fi

                CRIT_PIDS=$(dedup_pids_by_ns $(collect_critical_pids))
                APP_PIDS=$(dedup_pids_by_ns $(collect_app_pids))

                for tgt in ${'$'}TARGETS; do
                  [ -d "${'$'}tgt" ] || continue
                  echo "target: ${'$'}tgt"
                  stock=$(find_stock_dir "${'$'}tgt") || stock=""
                  is_apex_offset=0
                  [ "${'$'}tgt" = "${'$'}APEX_CACERTS" ] && [ "${'$'}USE_OFFSET" = "1" ] && is_apex_offset=1

                  if is_tmpfs_mounted_on "${'$'}tgt"; then
                    echo "mode: in-place tmpfs"
                    place_cert_in_dir "${'$'}QING_CERT" "${'$'}tgt" "${'$'}QING_HASH8" "${'$'}is_apex_offset" "${'$'}QING_PH"
                    apply_perms_and_ctx "${'$'}tgt" "${'$'}tgt" "${'$'}stock"
                    stage=$(mktemp -d /data/local/tmp/.qing-stage.XXXXXX)
                    STAGE_CUR="${'$'}stage"
                    chmod 0700 "${'$'}stage"
                    /system/bin/mount --bind "${'$'}tgt" "${'$'}stage"
                    for pid in ${'$'}CRIT_PIDS ${'$'}APP_PIDS; do
                      [ -d "/proc/${'$'}pid/root${'$'}tgt" ] || continue
                      if [ "/proc/${'$'}pid/root${'$'}tgt" -ef "${'$'}tgt" ]; then
                        continue
                      fi
                      if ! cert_in_dir "${'$'}QING_CERT" "/proc/${'$'}pid/root${'$'}tgt" "${'$'}QING_HASH8"; then
                        bind_into_ns "${'$'}stage" "${'$'}tgt" "${'$'}pid" || true
                      fi
                    done
                    cleanup_stage
                  else
                    echo "mode: new tmpfs bind"
                    if [ -z "${'$'}stock" ]; then
                      echo "ERROR: baseline cacerts not found for ${'$'}tgt"
                      exit 12
                    fi
                    stage=$(mktemp -d /data/local/tmp/.qing-stage.XXXXXX)
                    STAGE_CUR="${'$'}stage"
                    chmod 0700 "${'$'}stage"
                    /system/bin/mount -t tmpfs tmpfs "${'$'}stage"
                    cp -fL "${'$'}stock"/* "${'$'}stage/"
                    base_cnt=$(count_files "${'$'}stage")
                    if [ "${'$'}base_cnt" -lt 10 ]; then
                      cleanup_stage
                      echo "ERROR: baseline cert count too low (${'$'}base_cnt) for ${'$'}tgt"
                      exit 13
                    fi
                    echo "baseline: ${'$'}base_cnt certs from ${'$'}stock"
                    place_cert_in_dir "${'$'}QING_CERT" "${'$'}stage" "${'$'}QING_HASH8" "${'$'}is_apex_offset" "${'$'}QING_PH"
                    apply_perms_and_ctx "${'$'}stage" "${'$'}tgt" "${'$'}stock"
                    /system/bin/mount --bind "${'$'}stage" "${'$'}tgt"
                    for pid in ${'$'}CRIT_PIDS ${'$'}APP_PIDS; do
                      [ -d "/proc/${'$'}pid/root${'$'}tgt" ] || continue
                      if [ "/proc/${'$'}pid/root${'$'}tgt" -ef "${'$'}tgt" ]; then
                        continue
                      fi
                      bind_into_ns "${'$'}stage" "${'$'}tgt" "${'$'}pid" || true
                    done
                    cleanup_stage
                  fi
                done

                # Only record boot_id-scoped session manifest when the module state dir already exists so ctl.sh hot-update keeps direct-installed certs;
                # leave /data/adb untouched when no module is installed so reboot leaves zero disk residue.
                if [ -d "$MODULE_STATE_DIR" ] && [ -n "${'$'}BOOT_ID" ]; then
                  DDIR="$MODULE_DIRECT_SESSION_DIR"
                  OLD_B=""
                  [ -f "${'$'}DDIR/.boot_id" ] && OLD_B=$(cat "${'$'}DDIR/.boot_id" 2>/dev/null || true)
                  if [ "${'$'}OLD_B" != "${'$'}BOOT_ID" ]; then
                    rm -rf "${'$'}DDIR" 2>/dev/null || true
                  fi
                  mkdir -p "${'$'}DDIR" 2>/dev/null || true
                  if [ -d "${'$'}DDIR" ]; then
                    printf '%s\n' "${'$'}BOOT_ID" > "${'$'}DDIR/.boot_id" 2>/dev/null || true
                    if ! cert_in_dir "${'$'}QING_CERT" "${'$'}DDIR" "${'$'}QING_HASH8"; then
                      ds=$(next_free_slot "${'$'}DDIR" "${'$'}QING_HASH8" 0) || ds=""
                      if [ -n "${'$'}ds" ]; then
                        cp -f "${'$'}QING_CERT" "${'$'}DDIR/${'$'}QING_HASH8.${'$'}ds" 2>/dev/null && chmod 0644 "${'$'}DDIR/${'$'}QING_HASH8.${'$'}ds" 2>/dev/null || true
                      fi
                    fi
                  fi
                fi

                echo "verify: namespaces"
                GLOBAL_FAIL=0
                CORE_FAIL=0
                APP_FAIL=0
                for tgt in ${'$'}TARGETS; do
                  [ -d "${'$'}tgt" ] || continue
                  if ! cert_in_dir "${'$'}QING_CERT" "${'$'}tgt" "${'$'}QING_HASH8"; then
                    echo "MISSING_GLOBAL target=${'$'}tgt"
                    GLOBAL_FAIL=$((GLOBAL_FAIL + 1))
                  fi
                  for pid in ${'$'}CRIT_PIDS; do
                    [ -d "/proc/${'$'}pid" ] || continue
                    [ -d "/proc/${'$'}pid/root${'$'}tgt" ] || continue
                    if ! cert_in_dir "${'$'}QING_CERT" "/proc/${'$'}pid/root${'$'}tgt" "${'$'}QING_HASH8"; then
                      echo "MISSING_CORE target=${'$'}tgt pid=${'$'}pid"
                      CORE_FAIL=$((CORE_FAIL + 1))
                    fi
                  done
                  for pid in ${'$'}APP_PIDS; do
                    [ -d "/proc/${'$'}pid" ] || continue
                    [ -d "/proc/${'$'}pid/root${'$'}tgt" ] || continue
                    if ! cert_in_dir "${'$'}QING_CERT" "/proc/${'$'}pid/root${'$'}tgt" "${'$'}QING_HASH8"; then
                      echo "MISSING_APP target=${'$'}tgt pid=${'$'}pid"
                      APP_FAIL=$((APP_FAIL + 1))
                    fi
                  done
                done

                if [ "${'$'}GLOBAL_FAIL" -gt 0 ] || [ "${'$'}CORE_FAIL" -gt 0 ]; then
                  echo "FAIL_VERIFY global=${'$'}GLOBAL_FAIL core=${'$'}CORE_FAIL app=${'$'}APP_FAIL"
                  exit 10
                fi
                if [ "${'$'}APP_FAIL" -gt 0 ]; then
                  echo "PARTIAL_APP_FAIL=${'$'}APP_FAIL"
                  exit 0
                fi
                echo "OK_DIRECT_GLOBAL"
                __QING_INNER__
                chmod 0700 "${'$'}WORKDIR/apply.sh"

                QING_NS_BIN="${'$'}NS_BIN" \
                QING_API="$apiLevel" \
                QING_CERT="${'$'}WORKDIR/cert.pem" \
                QING_PH="${'$'}PH_DST" \
                QING_HASH8="$hash8" \
                ${'$'}NS_BIN -t 1 -m -- /system/bin/sh "${'$'}WORKDIR/apply.sh"
            """.trimIndent()

            val (code, out) = runRootCommandStreaming(script) { rawLine ->
                val clean = rawLine.trim()
                if (clean.isEmpty()) return@runRootCommandStreaming
                lineStep++
                val pct = (0.36 + 0.58 * (1.0 - Math.exp(-lineStep / 6.0))).coerceAtMost(0.95)
                onProgress?.invoke("system_mount", pct, clean)
            }
            val errDetail = out.trim()
            val bootId = Regex("(?m)^KERNEL_BOOT_ID=([^\\r\\n]+)$").find(errDetail)?.groupValues?.getOrNull(1)?.trim().orEmpty()
            return if (code == 0) {
                // 自动清理同 SHA-256 但曾被旧版错写到错误哈希名下的系统副本（如 e2673be5.1）
                cleanupWrongHashSystemCopies(sha256Compact, hash8, tmpPh)
                QingPrefs.recordDirectSystemCert(ctx, sha256Compact, finalHash, bootId)
                val partialMatch = Regex("PARTIAL_APP_FAIL=(\\d+)").find(errDetail)
                val partialAppFail = partialMatch?.groupValues?.getOrNull(1)?.toIntOrNull() ?: 0
                if (partialAppFail > 0) {
                    val msg = QingLocaleHelper.getString(
                        ctx,
                        R.string.cert_msg_system_installed_partial,
                        finalHash,
                        partialAppFail.toString(),
                    )
                    onProgress?.invoke("partial", 1.0, errDetail)
                    mapOf(
                        "ok" to true,
                        "partialAppFail" to partialAppFail,
                        "warning" to true,
                        "message" to msg,
                        "detail" to errDetail,
                    )
                } else {
                    val msg = QingLocaleHelper.getString(ctx, R.string.cert_msg_system_installed, finalHash)
                    onProgress?.invoke("done", 1.0, finalHash)
                    mapOf(
                        "ok" to true,
                        "partialAppFail" to 0,
                        "warning" to false,
                        "message" to msg,
                        "detail" to errDetail,
                    )
                }
            } else {
                val errCode = classifySystemInstallError(code, errDetail)
                onProgress?.invoke("failed", 0.95, errDetail)
                mapOf(
                    "ok" to false,
                    "errorCode" to errCode,
                    "exitCode" to code,
                    "errorDetail" to errDetail,
                    "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_root_install, code, errDetail),
                )
            }
        } finally {
            try {
                tmpCert.delete()
            } catch (_: Exception) {
            }
            try {
                tmpPh?.delete()
            } catch (_: Exception) {
            }
        }
    }

    /**
     * 移除本工具非模块 Root 直装的系统证书（绝不触碰 qing-cert-magisk 模块存储目录）：
     * - 先在全局 pid=1 命名空间读取 <hash8>.* 槽位内容，由 Kotlin 严格比对 SHA-256 指纹；
     * - 仅删除精确匹配的槽位文件，并在 /apex 下无其他同 hash 非占位证书时一并清理占位文件；
     * - 同步清除本机启动会话的直装记录。
     */
    fun removeSystemCertDirect(
        ctx: Context,
        sha256Compact: String,
        hashFileName: String,
        onProgress: ((stage: String, progress: Double, detail: String) -> Unit)? = null,
    ): Map<String, Any> {
        val normSha = sha256Compact.replace(":", "").trim().uppercase(Locale.US)
        val hash8 = hashFileName.trim().substringBefore(".").lowercase(Locale.US)
        if (normSha.length != 64 || !HASH8_REGEX.matches(hash8)) {
            return mapOf(
                "ok" to false,
                "errorCode" to "hot_invalid_hash",
                "errorDetail" to "$hashFileName / $normSha",
                "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_invalid_hash_name),
            )
        }
        onProgress?.invoke("check_root", 0.16, "")
        val rootCheck = checkRootDetailed()
        if (!rootCheck.ok) {
            onProgress?.invoke("failed", 0.16, rootCheck.detail)
            return mapOf(
                "ok" to false,
                "errorCode" to rootCheck.errorCode,
                "errorDetail" to rootCheck.detail,
                "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_no_root_hint),
            )
        }

        onProgress?.invoke("delete_cert", 0.35, hashFileName)
        val tmpPh = extractPlaceholderPem(ctx)
        try {
            val phBytes = tmpPh?.takeIf { it.exists() }?.readBytes()
            val scanScript = """
                NS_BIN=""
                if [ -x /system/bin/nsenter ]; then
                  NS_BIN="/system/bin/nsenter"
                else
                  for bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
                    if [ -x "${'$'}bb" ] && "${'$'}bb" nsenter --help >/dev/null 2>&1; then
                      NS_BIN="${'$'}bb nsenter"
                      break
                    fi
                  done
                fi
                WORKDIR="/data/local/tmp/.qing-scan-${'$'}${'$'}"
                mkdir -p "${'$'}WORKDIR"
                chmod 0700 "${'$'}WORKDIR"
                trap 'rm -rf "${'$'}WORKDIR"' EXIT
                cat <<'__QING_SCAN_EOF__' > "${'$'}WORKDIR/scan.sh"
                #!/system/bin/sh
                echo "KERNEL_BOOT_ID=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)"
                for d in /apex/com.android.conscrypt/cacerts /system/etc/security/cacerts "$MODULE_DIRECT_SESSION_DIR"; do
                  [ -d "${'$'}d" ] || continue
                  for f in "${'$'}d"/$hash8.*; do
                    [ -f "${'$'}f" ] || continue
                    echo "___FILE_BEGIN___:${'$'}f"
                    cat "${'$'}f" 2>/dev/null || true
                    echo ""
                    echo "___FILE_END___"
                  done
                done
                __QING_SCAN_EOF__
                chmod 0700 "${'$'}WORKDIR/scan.sh"
                if [ -n "${'$'}NS_BIN" ]; then
                  ${'$'}NS_BIN -t 1 -m -- /system/bin/sh "${'$'}WORKDIR/scan.sh"
                else
                  /system/bin/sh "${'$'}WORKDIR/scan.sh"
                fi
            """.trimIndent()
            val (_, scanOut) = runRootCommand(scanScript)
            val kernelBootId = Regex("(?m)^KERNEL_BOOT_ID=([^\\r\\n]+)$").find(scanOut)?.groupValues?.getOrNull(1)?.trim().orEmpty()
            val matches = ArrayList<String>()
            val directLedgerMatches = ArrayList<String>()
            val apexPlaceholders = ArrayList<String>()
            var apexOtherRealCount = 0

            var curPath = ""
            val buf = StringBuilder()
            var inBlock = false
            for (rawLine in scanOut.lines()) {
                val line = rawLine.trimEnd('\r')
                if (line.startsWith("___FILE_BEGIN___:")) {
                    curPath = line.removePrefix("___FILE_BEGIN___:").trim()
                    buf.clear()
                    inBlock = true
                    continue
                }
                if (line == "___FILE_END___") {
                    if (inBlock && curPath.isNotEmpty()) {
                        val content = buf.toString().toByteArray()
                        val isLedger = curPath.startsWith("$MODULE_DIRECT_SESSION_DIR/")
                        val isApex = curPath.startsWith("/apex/")
                        val isPlaceholder = phBytes != null && content.trim().contentEquals(phBytes.trim())
                        if (isPlaceholder) {
                            if (isApex) apexPlaceholders.add(curPath)
                        } else {
                            val cert = parsePemCert(content)
                            val cSha = if (cert != null) certSha256(cert).replace(":", "").uppercase(Locale.US) else ""
                            if (cSha == normSha) {
                                if (isLedger) {
                                    directLedgerMatches.add(curPath)
                                } else {
                                    matches.add(curPath)
                                }
                            } else if (isApex && cert != null) {
                                apexOtherRealCount++
                            }
                        }
                    }
                    curPath = ""
                    buf.clear()
                    inBlock = false
                    continue
                }
                if (inBlock) buf.append(line).append('\n')
            }

            if (matches.isEmpty() && directLedgerMatches.isEmpty()) {
                QingPrefs.removeDirectSystemCertRecord(ctx, normSha, kernelBootId)
                onProgress?.invoke("done", 1.0, hashFileName)
                return mapOf(
                    "ok" to true,
                    "removed" to 0,
                    "message" to QingLocaleHelper.getString(ctx, R.string.cert_msg_direct_removed, hashFileName),
                )
            }

            val toDelete = ArrayList<String>(matches)
            if (apexOtherRealCount == 0 && apexPlaceholders.isNotEmpty()) {
                toDelete.addAll(apexPlaceholders)
            }

            val rmLines = buildString {
                for (lp in directLedgerMatches) {
                    append("""rm -f "$lp" 2>/dev/null || true""").append('\n')
                }
                for (p in toDelete) {
                    val bn = p.substringAfterLast("/")
                    val dir = p.substringBeforeLast("/")
                    append(
                        """
                        if [ -f "$p" ]; then
                          if ! rm -f "$p" 2>/dev/null; then
                            if [ "$dir" = "/system/etc/security/cacerts" ] && ! is_tmpfs_mounted_on "$dir"; then
                              mount -o rw,remount /system 2>/dev/null || mount -o rw,remount / 2>/dev/null || true
                              rm -f "$p" && REMOVED=$((REMOVED + 1)) || ERR=1
                            else
                              ERR=1
                            fi
                          else
                            REMOVED=$((REMOVED + 1))
                          fi
                        fi
                        for pid in $(pidof zygote zygote64 webview_zygote usap32 usap64 system_server 2>/dev/null) $(/system/bin/ps -A -o PID,UID 2>/dev/null | awk '${'$'}1 ~ /^[0-9]+$/ && ${'$'}2 >= 10000 { print ${'$'}1 }'); do
                          [ -f "/proc/${'$'}pid/root$dir/$bn" ] && [ ! "/proc/${'$'}pid/root$dir" -ef "$dir" ] && rm -f "/proc/${'$'}pid/root$dir/$bn" 2>/dev/null || true
                        done
                        """.trimIndent()
                    ).append('\n')
                }
            }
            val rmScriptHeader = """
                NS_BIN=""
                if [ -x /system/bin/nsenter ]; then
                  NS_BIN="/system/bin/nsenter"
                else
                  for bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
                    if [ -x "${'$'}bb" ] && "${'$'}bb" nsenter --help >/dev/null 2>&1; then
                      NS_BIN="${'$'}bb nsenter"
                      break
                    fi
                  done
                fi
                WORKDIR="/data/local/tmp/.qing-rm-${'$'}${'$'}"
                mkdir -p "${'$'}WORKDIR"
                chmod 0700 "${'$'}WORKDIR"
                trap 'rm -rf "${'$'}WORKDIR"' EXIT
                cat <<'__QING_RM_EOF__' > "${'$'}WORKDIR/rm.sh"
                #!/system/bin/sh
                is_tmpfs_mounted_on() {
                  local tgt="${'$'}1"
                  [ -r /proc/self/mountinfo ] || return 1
                  awk -v tgt="${'$'}tgt" '
                    {
                      fs = ""
                      for (i = 7; i < NF; i++) {
                        if (${'$'}i == "-") { fs = ${'$'}(i + 1); break }
                      }
                      if (${'$'}5 == tgt) last = fs
                    }
                    END { exit (last == "tmpfs" ? 0 : 1) }
                  ' /proc/self/mountinfo
                }
                REMOVED=0
                ERR=0
            """.trimIndent()
            val rmScriptFooter = """
                echo "REMOVED=${'$'}REMOVED ERR=${'$'}ERR"
                [ "${'$'}ERR" = "0" ] || exit 1
                __QING_RM_EOF__
                chmod 0700 "${'$'}WORKDIR/rm.sh"
                if [ -n "${'$'}NS_BIN" ]; then
                  ${'$'}NS_BIN -t 1 -m -- /system/bin/sh "${'$'}WORKDIR/rm.sh"
                else
                  /system/bin/sh "${'$'}WORKDIR/rm.sh"
                fi
            """.trimIndent()
            val rmScript = "$rmScriptHeader\n$rmLines\n$rmScriptFooter"

            onProgress?.invoke("delete_cert", 0.72, hashFileName)
            val (rmRc, rmOut) = runRootCommand(rmScript)
            return if (rmRc == 0) {
                QingPrefs.removeDirectSystemCertRecord(ctx, normSha, kernelBootId)
                onProgress?.invoke("done", 1.0, hashFileName)
                mapOf(
                    "ok" to true,
                    "removed" to matches.size,
                    "message" to QingLocaleHelper.getString(ctx, R.string.cert_msg_direct_removed, hashFileName),
                    "detail" to rmOut.trim(),
                )
            } else {
                val errDetail = rmOut.trim()
                onProgress?.invoke("failed", 0.92, errDetail)
                mapOf(
                    "ok" to false,
                    "errorCode" to classifyDeleteError(rmRc, errDetail),
                    "exitCode" to rmRc,
                    "errorDetail" to errDetail,
                    "error" to QingLocaleHelper.getString(ctx, R.string.cert_err_delete_failed, errDetail),
                )
            }
        } finally {
            try {
                tmpPh?.delete()
            } catch (_: Exception) {
            }
        }
    }

    /**
     * 清理 /apex 与 /system 中与目标 SHA-256 相同、但哈希文件名错误的旧副本（不影响 canonicalHash8.* 及其他有效证书）。
     * 若待删文件为 /apex/<wrong>.0 且 <wrong>.1 存在，则回填占位文件以保持 Conscrypt 槽位连续。
     */
    private fun cleanupWrongHashSystemCopies(
        expectedSha256Compact: String,
        canonicalHash8: String,
        tmpPh: File?,
    ) {
        val normSha = expectedSha256Compact.replace(":", "").trim().uppercase(Locale.US)
        val normH8 = canonicalHash8.trim().substringBefore(".").lowercase(Locale.US)
        if (normSha.length != 64 || !HASH8_REGEX.matches(normH8)) return
        val phBytes = tmpPh?.takeIf { it.exists() }?.readBytes()
        val scanScript = """
            NS_BIN=""
            if [ -x /system/bin/nsenter ]; then
              NS_BIN="/system/bin/nsenter"
            else
              for bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
                if [ -x "${'$'}bb" ] && "${'$'}bb" nsenter --help >/dev/null 2>&1; then
                  NS_BIN="${'$'}bb nsenter"
                  break
                fi
              done
            fi
            scan_dir() {
              local d="${'$'}1"
              [ -d "${'$'}d" ] || return 0
              for f in "${'$'}d"/*.[0-9] "${'$'}d"/*.[0-9][0-9]; do
                [ -f "${'$'}f" ] || continue
                bn=${'$'}(basename "${'$'}f")
                case "${'$'}bn" in
                  $normH8.*) continue ;;
                esac
                if grep -qiE 'qing|Qing' "${'$'}f" 2>/dev/null; then
                  echo "___WH_BEGIN___:${'$'}f"
                  cat "${'$'}f" 2>/dev/null || true
                  echo ""
                  echo "___WH_END___"
                fi
              done
            }
            if [ -n "${'$'}NS_BIN" ]; then
              ${'$'}NS_BIN -t 1 -m -- /system/bin/sh -c '
                for d in /apex/com.android.conscrypt/cacerts /system/etc/security/cacerts; do
                  [ -d "${'$'}d" ] || continue
                  for f in "${'$'}d"/*.[0-9] "${'$'}d"/*.[0-9][0-9]; do
                    [ -f "${'$'}f" ] || continue
                    bn=${'$'}(basename "${'$'}f")
                    case "${'$'}bn" in
                      '"$normH8"'.*) continue ;;
                    esac
                    if grep -qiE "qing|Qing" "${'$'}f" 2>/dev/null; then
                      echo "___WH_BEGIN___:${'$'}f"
                      cat "${'$'}f" 2>/dev/null || true
                      echo ""
                      echo "___WH_END___"
                    fi
                  done
                done
              ' 2>/dev/null || true
            else
              scan_dir /apex/com.android.conscrypt/cacerts
              scan_dir /system/etc/security/cacerts
            fi
        """.trimIndent()
        val (_, out) = runRootCommand(scanScript)
        if (out.isBlank()) return
        val wrongPaths = ArrayList<String>()
        var curPath = ""
        val buf = StringBuilder()
        var inBlock = false
        for (rawLine in out.lines()) {
            val line = rawLine.trimEnd('\r')
            if (line.startsWith("___WH_BEGIN___:")) {
                curPath = line.removePrefix("___WH_BEGIN___:").trim()
                buf.clear()
                inBlock = true
                continue
            }
            if (line == "___WH_END___") {
                if (inBlock && curPath.isNotEmpty()) {
                    val cert = parsePemCert(buf.toString().toByteArray())
                    if (cert != null && certSha256(cert).replace(":", "").equals(normSha, ignoreCase = true)) {
                        wrongPaths.add(curPath)
                    }
                }
                curPath = ""
                buf.clear()
                inBlock = false
                continue
            }
            if (inBlock) buf.append(line).append('\n')
        }
        if (wrongPaths.isEmpty()) return
        val phPathEsc = tmpPh?.absolutePath.orEmpty()
        val rmBody = buildString {
            for (p in wrongPaths) {
                val bn = p.substringAfterLast("/")
                val dir = p.substringBeforeLast("/")
                val h8 = bn.substringBefore(".").lowercase(Locale.US)
                val isSlot0 = bn.endsWith(".0")
                if (dir == "/apex/com.android.conscrypt/cacerts") {
                    append(
                        """
                        if [ -f "$p" ]; then
                          if [ "${if (isSlot0) "1" else "0"}" = "1" ] && [ -f "$dir/$h8.1" ] && [ -n "$phPathEsc" ] && [ -f "$phPathEsc" ]; then
                            cp -f "$phPathEsc" "$p" 2>/dev/null && chmod 0644 "$p" 2>/dev/null || true
                          else
                            rm -f "$p" 2>/dev/null || true
                          fi
                          if [ -f "$dir/$h8.0" ] && [ ! -f "$dir/$h8.1" ] && [ -n "$phPathEsc" ] && cmp -s "$dir/$h8.0" "$phPathEsc" 2>/dev/null; then
                            rm -f "$dir/$h8.0" 2>/dev/null || true
                          fi
                        fi
                        """.trimIndent()
                    ).append('\n')
                } else {
                    append("""rm -f "$p" 2>/dev/null || true""").append('\n')
                }
            }
        }
        val rmScript = """
            NS_BIN=""
            if [ -x /system/bin/nsenter ]; then
              NS_BIN="/system/bin/nsenter"
            else
              for bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
                if [ -x "${'$'}bb" ] && "${'$'}bb" nsenter --help >/dev/null 2>&1; then
                  NS_BIN="${'$'}bb nsenter"
                  break
                fi
              done
            fi
            WORKDIR="/data/local/tmp/.qing-wh-${'$'}${'$'}"
            mkdir -p "${'$'}WORKDIR" && chmod 0700 "${'$'}WORKDIR"
            trap 'rm -rf "${'$'}WORKDIR"' EXIT
            cat <<'__QING_WH_EOF__' > "${'$'}WORKDIR/wh.sh"
            #!/system/bin/sh
            $rmBody
            __QING_WH_EOF__
            chmod 0700 "${'$'}WORKDIR/wh.sh"
            if [ -n "${'$'}NS_BIN" ]; then
              ${'$'}NS_BIN -t 1 -m -- /system/bin/sh "${'$'}WORKDIR/wh.sh" 2>/dev/null || true
            else
              /system/bin/sh "${'$'}WORKDIR/wh.sh" 2>/dev/null || true
            fi
        """.trimIndent()
        runRootCommand(rmScript)
        if (phBytes != null && phBytes.isEmpty()) return
    }

    private fun ByteArray.trim(): ByteArray {
        var start = 0
        var end = size
        while (start < end && this[start].toInt().toChar().isWhitespace()) start++
        while (end > start && this[end - 1].toInt().toChar().isWhitespace()) end--
        return if (start == 0 && end == size) this else copyOfRange(start, end)
    }

    /**
     * 协同模式：从桌面端常驻管理端口拉取桌面端根 CA 证书并本地计算 SHA-256 与 Android 哈希文件名。
     * 优先请求新版协同专用端点 /qing/collab/cert（不校验 ListenIP），遇到老版桌面端 404 时自动回退 /api/cert/download。
     */
    fun fetchDesktopCertBundle(controlAddr: String): FetchedCert {
        val clean = controlAddr.trim().removePrefix("http://").removePrefix("https://").substringBefore("/")
        if (clean.isEmpty()) {
            throw DesktopCertFetchException("desktop_addr_empty", detail = "Empty desktop control address")
        }
        val candidates = listOf(
            URL("http://$clean/qing/collab/cert?format=pem"),
            URL("http://$clean/api/cert/download?format=pem"),
        )
        var pem: ByteArray? = null
        var lastEx: DesktopCertFetchException? = null
        for ((idx, url) in candidates.withIndex()) {
            try {
                pem = NetworkMonitor.executeLanAwareHttp(url, connectTimeoutMs = 4000, readTimeoutMs = 5000) { conn ->
                    conn.requestMethod = "GET"
                    val code = conn.responseCode
                    if (code !in 200..299) {
                        val errBody = conn.errorStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }?.trim().orEmpty()
                        val detail = "HTTP $code ($clean)" + if (errBody.isNotEmpty()) ": ${errBody.take(180)}" else ""
                        throw DesktopCertFetchException(
                            errorCode = classifyDesktopFetchError(RuntimeException(detail), httpCode = code),
                            httpCode = code,
                            detail = detail,
                        )
                    }
                    conn.inputStream.readBytes()
                }
                break
            } catch (e: DesktopCertFetchException) {
                lastEx = e
                // 仅当新版端点返回 404（老版本桌面端）时回退 /api/cert/download；其余错误直接抛出。
                if (idx == 0 && e.httpCode == 404) {
                    continue
                }
                throw e
            } catch (e: Exception) {
                val detail = "$clean: ${e.message ?: e.javaClass.simpleName}"
                throw DesktopCertFetchException(
                    errorCode = classifyDesktopFetchError(e),
                    detail = detail,
                    cause = e,
                )
            }
        }
        val pemBytes = pem ?: throw (lastEx ?: DesktopCertFetchException("desktop_unreachable", detail = clean))
        val cert = parsePemCert(pemBytes) ?: throw DesktopCertFetchException(
            errorCode = "desktop_invalid_pem",
            detail = "Invalid PEM response from $clean (${pemBytes.size} bytes)",
        )
        val sha = certSha256(cert)
        val shaCompact = sha.replace(":", "").uppercase(Locale.US)
        val hashFile = computeAndroidCertHash(cert)
        val cn = extractCN(cert.subjectX500Principal.name)
        return FetchedCert(
            pemBytes = pemBytes,
            sha256 = sha,
            sha256Compact = shaCompact,
            hashFile = hashFile,
            subjectCN = cn,
        )
    }

    fun fetchDesktopCert(collabAddr: String): ByteArray =
        fetchDesktopCertBundle(collabAddr).pemBytes
}
