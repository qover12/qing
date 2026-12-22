//go:build darwin

package main

import "strings"

const (
	savePanelExpandedKey1 = "NSNavPanelExpandedStateForSaveMode"
	savePanelExpandedKey2 = "NSNavPanelExpandedStateForSaveMode2"
)

// macDefaultsStore 抽象 NSUserDefaults 的最小读写接口，便于单测注入假实现。
type macDefaultsStore interface {
	Has(key string) bool
	SetBool(key string, value bool)
	Sync()
}

// seedSavePanelExpandedDefaults 在 .app 首次启动且用户/系统全局均未设置过保存弹窗
// 展开态偏好时，持久化写入展开态默认值。
//
// 为什么不用 registerDefaults:：
// 现代 macOS 的 NSSavePanel 运行在独立 XPC 进程（openAndSavePanelService）中，
// 无法读取宿主进程内存级的 NSRegistrationDomain；只有持久化到应用域 plist
// 的键值才会生效（本机 macOS 实测：registerDefaults 为 370×204 折叠态，
// setBool:YES forKey: 在独立与 Sheet 模式下均为 880×448 展开态）。
//
// 为什么同时检查两个键且任一已存在就跳过：
// 通过 standardUserDefaults.objectForKey: 检查可覆盖应用域与 NSGlobalDomain；
// 若用户或系统全局曾显式设置过任意一个键（例如手动折叠后 macOS 写入 false），
// 不覆盖用户偏好。
//
// 为什么跳过空 bundleID：
// 非 .app 裸二进制或 go test 没有 CFBundleIdentifier，ViewBridge 会回退到公共域，
// 写入 standardUserDefaults 既无法让裸二进制展开又会污染 ~/Library/Preferences/。
func seedSavePanelExpandedDefaults(bundleID string, store macDefaultsStore) bool {
	if strings.TrimSpace(bundleID) == "" || store == nil {
		return false
	}
	if store.Has(savePanelExpandedKey1) || store.Has(savePanelExpandedKey2) {
		return false
	}
	store.SetBool(savePanelExpandedKey1, true)
	store.SetBool(savePanelExpandedKey2, true)
	store.Sync()
	return true
}
