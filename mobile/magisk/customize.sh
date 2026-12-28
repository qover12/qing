#!/system/bin/sh
# ============================================================================
# customize.sh —— 安装时执行
#
#   1. 检查环境（Android 8–17 / root 框架 / APEX 是否存在）
#   2. 建数据目录，把模块内置证书拷进 /data/adb/cacerts-store/certs
#   3. 按 Android 版本分支处理证书路径（Android 14+ 仅走 APEX；8–13 写入 system 目录）
#   4. 从旧版模块迁移用户证书
# ============================================================================
SKIPUNZIP=0

ui_print "╔══════════════════════════════════════╗"
ui_print "║     Qing Cert · Flutter Ready        ║"
ui_print "╚══════════════════════════════════════╝"
ui_print ""

API=$(getprop ro.build.version.sdk 2>/dev/null)
[ -z "$API" ] && API=0
ANDROID=$(getprop ro.build.version.release 2>/dev/null)
ui_print "- Android $ANDROID (API $API)"

if [ "$API" -lt 26 ]; then
    abort "! 需要 Android 8.0 (API 26) 及以上"
fi

if [ -n "${KSU:-}" ]; then
    if [ -d /data/adb/ksu/plugin_state/finasu ] || [ -d /data/adb/ksu/plugin_locks/finasu ] || [ -f /data/adb/ksu/mount_mode ] || [ -f /data/adb/ksu/mount_runtime ]; then
        ROOT_NAME="FinaSU"
    else
        ROOT_NAME="KernelSU / SukiSU / KSUN"
    fi
elif [ -n "${APATCH:-}" ]; then
    ROOT_NAME="APatch / FolkPatch"
elif [ -n "${MAGISK_VER:-}" ]; then
    ROOT_NAME="Magisk"
else
    _su_v=$(su -v 2>/dev/null || true)
    case "$_su_v" in
        *[Ff]ina[Ss][Uu]*) ROOT_NAME="FinaSU" ;;
        *[Ss]uki[Ss][Uu]*) ROOT_NAME="SukiSU" ;;
        *KSUN*|*[Kk]ernel[Ss][Uu]-[Nn]ext*|*[Kk][Ss][Uu][Nn]ext*) ROOT_NAME="KernelSU-Next" ;;
        *[Kk]ernel[Ss][Uu]*|*KSU*|*MKSU*|*RKSU*)
            if [ -d /data/adb/ksu/plugin_state/finasu ] || [ -d /data/adb/ksu/plugin_locks/finasu ] || [ -f /data/adb/ksu/mount_mode ] || [ -f /data/adb/ksu/mount_runtime ]; then
                ROOT_NAME="FinaSU"
            else
                ROOT_NAME="KernelSU / SukiSU"
            fi
            ;;
        *[Ff]olk[Pp]atch*) ROOT_NAME="FolkPatch" ;;
        *[Aa][Pp]atch*|*[Kk]ernel[Pp]atch*) ROOT_NAME="APatch" ;;
        *[Mm]agisk*|*[Kk]itsune*|*[Dd]elta*|*[Aa]lpha*) ROOT_NAME="Magisk" ;;
        *)
            if [ -d /data/adb/ksu/plugin_state/finasu ] || [ -d /data/adb/ksu/plugin_locks/finasu ] || [ -f /data/adb/ksu/mount_mode ] || [ -f /data/adb/ksu/mount_runtime ]; then
                ROOT_NAME="FinaSU"
            elif [ -x /data/adb/ksud ] || [ -x /data/adb/ksu/bin/ksud ] || [ -d /data/adb/ksu ]; then
                ROOT_NAME="KernelSU / SukiSU"
            elif [ -x /data/adb/apd ] || [ -x /data/adb/ap/bin/apd ] || [ -d /data/adb/ap ]; then
                ROOT_NAME="APatch"
            elif command -v magisk >/dev/null 2>&1 || [ -x /sbin/magisk ] || [ -x /debug_ramdisk/magisk ] || [ -x /system/bin/magisk ] || [ -d /data/adb/magisk ]; then
                ROOT_NAME="Magisk"
            else
                ROOT_NAME="未知"
            fi
            ;;
    esac
fi
ui_print "- Root 管理器: $ROOT_NAME"

if [ "$API" -ge 34 ]; then
    ui_print "- 注入路径: /apex/com.android.conscrypt/cacerts (.1) + /system/etc/security/cacerts (.0) 槽位错位双路径 (Android 14–17)"
    if [ ! -d /apex/com.android.conscrypt/cacerts ]; then
        ui_print "! 警告：当前安装环境未见到 APEX cacerts 目录，开机后将自动重试"
    fi
else
    ui_print "- 注入路径: /system/etc/security/cacerts (Android 8–13)"
fi

ui_print ""
ui_print "- 设置权限..."
set_perm "$MODPATH/post-fs-data.sh" 0 0 0755
set_perm "$MODPATH/service.sh" 0 0 0755
set_perm "$MODPATH/action.sh" 0 0 0755
set_perm "$MODPATH/uninstall.sh" 0 0 0755
set_perm_recursive "$MODPATH/bin" 0 0 0755 0755
set_perm "$MODPATH/bin/slot-placeholder.pem" 0 0 0644

DATA_DIR=/data/adb/cacerts-store
mkdir -p "$DATA_DIR/certs" 2>/dev/null
mkdir -p "$DATA_DIR/state" 2>/dev/null
set_perm_recursive "$DATA_DIR" 0 0 0755 0644
ui_print "- 数据目录: $DATA_DIR"

n_ok=0
n_bad=0
for f in "$MODPATH/builtin-certs"/*; do
    [ -f "$f" ] || continue
    name="${f##*/}"
    if ! head -c 64 "$f" 2>/dev/null | grep -q -- "-----BEGIN CERTIFICATE-----"; then
        n_bad=$((n_bad + 1))
        ui_print "! 跳过非 PEM 文件: $name（请转成 PEM 后再放入 $DATA_DIR/certs）"
        continue
    fi
    if ! echo "$name" | grep -Eq '^[0-9a-f]{8}\.[0-9]{1,2}$'; then
        ui_print "! 文件名不合规: $name（必须 <8位hash>.0，可用 openssl x509 -subject_hash_old 计算）"
        continue
    fi
    cp -f "$f" "$DATA_DIR/certs/$name" || abort "! 无法保存内置证书: $name"
    n_ok=$((n_ok + 1))
done
ui_print "- 内置证书: 导入 $n_ok 张，跳过 $n_bad 张"

# 兼容早期版本路径迁移
for f in /data/adb/modules/qing-cert-magisk/certs/*; do
    [ -f "$f" ] || continue
    head -c 64 "$f" 2>/dev/null | grep -q -- "-----BEGIN CERTIFICATE-----" || continue
    [ -e "$DATA_DIR/certs/${f##*/}" ] && continue
    cp -f "$f" "$DATA_DIR/certs/${f##*/}" || abort "! 无法迁移证书: ${f##*/}"
done

# 统一由 post-fs-data 阶段无痕挂载（清理任何旧版残留 $MODPATH/system 目录）
MODDIR="$MODPATH"
. "$MODPATH/bin/lib.sh"
if sync_mod_system_dir; then
    if [ "$API" -ge 34 ]; then
        ui_print "- Android 14+ 由 post-fs-data 早期槽位错位挂载双路径（兼顾 WebView/浏览器与新老 Flutter）"
    else
        ui_print "- Android 8–13 由 post-fs-data 统一 tmpfs 挂载 /system/etc/security/cacerts（避免双挂载冲突）"
    fi
fi
set_perm_recursive "$DATA_DIR" 0 0 0755 0644

ui_print "- 清理安装包残留..."
rm -rf "$MODPATH/META-INF" 2>/dev/null

ui_print ""
ui_print "✓ 安装完成，重启手机后生效"
ui_print ""
ui_print "  提示："
ui_print "    - 抓 Flutter 需配合 Clash TUN 代理并关闭系统「私人 DNS」"
ui_print "    - 已打开的 App 请强停重开以读取新信任库"
ui_print "    - 卸载后请重启，以清除本次开机的证书挂载"
ui_print ""
