//go:build !windows && !darwin

package sysops

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"strings"
)

// MachineFingerprint 返回当前 Linux/Unix 主机 machine-id 的 SHA-256 摘要（仅用于检测配置是否跨机拷贝）。
// 在 Android 等无 /etc/machine-id 环境下返回空串，由调用方安全降级。
func MachineFingerprint() string {
	for _, p := range []string{"/etc/machine-id", "/var/lib/dbus/machine-id"} {
		b, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		norm := strings.ToLower(strings.TrimSpace(string(b)))
		if norm != "" {
			sum := sha256.Sum256([]byte("qing-unix-machine:" + norm))
			return hex.EncodeToString(sum[:])
		}
	}
	return ""
}
