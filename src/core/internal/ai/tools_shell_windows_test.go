//go:build windows

package ai

import "testing"

func TestBuildWindowsShellCmdNoWindowFlags(t *testing.T) {
	dir := t.TempDir()
	cmdObj, err := buildWindowsShellCmd("cmd", "echo ok", dir)
	if err != nil {
		t.Fatalf("buildWindowsShellCmd: %v", err)
	}
	if cmdObj.SysProcAttr == nil || !cmdObj.SysProcAttr.HideWindow || cmdObj.SysProcAttr.CreationFlags&0x08000000 == 0 {
		t.Fatalf("Windows shell 缺少无窗标志: %+v", cmdObj.SysProcAttr)
	}
}
