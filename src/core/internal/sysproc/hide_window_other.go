//go:build !windows

package sysproc

import "os/exec"

// HideWindow 在非 Windows 平台为空操作，保持跨平台调用方一致。
func HideWindow(cmd *exec.Cmd) {}
