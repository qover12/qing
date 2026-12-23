//go:build windows

package ai

// 本地命令执行（Windows：默认 cmd.exe，可选 powershell/pwsh）。
//
// 关键工程约束：
//  1. 桌面壳是 windowsgui：必须同时设置 HideWindow + CREATE_NO_WINDOW，否则每次调用都会闪黑框。
//  2. Go 标准库给 cmd /c 传参时会按 Win32 EscapeArg 转义双引号，而 cmd.exe 不认 \"，
//     容易把 `python -c "import ..."` 这类命令破坏掉；此处通过 SysProcAttr.CmdLine 搭配 `/d /s /c "..."` 原样透传。
//  3. 每个命令绑定独立 Windows Job Object（KILL_ON_JOB_CLOSE），超时、取消或命令结束时
//     连带回收孙进程树，避免后台残留孤儿进程；若宿主环境禁止嵌套 Job，则回退 taskkill /T /F。

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"

	"qing/core/internal/sysproc"
)

const shellMaxCaptureBytes = 4 << 20

// lockedLimitedBuffer 并发安全且带上限的输出缓冲，避免超时强杀与输出读取之间产生数据竞争。
type lockedLimitedBuffer struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	max       int
	truncated bool
}

func (b *lockedLimitedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	orig := len(p)
	if b.max > 0 {
		rem := b.max - b.buf.Len()
		if rem <= 0 {
			b.truncated = true
			return orig, nil
		}
		if len(p) > rem {
			p = p[:rem]
			b.truncated = true
		}
	}
	_, _ = b.buf.Write(p)
	return orig, nil
}

func (b *lockedLimitedBuffer) Snapshot() (string, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String(), b.truncated
}

// buildCmdExeLine 构造 `cmd.exe /d /s /c "<command>"` 原始命令行。
// `/d` 禁用注册表 AutoRun，`/s` 保证仅剥离首尾一对引号而保留命令内部的全部引号与符号。
func buildCmdExeLine(command string) string {
	return `cmd.exe /d /s /c "` + command + `"`
}

// encodePowerShellScript 将脚本按 UTF-16LE Base64 编码，供 `-EncodedCommand` 零转义执行。
func encodePowerShellScript(script string) string {
	// 强制标准输出使用无 BOM UTF-8，避免中文 Windows 默认代码页乱码。
	wrapped := "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); " +
		"[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); " +
		script
	u16 := utf16.Encode([]rune(wrapped))
	raw := make([]byte, len(u16)*2)
	for i, v := range u16 {
		raw[i*2] = byte(v)
		raw[i*2+1] = byte(v >> 8)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func resolvePowerShellExe() string {
	if p, err := exec.LookPath("pwsh"); err == nil && p != "" {
		return p
	}
	return "powershell.exe"
}

func shellUTF8Env() []string {
	return append(os.Environ(),
		"PYTHONUTF8=1",
		"PYTHONIOENCODING=utf-8",
		"LANG=C.UTF-8",
		"LC_ALL=C.UTF-8",
		"TERM=dumb",
	)
}

func createShellJob() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, err
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	); err != nil {
		_ = windows.CloseHandle(job)
		return 0, err
	}
	return job, nil
}

func assignPIDToJob(job windows.Handle, pid int) bool {
	if job == 0 || pid <= 0 {
		return false
	}
	hProc, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		return false
	}
	defer func() { _ = windows.CloseHandle(hProc) }()
	return windows.AssignProcessToJobObject(job, hProc) == nil
}

func killProcessTreeFallback(pid int) {
	if pid <= 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	tk := exec.CommandContext(ctx, "taskkill", "/PID", strconv.Itoa(pid), "/T", "/F")
	sysproc.HideWindow(tk)
	_ = tk.Run()
}

func buildWindowsShellCmd(shellKind, command, dir string) (*exec.Cmd, error) {
	kind := strings.ToLower(strings.TrimSpace(shellKind))
	var cmd *exec.Cmd
	switch kind {
	case "", "cmd":
		cmdExe := strings.TrimSpace(os.Getenv("ComSpec"))
		if cmdExe == "" {
			cmdExe = "cmd.exe"
		}
		cmd = exec.Command(cmdExe)
		cmd.SysProcAttr = &syscall.SysProcAttr{
			CmdLine: buildCmdExeLine(command),
		}
	case "powershell", "pwsh":
		psExe := resolvePowerShellExe()
		encoded := encodePowerShellScript(command)
		cmd = exec.Command(psExe, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded)
	default:
		return nil, fmt.Errorf("不支持的 shell 类型 %q（可选：cmd | powershell）", shellKind)
	}
	sysproc.HideWindow(cmd)
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.Env = shellUTF8Env()
	// 显式关闭标准输入，防止等待交互确认的命令在后台永久挂死。
	cmd.Stdin = strings.NewReader("")
	return cmd, nil
}

// ShellTools 返回命令执行工具。workDir 是默认工作目录（命令里可再给 cwd 覆盖）。
func ShellTools(workDir string) []Tool {
	run := func(ctx context.Context, args json.RawMessage) (string, error) {
		var in struct {
			Command    string `json:"command"`
			Cwd        string `json:"cwd"`
			TimeoutSec int    `json:"timeoutSec"`
			Shell      string `json:"shell"`
		}
		if err := json.Unmarshal(args, &in); err != nil {
			return "", err
		}
		if strings.TrimSpace(in.Command) == "" {
			return "", fmt.Errorf("command 不能为空")
		}
		to := in.TimeoutSec
		if to <= 0 {
			to = 60
		}
		if to > 600 {
			to = 600
		}
		cctx, cancel := context.WithTimeout(ctx, time.Duration(to)*time.Second)
		defer cancel()

		dir := strings.TrimSpace(in.Cwd)
		if dir == "" {
			dir = workDir
		}
		cmd, err := buildWindowsShellCmd(in.Shell, in.Command, dir)
		if err != nil {
			return "", err
		}
		buf := &lockedLimitedBuffer{max: shellMaxCaptureBytes}
		cmd.Stdout = buf
		cmd.Stderr = buf

		job, _ := createShellJob()
		jobAssigned := false
		closeJob := func() {
			if job != 0 {
				_ = windows.CloseHandle(job)
				job = 0
			}
		}
		defer closeJob()

		start := time.Now()
		if err := cmd.Start(); err != nil {
			return "", err
		}
		pid := 0
		if cmd.Process != nil {
			pid = cmd.Process.Pid
		}
		if job != 0 && pid > 0 {
			jobAssigned = assignPIDToJob(job, pid)
			if !jobAssigned {
				closeJob()
			}
		}

		waitCh := make(chan error, 1)
		go func() {
			waitCh <- cmd.Wait()
		}()

		var runErr error
		canceled := false
		select {
		case runErr = <-waitCh:
			// 命令自然退出后立即关闭 Job，清理任何遗留的后台孙进程。
			closeJob()
		case <-cctx.Done():
			canceled = true
			if jobAssigned && job != 0 {
				_ = windows.TerminateJobObject(job, 1)
				closeJob()
			} else {
				killProcessTreeFallback(pid)
				if cmd.Process != nil {
					_ = cmd.Process.Kill()
				}
			}
			// 给管道一点收尾时间，防止无限阻塞在被孙进程继承的管道句柄上。
			select {
			case runErr = <-waitCh:
			case <-time.After(3 * time.Second):
				runErr = cctx.Err()
			}
		}
		elapsed := time.Since(start).Milliseconds()

		code := 0
		note := ""
		switch {
		case canceled && errors.Is(cctx.Err(), context.DeadlineExceeded):
			note = fmt.Sprintf("（已超时 %ds 被中止）", to)
			code = -1
		case canceled:
			note = "（已取消）"
			code = -1
		case runErr == nil:
		default:
			var ee *exec.ExitError
			if errors.As(runErr, &ee) {
				code = ee.ExitCode()
			} else {
				return "", runErr
			}
		}
		rawOut, truncated := buf.Snapshot()
		out := strings.ToValidUTF8(rawOut, "\uFFFD")
		if truncated {
			out += "\n…（输出超过 4MB 已截断）"
		}
		head := fmt.Sprintf("退出码 %d · 耗时 %dms%s", code, elapsed, note)
		if strings.TrimSpace(out) == "" {
			return head + "\n（无输出）", nil
		}
		return head + "\n" + out, nil
	}

	return []Tool{{
		Name:        "shell",
		Description: "在本地后台无窗执行一条命令（默认 Windows cmd.exe，可选 shell=\"powershell\" 走无转义 UTF-8 执行）。返回退出码、耗时与合并后的 stdout/stderr。纯编码/JWT/时间戳解析请优先使用 decode_data。",
		Parameters: objSchema(map[string]any{
			"command":    strParam("要执行的命令"),
			"cwd":        strParam("工作目录（可选，默认工作目录）"),
			"timeoutSec": numParam("超时秒数（可选，默认 60，上限 600）"),
			"shell": map[string]any{
				"type":        "string",
				"enum":        []string{"cmd", "powershell"},
				"description": "外壳类型：cmd（默认）或 powershell（优先 pwsh，复杂脚本/多行/引号推荐）",
			},
		}, "command"),
		Mutating: true,
		Scope: func(a json.RawMessage) string {
			var in struct {
				Command string `json:"command"`
			}
			_ = json.Unmarshal(a, &in)
			f := strings.Fields(strings.TrimSpace(in.Command))
			if len(f) == 0 {
				return "shell"
			}
			return f[0]
		},
		Preview: func(a json.RawMessage) string {
			var in struct {
				Command string `json:"command"`
				Cwd     string `json:"cwd"`
				Shell   string `json:"shell"`
			}
			_ = json.Unmarshal(a, &in)
			prefix := "$ "
			if strings.EqualFold(strings.TrimSpace(in.Shell), "powershell") || strings.EqualFold(strings.TrimSpace(in.Shell), "pwsh") {
				prefix = "PS> "
			}
			s := prefix + in.Command
			if strings.TrimSpace(in.Cwd) != "" {
				return "工作目录: " + in.Cwd + "\n" + s
			}
			return s
		},
		Run: run,
		// 元信息（给 UI）：退出码 / 超时——从 Run 的固定格式输出里解析。
		Meta: func(_ json.RawMessage, result string) *ToolMeta { return parseShellMeta(result) },
	}}
}
