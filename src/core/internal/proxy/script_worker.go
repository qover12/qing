package proxy

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"qing/core/internal/sysproc"
)

//go:embed script_runner.py
var scriptRunnerPy string

const (
	scriptMaxWorkers   = 4
	scriptIdleKeep     = 1
	scriptIdleTTL      = 60 * time.Second
	scriptReapInterval = 15 * time.Second
	scriptLineMaxBytes = 32 << 20 // 32 MiB max single NDJSON line from worker
)

type scriptWireReq struct {
	Method  string      `json:"method,omitempty"`
	URL     string      `json:"url,omitempty"`
	Headers [][2]string `json:"headers,omitempty"`
	BodyB64 string      `json:"bodyB64,omitempty"`
}

type scriptWireResp struct {
	StatusCode int         `json:"statusCode,omitempty"`
	Reason     string      `json:"reason,omitempty"`
	Headers    [][2]string `json:"headers,omitempty"`
	BodyB64    string      `json:"bodyB64,omitempty"`
}

type scriptWorkerReq struct {
	Op         string          `json:"op"` // "request" | "response" | "dryrun" | "check"
	Phase      string          `json:"phase,omitempty"`
	ScriptPath string          `json:"scriptPath,omitempty"`
	Code       string          `json:"code,omitempty"`
	FlowID     string          `json:"flowId,omitempty"`
	Request    *scriptWireReq  `json:"request,omitempty"`
	Response   *scriptWireResp `json:"response,omitempty"`
	Metadata   map[string]any  `json:"metadata,omitempty"`
}

type scriptWireReqOut struct {
	Method      string      `json:"method,omitempty"`
	URL         string      `json:"url,omitempty"`
	Headers     [][2]string `json:"headers,omitempty"`
	BodyChanged bool        `json:"bodyChanged"`
	BodyB64     string      `json:"bodyB64,omitempty"`
}

type scriptWireRespOut struct {
	StatusCode  int         `json:"statusCode,omitempty"`
	Reason      string      `json:"reason,omitempty"`
	Headers     [][2]string `json:"headers,omitempty"`
	BodyChanged bool        `json:"bodyChanged"`
	BodyB64     string      `json:"bodyB64,omitempty"`
}

type scriptWorkerResp struct {
	OK              bool               `json:"ok"`
	Error           string             `json:"error,omitempty"`
	Logs            []string           `json:"logs,omitempty"`
	HasRequest      bool               `json:"hasRequest"`
	HasResponse     bool               `json:"hasResponse"`
	Killed          bool               `json:"killed"`
	Mock            bool               `json:"mock"`
	RequestChanged  bool               `json:"requestChanged"`
	Request         *scriptWireReqOut  `json:"request,omitempty"`
	ResponseChanged bool               `json:"responseChanged"`
	Response        *scriptWireRespOut `json:"response,omitempty"`
	Metadata        map[string]any     `json:"metadata,omitempty"`
	MetadataChanged bool               `json:"metadataChanged"`
	Diagnostics     []ScriptDiagnostic `json:"diagnostics,omitempty"`
}

type scriptHookInfo struct {
	modTime     time.Time
	size        int64
	hasRequest  bool
	hasResponse bool
}

type scriptWorker struct {
	cmd        *exec.Cmd
	stdin      io.WriteCloser
	stdout     *bufio.Reader
	stderr     *bytes.Buffer
	pythonPath string
	lastUsed   time.Time
	dead       bool
	killOnce   sync.Once
}

func (w *scriptWorker) killAndClose() {
	if w == nil {
		return
	}
	w.killOnce.Do(func() {
		w.dead = true
		if w.stdin != nil {
			_ = w.stdin.Close()
		}
		if w.cmd != nil && w.cmd.Process != nil {
			_ = w.cmd.Process.Kill()
		}
		if w.cmd != nil {
			_ = w.cmd.Wait()
		}
	})
}

type scriptWorkerPool struct {
	mu               sync.Mutex
	cond             *sync.Cond
	closed           bool
	active           int
	idle             []*scriptWorker
	lastCustomPython string
	resolvedPython   string
	runnerPath       string
	reaperStarted    bool
	stopReap         chan struct{}
	hooks            map[string]scriptHookInfo
}

func newScriptWorkerPool() *scriptWorkerPool {
	p := &scriptWorkerPool{
		stopReap: make(chan struct{}),
		hooks:    make(map[string]scriptHookInfo),
	}
	p.cond = sync.NewCond(&p.mu)
	return p
}

func (p *scriptWorkerPool) ensureRunnerFileLocked() (string, error) {
	if p.runnerPath != "" {
		if st, err := os.Stat(p.runnerPath); err == nil && !st.IsDir() {
			return p.runnerPath, nil
		}
	}
	sum := sha256.Sum256([]byte(scriptRunnerPy))
	name := "qing-script-runner-" + hex.EncodeToString(sum[:6]) + ".py"
	path := filepath.Join(os.TempDir(), name)
	if st, err := os.Stat(path); err == nil && !st.IsDir() && st.Size() == int64(len(scriptRunnerPy)) {
		p.runnerPath = path
		return path, nil
	}
	tmp, err := os.CreateTemp(os.TempDir(), "qing-script-runner-*.tmp")
	if err != nil {
		return "", err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.WriteString(scriptRunnerPy); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return "", err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return "", err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		// Another process may already have created the same content-addressed file.
		_ = os.Remove(tmpPath)
		if st, serr := os.Stat(path); serr != nil || st.IsDir() {
			return "", err
		}
	}
	p.runnerPath = path
	return path, nil
}

func (p *scriptWorkerPool) resolvePythonLocked(customPython string) (string, error) {
	custom := strings.TrimSpace(customPython)
	if p.resolvedPython != "" && p.lastCustomPython == custom {
		return p.resolvedPython, nil
	}
	// Resolve outside lock? Avoid holding lock during --version subprocess.
	p.mu.Unlock()
	resolved, _, errText := ResolvePython(custom)
	p.mu.Lock()
	if errText != "" && resolved == "" {
		return "", errors.New(errText)
	}
	if resolved == "" {
		return "", fmt.Errorf("未找到可用的 Python 解释器")
	}
	changed := p.resolvedPython != "" && (p.resolvedPython != resolved || p.lastCustomPython != custom)
	p.lastCustomPython = custom
	p.resolvedPython = resolved
	if changed {
		// Recycle all idle workers when interpreter changes.
		stale := p.idle
		p.idle = nil
		go func() {
			for _, w := range stale {
				w.killAndClose()
			}
		}()
	}
	return resolved, nil
}

func (p *scriptWorkerPool) startReaperLocked() {
	if p.reaperStarted {
		return
	}
	p.reaperStarted = true
	go func() {
		ticker := time.NewTicker(scriptReapInterval)
		defer ticker.Stop()
		for {
			select {
			case <-p.stopReap:
				return
			case <-ticker.C:
				p.reapIdle()
			}
		}
	}()
}

func (p *scriptWorkerPool) reapIdle() {
	now := time.Now()
	var kill []*scriptWorker
	p.mu.Lock()
	if len(p.idle) > scriptIdleKeep {
		keep := make([]*scriptWorker, 0, len(p.idle))
		for i, w := range p.idle {
			if i < len(p.idle)-scriptIdleKeep && now.Sub(w.lastUsed) > scriptIdleTTL {
				kill = append(kill, w)
				continue
			}
			keep = append(keep, w)
		}
		p.idle = keep
	}
	p.mu.Unlock()
	for _, w := range kill {
		w.killAndClose()
	}
}

func (p *scriptWorkerPool) spawn(pythonPath, runnerPath string) (*scriptWorker, error) {
	cmd := exec.Command(pythonPath, "-u", runnerPath)
	sysproc.HideWindow(cmd)
	cmd.Env = append(os.Environ(),
		"QING_SCRIPT=1",
		"PYTHONIOENCODING=utf-8",
		"PYTHONUTF8=1",
	)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	errBuf := &bytes.Buffer{}
	cmd.Stderr = &limitedWriter{buf: errBuf, max: 64 << 10}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, err
	}
	return &scriptWorker{
		cmd:        cmd,
		stdin:      stdin,
		stdout:     bufio.NewReaderSize(stdout, 64<<10),
		stderr:     errBuf,
		pythonPath: pythonPath,
		lastUsed:   time.Now(),
	}, nil
}

func (p *scriptWorkerPool) acquire(ctx context.Context, customPython string) (*scriptWorker, error) {
	p.mu.Lock()
	defer p.mu.Unlock()

	if p.closed {
		return nil, errors.New("script worker pool closed")
	}
	pythonPath, err := p.resolvePythonLocked(customPython)
	if err != nil {
		return nil, err
	}
	if p.closed {
		return nil, errors.New("script worker pool closed")
	}

	// Wait for slot or idle worker; respect ctx cancellation.
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			p.mu.Lock()
			p.cond.Broadcast()
			p.mu.Unlock()
		case <-done:
		}
	}()

	for {
		if p.closed {
			return nil, errors.New("script worker pool closed")
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		// Pop matching idle worker (LIFO keeps warmest worker active).
		for len(p.idle) > 0 {
			w := p.idle[len(p.idle)-1]
			p.idle = p.idle[:len(p.idle)-1]
			if w.dead || w.pythonPath != pythonPath {
				go w.killAndClose()
				continue
			}
			p.active++
			return w, nil
		}
		if p.active < scriptMaxWorkers {
			runnerPath, err := p.ensureRunnerFileLocked()
			if err != nil {
				return nil, err
			}
			p.startReaperLocked()
			p.active++
			p.mu.Unlock()
			w, err := p.spawn(pythonPath, runnerPath)
			p.mu.Lock()
			if err != nil {
				p.active--
				p.cond.Signal()
				return nil, err
			}
			return w, nil
		}
		p.cond.Wait()
	}
}

func (p *scriptWorkerPool) release(w *scriptWorker, healthy bool) {
	var kill bool
	p.mu.Lock()
	p.active--
	if !healthy || w == nil || w.dead || p.closed || w.pythonPath != p.resolvedPython || len(p.idle) >= scriptMaxWorkers {
		kill = true
	} else {
		w.lastUsed = time.Now()
		p.idle = append(p.idle, w)
	}
	p.cond.Signal()
	p.mu.Unlock()
	if kill && w != nil {
		w.killAndClose()
	}
}

func readLineLimited(r *bufio.Reader, maxBytes int) ([]byte, error) {
	var out []byte
	for {
		chunk, isPrefix, err := r.ReadLine()
		if len(chunk) > 0 {
			if len(out)+len(chunk) > maxBytes {
				return nil, errors.New("script worker response exceeded size limit")
			}
			out = append(out, chunk...)
		}
		if err != nil {
			return out, err
		}
		if !isPrefix {
			return out, nil
		}
	}
}

func (p *scriptWorkerPool) exec(ctx context.Context, customPython string, req *scriptWorkerReq) (*scriptWorkerResp, error) {
	if req == nil {
		return nil, errors.New("empty script request")
	}
	payload, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	payload = append(payload, '\n')

	w, err := p.acquire(ctx, customPython)
	if err != nil {
		return nil, err
	}

	type ioResult struct {
		line []byte
		err  error
	}
	resCh := make(chan ioResult, 1)
	go func() {
		if _, werr := w.stdin.Write(payload); werr != nil {
			resCh <- ioResult{err: werr}
			return
		}
		line, rerr := readLineLimited(w.stdout, scriptLineMaxBytes)
		resCh <- ioResult{line: line, err: rerr}
	}()

	select {
	case <-ctx.Done():
		w.killAndClose()
		<-resCh
		p.release(w, false)
		return nil, ctx.Err()
	case ioRes := <-resCh:
		if ioRes.err != nil {
			// Wait for the child process to exit before reading stderr so os/exec's
			// stderr copy goroutine cannot race with w.stderr.String().
			w.killAndClose()
			stderrMsg := strings.TrimSpace(w.stderr.String())
			p.release(w, false)
			if stderrMsg != "" {
				return nil, fmt.Errorf("%s", truncateText(stderrMsg, 300))
			}
			return nil, ioRes.err
		}
		var resp scriptWorkerResp
		if err := json.Unmarshal(ioRes.line, &resp); err != nil {
			w.killAndClose()
			p.release(w, false)
			return nil, fmt.Errorf("脚本工作进程返回非法 JSON: %v", err)
		}
		p.release(w, true)
		return &resp, nil
	}
}

func (p *scriptWorkerPool) close() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	idle := p.idle
	p.idle = nil
	if p.reaperStarted {
		close(p.stopReap)
	}
	p.cond.Broadcast()
	p.mu.Unlock()
	for _, w := range idle {
		w.killAndClose()
	}
}

func (p *scriptWorkerPool) recordHookInfo(absPath string, st os.FileInfo, hasReq, hasResp bool) {
	if absPath == "" || st == nil {
		return
	}
	p.mu.Lock()
	p.hooks[absPath] = scriptHookInfo{
		modTime:     st.ModTime(),
		size:        st.Size(),
		hasRequest:  hasReq,
		hasResponse: hasResp,
	}
	p.mu.Unlock()
}

// shouldRunHook returns true if the script is known to implement phase, OR if hook info is unknown/stale.
func (p *scriptWorkerPool) shouldRunHook(absPath, phase string) bool {
	if absPath == "" {
		return true
	}
	p.mu.Lock()
	info, ok := p.hooks[absPath]
	p.mu.Unlock()
	if !ok {
		return true
	}
	st, err := os.Stat(absPath)
	if err != nil {
		return true
	}
	if !st.ModTime().Equal(info.modTime) || st.Size() != info.size {
		p.mu.Lock()
		delete(p.hooks, absPath)
		p.mu.Unlock()
		return true
	}
	if phase == phaseRequest {
		return info.hasRequest
	}
	if phase == phaseResponse {
		return info.hasResponse
	}
	return true
}

func (s *Server) loadScriptPool() *scriptWorkerPool {
	return s.scriptPool.Load()
}

func (s *Server) ensureScriptPool() *scriptWorkerPool {
	s.scriptPoolOnce.Do(func() {
		s.scriptPool.Store(newScriptWorkerPool())
	})
	return s.scriptPool.Load()
}

// CloseScriptWorkers shuts down the persistent Python script worker pool.
func (s *Server) CloseScriptWorkers() {
	if pool := s.scriptPool.Load(); pool != nil {
		pool.close()
	}
}
