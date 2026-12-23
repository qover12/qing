//go:build windows

package sysproc

import (
	"os/exec"
	"syscall"
)

// winCreateNoWindow 对应 Win32 CREATE_NO_WINDOW，防止 windowsgui 进程拉起控制台子进程时闪出黑框。
const winCreateNoWindow uint32 = 0x08000000

// HideWindow 为 Windows 子进程配置无窗静默启动（HideWindow + CREATE_NO_WINDOW）。
// 若调用方已预先设置 SysProcAttr（例如 CmdLine 或其他 CreationFlags），则原地合并而不覆盖。
func HideWindow(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= winCreateNoWindow
}
