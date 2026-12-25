package com.qing.proxy

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * 监听应用覆盖升级广播：
 * 进程被升级终止后，清理持久化中可能残留的旧抓包状态并主动请求刷新快捷磁贴。
 * 设备重启后的状态校准已由 MainActivity 与 QingTileService 按需完成，无需开机自启权限。
 */
class PackageReplacedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            if (!QingVpnService.running.get()) {
                QingPrefs.setCapturing(context, false)
            }
            QingTileService.requestRefresh(context)
        }
    }
}
