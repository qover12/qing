package proxy

import (
	"context"
	"strings"
	"time"
)

const scriptCheckTimeout = 2 * time.Second

// ScriptDiagnostic describes a single syntax or Qing semantic diagnostic for a Python script.
type ScriptDiagnostic struct {
	Code     string            `json:"code"`
	Severity string            `json:"severity"`
	Line     int               `json:"line"`
	Col      int               `json:"col"`
	EndLine  int               `json:"endLine"`
	EndCol   int               `json:"endCol"`
	Message  string            `json:"message"`
	Params   map[string]string `json:"params,omitempty"`
}

// ScriptCheckRequest configures a read-only static check of Python script source code.
type ScriptCheckRequest struct {
	Code  string `json:"code"`
	Phase string `json:"phase"` // "" | "both" | "request" | "response"
}

// ScriptCheckResult holds the response returned by CheckScript and POST /api/script/check.
type ScriptCheckResult struct {
	OK              bool               `json:"ok"`
	PythonAvailable bool               `json:"pythonAvailable"`
	Diagnostics     []ScriptDiagnostic `json:"diagnostics"`
}

func normalizeScriptDiagnostic(d ScriptDiagnostic) ScriptDiagnostic {
	if d.Line < 1 {
		d.Line = 1
	}
	if d.Col < 1 {
		d.Col = 1
	}
	if d.EndLine < d.Line {
		d.EndLine = d.Line
	}
	if d.EndLine == d.Line && d.EndCol < d.Col {
		d.EndCol = d.Col
	}
	if d.EndCol < 1 {
		d.EndCol = 1
	}
	return d
}

// CheckScript performs read-only AST syntax and Qing semantic diagnostics on Python source code
// using the persistent script worker pool. It never compiles, executes, evaluates, or imports user code.
// When Python is unavailable or fails to start, it returns OK=true with PythonAvailable=false.
func (s *Server) CheckScript(req ScriptCheckRequest) ScriptCheckResult {
	phase := strings.ToLower(strings.TrimSpace(req.Phase))
	switch phase {
	case "request", "response", "both":
	default:
		phase = ""
	}

	wreq := &scriptWorkerReq{
		Op:    "check",
		Phase: phase,
		Code:  req.Code,
	}

	ctx, cancel := context.WithTimeout(context.Background(), scriptCheckTimeout)
	defer cancel()

	wresp, err := s.ensureScriptPool().exec(ctx, s.ExtConfig().ScriptEnv.Python, wreq)
	if err != nil || wresp == nil {
		return ScriptCheckResult{
			OK:              true,
			PythonAvailable: false,
			Diagnostics:     []ScriptDiagnostic{},
		}
	}

	if !wresp.OK {
		return ScriptCheckResult{
			OK:              true,
			PythonAvailable: true,
			Diagnostics:     []ScriptDiagnostic{},
		}
	}

	diags := make([]ScriptDiagnostic, len(wresp.Diagnostics))
	for i, d := range wresp.Diagnostics {
		diags[i] = normalizeScriptDiagnostic(d)
	}
	return ScriptCheckResult{
		OK:              true,
		PythonAvailable: true,
		Diagnostics:     diags,
	}
}
