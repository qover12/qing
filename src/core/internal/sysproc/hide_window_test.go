package sysproc

import (
	"os/exec"
	"testing"
)

func TestHideWindowSafeAllPlatforms(t *testing.T) {
	// nil 保护
	HideWindow(nil)

	cmd := exec.Command("echo", "ok")
	HideWindow(cmd)
}
