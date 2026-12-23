//go:build darwin

package main

import (
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"
)

const extOpenSocketMaxPayload = 1 << 20

type externalOpenPayload struct {
	Paths []string `json:"paths"`
}

// parseExternalOpenArgs 从命令行参数中提取外部待打开的文件路径，
// 跳过所有开关参数与 macOS LaunchServices 注入的 -psn_* 参数。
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
		if _, dup := seen[s]; dup {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

func defaultExternalOpenSocketPath() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return filepath.Join(os.TempDir(), "qing-open.sock")
	}
	dir := filepath.Join(home, "Library", "Application Support", "qing")
	_ = os.MkdirAll(dir, 0o700)
	return filepath.Join(dir, "qing-open.sock")
}

// startExternalOpenSocketServer 启动首实例的本地 Unix Domain Socket 监听，
// 接收 CLI 次实例转发的外部文件路径并回调处理。
func startExternalOpenSocketServer(sockPath string, onPaths func([]string)) func() {
	if strings.TrimSpace(sockPath) == "" {
		return func() {}
	}
	_ = os.Remove(sockPath)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return func() {}
	}
	_ = os.Chmod(sockPath, 0o600)

	var closed atomic.Bool
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			conn, aErr := ln.Accept()
			if aErr != nil {
				if closed.Load() {
					return
				}
				return
			}
			go func(c net.Conn) {
				defer func() { _ = c.Close() }()
				_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
				raw, rErr := io.ReadAll(io.LimitReader(c, extOpenSocketMaxPayload))
				if rErr != nil || len(raw) == 0 {
					return
				}
				var payload externalOpenPayload
				if json.Unmarshal(raw, &payload) != nil || len(payload.Paths) == 0 {
					return
				}
				paths := parseExternalOpenArgs(payload.Paths)
				if len(paths) > 0 && onPaths != nil {
					onPaths(paths)
				}
			}(conn)
		}
	}()

	return func() {
		if !closed.CompareAndSwap(false, true) {
			return
		}
		_ = ln.Close()
		_ = os.Remove(sockPath)
		select {
		case <-done:
		case <-time.After(1500 * time.Millisecond):
		}
	}
}

// forwardExternalOpenPaths 由 CLI 次实例调用，将文件路径通过 Unix Socket 转发给首实例。
func forwardExternalOpenPaths(sockPath string, paths []string) bool {
	if strings.TrimSpace(sockPath) == "" || len(paths) == 0 {
		return false
	}
	data, err := json.Marshal(externalOpenPayload{Paths: paths})
	if err != nil {
		return false
	}
	deadline := time.Now().Add(2000 * time.Millisecond)
	delay := 40 * time.Millisecond
	for {
		conn, dErr := net.DialTimeout("unix", sockPath, 300*time.Millisecond)
		if dErr == nil {
			_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
			n, wErr := conn.Write(data)
			_ = conn.Close()
			return wErr == nil && n == len(data)
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(delay)
		if delay < 200*time.Millisecond {
			delay += 40 * time.Millisecond
		}
	}
}
