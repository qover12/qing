//go:build darwin

package sysops

import (
	"crypto/sha256"
	"encoding/hex"
	"os/exec"
	"strings"
)

// MachineFingerprint 返回当前 macOS 主机 IOPlatformUUID 的 SHA-256 摘要（仅用于检测配置是否跨机拷贝）。
func MachineFingerprint() string {
	out, err := exec.Command("ioreg", "-rd1", "-c", "IOPlatformExpertDevice").Output()
	var uuid string
	if err == nil {
		for _, line := range strings.Split(string(out), "\n") {
			if !strings.Contains(line, "IOPlatformUUID") {
				continue
			}
			idx := strings.LastIndex(line, "=")
			if idx >= 0 {
				uuid = strings.Trim(strings.TrimSpace(line[idx+1:]), `"`)
				break
			}
		}
	}
	norm := strings.ToLower(strings.TrimSpace(uuid))
	if norm == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("qing-darwin-machine:" + norm))
	return hex.EncodeToString(sum[:])
}
