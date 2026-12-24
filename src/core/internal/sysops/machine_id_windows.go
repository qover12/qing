//go:build windows

package sysops

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"

	"golang.org/x/sys/windows/registry"
)

// MachineFingerprint 返回当前 Windows 主机 MachineGuid 的 SHA-256 摘要（仅用于检测配置是否跨机拷贝）。
// 读取失败时返回空串，由调用方安全降级，绝不因权限受限误重置持久化标识。
func MachineFingerprint() string {
	k, err := registry.OpenKey(
		registry.LOCAL_MACHINE,
		`SOFTWARE\Microsoft\Cryptography`,
		registry.QUERY_VALUE|registry.WOW64_64KEY,
	)
	if err != nil {
		return ""
	}
	defer k.Close()
	guid, _, err := k.GetStringValue("MachineGuid")
	if err != nil {
		return ""
	}
	norm := strings.ToLower(strings.TrimSpace(guid))
	if norm == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("qing-win-machine:" + norm))
	return hex.EncodeToString(sum[:])
}
