//go:build windows

package main

import (
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	extOpenPipeMaxPayload   = 1 << 20 // 1 MiB 上限，防止异常报文耗尽内存
	extOpenPipeMaxInstances = 16
	extOpenPipeBufSize      = 65536
	pipeRejectRemoteClients = 0x00000008
)

type externalOpenPayload struct {
	Paths []string `json:"paths,omitempty"`
	Focus bool     `json:"focus,omitempty"`
}

var (
	procProcessIdToSessionId = kernel32.NewProc("ProcessIdToSessionId")
	procWaitNamedPipeW       = kernel32.NewProc("WaitNamedPipeW")
)

// parseExternalOpenArgs 从命令行参数中提取外部待打开的文件路径：
// 跳过所有 - / -- 开头的开关参数，转绝对路径并保序去重。
func parseExternalOpenArgs(args []string) []string {
	if len(args) == 0 {
		return nil
	}
	out := make([]string, 0, len(args))
	seen := make(map[string]struct{}, len(args))
	for _, raw := range args {
		s := strings.TrimSpace(raw)
		if s == "" || strings.HasPrefix(s, "-") {
			continue
		}
		if abs, err := filepath.Abs(s); err == nil && abs != "" {
			s = abs
		}
		key := strings.ToLower(s)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, s)
	}
	return out
}

func currentWinSessionID() uint32 {
	pid := windows.GetCurrentProcessId()
	var sid uint32
	r1, _, _ := procProcessIdToSessionId.Call(uintptr(pid), uintptr(unsafe.Pointer(&sid)))
	if r1 == 0 {
		return 0
	}
	return sid
}

// externalOpenPipeName 派生自 activeMutexName 与当前 Windows 登录会话 ID：
// 既隔离不同用户会话，也确保带自定义 activeMutexName 的隔离测试包不串扰正式版。
func externalOpenPipeName() string {
	sum := sha1.Sum([]byte(activeMutexName))
	return fmt.Sprintf(`\\.\pipe\qing-extopen-s%d-%s`, currentWinSessionID(), hex.EncodeToString(sum[:6]))
}

// currentUserMediumSecurityAttributes 构造允许「当前登录用户（含未提权 Medium IL）」
// 跨完整性级别访问的安全描述符，解决主实例以管理员（High IL）运行时，
// 普通资源管理器（Medium IL）「打开方式」拉起的次实例访问互斥体/Named Pipe 被
// ERROR_ACCESS_DENIED 拦截的问题。
func currentUserMediumSecurityAttributes() *windows.SecurityAttributes {
	tok := windows.GetCurrentProcessToken()
	tu, err := tok.GetTokenUser()
	if err != nil || tu == nil || tu.User.Sid == nil {
		return nil
	}
	sidStr := tu.User.Sid.String()
	if sidStr == "" {
		return nil
	}
	// D: SYSTEM / Builtin Administrators / 当前登录用户 SID 全权；
	// S: Medium Mandatory Label (NW = No-Write-Up)，允许 Medium IL 同用户次实例写入。
	sddl := fmt.Sprintf("D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;%s)S:(ML;;NW;;;ME)", sidStr)
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil || sd == nil {
		return nil
	}
	return &windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: sd,
	}
}

// startExternalOpenPipeServer 在首实例拿到单实例互斥体后立刻启动 Named Pipe 监听，
// 接收次实例转发的外部文件路径并回调处理。返回关闭函数。
func startExternalOpenPipeServer(onPaths func([]string)) func() {
	pipeName := externalOpenPipeName()
	var closed atomic.Bool
	done := make(chan struct{})

	go func() {
		defer close(done)
		namePtr, err := windows.UTF16PtrFromString(pipeName)
		if err != nil {
			return
		}
		sa := currentUserMediumSecurityAttributes()
		pipeMode := uint32(windows.PIPE_TYPE_BYTE | windows.PIPE_READMODE_BYTE | windows.PIPE_WAIT | pipeRejectRemoteClients)
		for !closed.Load() {
			h, err := windows.CreateNamedPipe(
				namePtr,
				windows.PIPE_ACCESS_INBOUND,
				pipeMode,
				extOpenPipeMaxInstances,
				4096,
				extOpenPipeBufSize,
				0,
				sa,
			)
			runtime.KeepAlive(sa)
			if (err != nil || h == windows.InvalidHandle) && sa != nil {
				// 极端受限环境（如 Low IL 无法写 Medium 标签）降级为默认安全属性，不阻断监听。
				sa = nil
				h, err = windows.CreateNamedPipe(
					namePtr,
					windows.PIPE_ACCESS_INBOUND,
					pipeMode,
					extOpenPipeMaxInstances,
					4096,
					extOpenPipeBufSize,
					0,
					nil,
				)
			}
			if err != nil || h == windows.InvalidHandle {
				if closed.Load() {
					return
				}
				time.Sleep(100 * time.Millisecond)
				continue
			}

			err = windows.ConnectNamedPipe(h, nil)
			if err != nil && err != windows.ERROR_PIPE_CONNECTED {
				_ = windows.CloseHandle(h)
				if closed.Load() {
					return
				}
				continue
			}
			if closed.Load() {
				_ = windows.DisconnectNamedPipe(h)
				_ = windows.CloseHandle(h)
				return
			}

			raw, readErr := readPipeAll(h, extOpenPipeMaxPayload)
			_ = windows.DisconnectNamedPipe(h)
			_ = windows.CloseHandle(h)
			if readErr != nil || len(raw) == 0 {
				continue
			}
			var payload externalOpenPayload
			if json.Unmarshal(raw, &payload) != nil {
				continue
			}
			paths := parseExternalOpenArgs(payload.Paths)
			if len(paths) > 0 && onPaths != nil {
				onPaths(paths)
			} else if payload.Focus && onPaths != nil {
				onPaths(nil)
			}
		}
	}()

	return func() {
		if !closed.CompareAndSwap(false, true) {
			return
		}
		// 主动发起一次空连接以立即唤醒阻塞在 ConnectNamedPipe 的监听循环。
		if namePtr, err := windows.UTF16PtrFromString(pipeName); err == nil {
			if h, err := windows.CreateFile(
				namePtr,
				windows.GENERIC_WRITE,
				0,
				nil,
				windows.OPEN_EXISTING,
				0,
				0,
			); err == nil && h != windows.InvalidHandle {
				_ = windows.CloseHandle(h)
			}
		}
		select {
		case <-done:
		case <-time.After(1500 * time.Millisecond):
		}
	}
}

func readPipeAll(h windows.Handle, limit int) ([]byte, error) {
	out := make([]byte, 0, 512)
	buf := make([]byte, 4096)
	for {
		var n uint32
		err := windows.ReadFile(h, buf, &n, nil)
		if n > 0 {
			if len(out)+int(n) > limit {
				return nil, io.ErrShortBuffer
			}
			out = append(out, buf[:n]...)
		}
		if err != nil {
			if err == windows.ERROR_BROKEN_PIPE || err == windows.ERROR_HANDLE_EOF || err == syscall.ERROR_BROKEN_PIPE {
				return out, nil
			}
			return out, err
		}
	}
}

// forwardExternalOpenPaths 由次实例调用，将待打开路径通过 Named Pipe 转发给首实例。
// 资源管理器多选文件「打开方式」会并发拉起多个实例，首实例可能刚抢到互斥体但 Pipe 尚在建，
// 故做总预算约 2.5s 的短退避重试。
func forwardExternalOpenPaths(paths []string) bool {
	if len(paths) == 0 {
		return false
	}
	return sendExternalOpenPayload(externalOpenPayload{Paths: paths, Focus: true}, 2500*time.Millisecond)
}

// requestPrimaryWindowFocus 通知首实例自己恢复并置前主窗（绕过 Medium IL → High IL 的 UIPI 限制）。
func requestPrimaryWindowFocus() bool {
	return sendExternalOpenPayload(externalOpenPayload{Focus: true}, 250*time.Millisecond)
}

func sendExternalOpenPayload(payload externalOpenPayload, timeout time.Duration) bool {
	data, err := json.Marshal(payload)
	if err != nil {
		return false
	}
	namePtr, err := windows.UTF16PtrFromString(externalOpenPipeName())
	if err != nil {
		return false
	}

	deadline := time.Now().Add(timeout)
	delay := 40 * time.Millisecond
	for {
		h, openErr := windows.CreateFile(
			namePtr,
			windows.GENERIC_WRITE,
			0,
			nil,
			windows.OPEN_EXISTING,
			0,
			0,
		)
		if openErr == nil && h != windows.InvalidHandle {
			var written uint32
			wErr := windows.WriteFile(h, data, &written, nil)
			_ = windows.FlushFileBuffers(h)
			_ = windows.CloseHandle(h)
			return wErr == nil && int(written) == len(data)
		}
		if time.Now().After(deadline) {
			return false
		}
		if openErr == windows.ERROR_PIPE_BUSY {
			procWaitNamedPipeW.Call(uintptr(unsafe.Pointer(namePtr)), 150)
		} else {
			time.Sleep(delay)
			if delay < 200*time.Millisecond {
				delay += 40 * time.Millisecond
			}
		}
	}
}

// bringMainWindowToFront 供首实例在收到外部文件热启动请求时主动恢复最小化并置前主窗。
func bringMainWindowToFront(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
		procShowWindow.Call(hwnd, swRestore)
	}
	bringToTop(hwnd)
}
