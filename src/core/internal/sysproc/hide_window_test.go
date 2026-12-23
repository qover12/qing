package sysproc

import (
	"os/exec"
	"runtime"
	"testing"
)

func TestHideWindow(t *testing.T) {
	// nil 保护
	HideWindow(nil)

	cmd := exec.Command("echo", "ok")
	HideWindow(cmd)
	if runtime.GOOS != "windows" {
		return
	}
	if cmd.SysProcAttr == nil {
		t.Fatal("Windows 下 SysProcAttr 不应为 nil")
	}
	if !cmd.SysProcAttr.HideWindow {
		t.Fatal("HideWindow 应为 true")
	}
	if cmd.SysProcAttr.CreationFlags&0x08000000 == 0 {
		t.Fatalf("CreationFlags 缺少 CREATE_NO_WINDOW: 0x%x", cmd.SysProcAttr.CreationFlags)
	}

	// 再次调用应幂等且保留既有字段
	cmd.SysProcAttr.CmdLine = `cmd.exe /d /s /c "echo hi"`
	cmd.SysProcAttr.CreationFlags |= 0x00000200
	HideWindow(cmd)
	if cmd.SysProcAttr.CmdLine != `cmd.exe /d /s /c "echo hi"` {
		t.Fatalf("HideWindow 不应覆盖 CmdLine: %q", cmd.SysProcAttr.CmdLine)
	}
	if cmd.SysProcAttr.CreationFlags&0x00000200 == 0 || cmd.SysProcAttr.CreationFlags&0x08000000 == 0 {
		t.Fatalf("HideWindow 应按位合并 CreationFlags: 0x%x", cmd.SysProcAttr.CreationFlags)
	}
}
