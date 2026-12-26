package proxy

import (
	"context"
	"encoding/base64"
	"fmt"
	nethttp "net/http"
	"path/filepath"
	"strings"
	"time"
)

// ScriptDryRunSample describes the synthetic or captured HTTP message fed to DryRunScript.
type ScriptDryRunSample struct {
	Method      string      `json:"method,omitempty"`
	URL         string      `json:"url,omitempty"`
	Headers     [][2]string `json:"headers,omitempty"`
	Body        string      `json:"body,omitempty"`
	BodyBase64  string      `json:"bodyBase64,omitempty"`
	StatusCode  int         `json:"statusCode,omitempty"`
	RespHeaders [][2]string `json:"respHeaders,omitempty"`
	RespBody    string      `json:"respBody,omitempty"`
	RespBodyB64 string      `json:"respBodyBase64,omitempty"`
}

// ScriptDryRunRequest configures a dry-run execution of inline code or a script file.
type ScriptDryRunRequest struct {
	RuleID     string             `json:"ruleId,omitempty"`
	RuleName   string             `json:"ruleName,omitempty"`
	Code       string             `json:"code,omitempty"`
	ScriptPath string             `json:"scriptPath,omitempty"`
	Phase      string             `json:"phase,omitempty"` // "request" | "response" | "both"
	Sample     ScriptDryRunSample `json:"sample"`
}

// ScriptDryRunSnapshot captures the before/after state of a request or response in dry-run.
type ScriptDryRunSnapshot struct {
	Method     string      `json:"method,omitempty"`
	URL        string      `json:"url,omitempty"`
	StatusCode int         `json:"statusCode,omitempty"`
	Reason     string      `json:"reason,omitempty"`
	Headers    [][2]string `json:"headers,omitempty"`
	Body       string      `json:"body,omitempty"`
	BodySize   int         `json:"bodySize"`
}

// ScriptDryRunResult holds the structured output of DryRunScript.
type ScriptDryRunResult struct {
	Action     string                `json:"action"` // "modified" | "mock" | "killed" | "noop" | "error"
	DurationMs int64                 `json:"durationMs"`
	Logs       []string              `json:"logs,omitempty"`
	Error      string                `json:"error,omitempty"`
	ReqBefore  *ScriptDryRunSnapshot `json:"reqBefore,omitempty"`
	ReqAfter   *ScriptDryRunSnapshot `json:"reqAfter,omitempty"`
	RespBefore *ScriptDryRunSnapshot `json:"respBefore,omitempty"`
	RespAfter  *ScriptDryRunSnapshot `json:"respAfter,omitempty"`
	Metadata   map[string]any        `json:"metadata,omitempty"`
}

func decodeDryRunBody(plain, b64 string) []byte {
	if strings.TrimSpace(b64) != "" {
		if b, err := base64.StdEncoding.DecodeString(b64); err == nil {
			return b
		}
	}
	if plain != "" {
		return []byte(plain)
	}
	return nil
}

func copyPairs(src [][2]string) [][2]string {
	if len(src) == 0 {
		return nil
	}
	out := make([][2]string, len(src))
	copy(out, src)
	return out
}

// DryRunScript runs inline code or a script file against sample data in the worker pool
// without touching the network. When RuleID is non-empty, a DryRun entry is recorded in ScriptLogHub.
func (s *Server) DryRunScript(req ScriptDryRunRequest) ScriptDryRunResult {
	start := time.Now()
	phase := strings.ToLower(strings.TrimSpace(req.Phase))
	if phase == "" {
		phase = "both"
	}
	if phase != "request" && phase != "response" && phase != "both" {
		return ScriptDryRunResult{
			Action: "error",
			Error:  fmt.Sprintf("不支持的阶段：%s（可用 request / response / both）", req.Phase),
		}
	}

	scriptPath := strings.TrimSpace(req.ScriptPath)
	if scriptPath != "" && !filepath.IsAbs(scriptPath) {
		scriptPath = filepath.Join(filepath.Dir(s.extFilePath()), scriptPath)
	}
	if req.Code == "" && scriptPath == "" {
		return ScriptDryRunResult{
			Action: "error",
			Error:  "脚本代码与脚本路径不能同时为空",
		}
	}

	method := strings.ToUpper(strings.TrimSpace(req.Sample.Method))
	if method == "" {
		method = nethttp.MethodGet
	}
	rawURL := strings.TrimSpace(req.Sample.URL)
	if rawURL == "" {
		rawURL = "https://example.com/api/test"
	}
	reqBody := decodeDryRunBody(req.Sample.Body, req.Sample.BodyBase64)
	reqHeaders := copyPairs(req.Sample.Headers)

	statusCode := req.Sample.StatusCode
	if statusCode <= 0 {
		statusCode = nethttp.StatusOK
	}
	respReason := nethttp.StatusText(statusCode)
	respBody := decodeDryRunBody(req.Sample.RespBody, req.Sample.RespBodyB64)
	respHeaders := copyPairs(req.Sample.RespHeaders)

	reqBefore := &ScriptDryRunSnapshot{
		Method:   method,
		URL:      rawURL,
		Headers:  copyPairs(reqHeaders),
		Body:     decodeContent(reqBody, ""),
		BodySize: len(reqBody),
	}
	var respBefore *ScriptDryRunSnapshot
	if phase == "response" || phase == "both" {
		respBefore = &ScriptDryRunSnapshot{
			StatusCode: statusCode,
			Reason:     respReason,
			Headers:    copyPairs(respHeaders),
			Body:       decodeContent(respBody, ""),
			BodySize:   len(respBody),
		}
	}

	wreq := &scriptWorkerReq{
		Op:         "dryrun",
		Phase:      phase,
		ScriptPath: scriptPath,
		Code:       req.Code,
		FlowID:     "dryrun",
		Request: &scriptWireReq{
			Method:  method,
			URL:     rawURL,
			Headers: reqHeaders,
			BodyB64: base64.StdEncoding.EncodeToString(reqBody),
		},
		Response: &scriptWireResp{
			StatusCode: statusCode,
			Reason:     respReason,
			Headers:    respHeaders,
			BodyB64:    base64.StdEncoding.EncodeToString(respBody),
		},
		Metadata: map[string]any{},
	}

	timeout := s.scriptTimeoutValue()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	wresp, err := s.ensureScriptPool().exec(ctx, s.ExtConfig().ScriptEnv.Python, wreq)
	durMs := time.Since(start).Milliseconds()

	out := ScriptDryRunResult{
		DurationMs: durMs,
		ReqBefore:  reqBefore,
		RespBefore: respBefore,
	}

	if err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			out.Error = fmt.Sprintf("超过 %s 未返回", timeout)
		} else {
			out.Error = err.Error()
		}
		out.Action = "error"
		s.maybeRecordDryRunLog(req, method, rawURL, durMs, out)
		return out
	}

	out.Logs = wresp.Logs
	out.Metadata = wresp.Metadata

	if !wresp.OK {
		out.Action = "error"
		out.Error = wresp.Error
		s.maybeRecordDryRunLog(req, method, rawURL, durMs, out)
		return out
	}

	reqAfter := &ScriptDryRunSnapshot{
		Method:   reqBefore.Method,
		URL:      reqBefore.URL,
		Headers:  copyPairs(reqBefore.Headers),
		Body:     reqBefore.Body,
		BodySize: reqBefore.BodySize,
	}
	if wresp.RequestChanged && wresp.Request != nil {
		reqAfter.Method = wresp.Request.Method
		reqAfter.URL = wresp.Request.URL
		reqAfter.Headers = copyPairs(wresp.Request.Headers)
		if wresp.Request.BodyChanged {
			nb, derr := base64.StdEncoding.DecodeString(wresp.Request.BodyB64)
			if derr == nil {
				reqAfter.Body = decodeContent(nb, "")
				reqAfter.BodySize = len(nb)
			}
		}
	}
	out.ReqAfter = reqAfter

	if wresp.Mock && wresp.Response != nil {
		nb, _ := base64.StdEncoding.DecodeString(wresp.Response.BodyB64)
		reason := wresp.Response.Reason
		if reason == "" {
			reason = nethttp.StatusText(wresp.Response.StatusCode)
		}
		out.RespAfter = &ScriptDryRunSnapshot{
			StatusCode: wresp.Response.StatusCode,
			Reason:     reason,
			Headers:    copyPairs(wresp.Response.Headers),
			Body:       decodeContent(nb, ""),
			BodySize:   len(nb),
		}
	} else if respBefore != nil {
		respAfter := &ScriptDryRunSnapshot{
			StatusCode: respBefore.StatusCode,
			Reason:     respBefore.Reason,
			Headers:    copyPairs(respBefore.Headers),
			Body:       respBefore.Body,
			BodySize:   respBefore.BodySize,
		}
		if wresp.ResponseChanged && wresp.Response != nil {
			respAfter.StatusCode = wresp.Response.StatusCode
			if wresp.Response.Reason != "" {
				respAfter.Reason = wresp.Response.Reason
			} else {
				respAfter.Reason = nethttp.StatusText(wresp.Response.StatusCode)
			}
			respAfter.Headers = copyPairs(wresp.Response.Headers)
			if wresp.Response.BodyChanged {
				nb, derr := base64.StdEncoding.DecodeString(wresp.Response.BodyB64)
				if derr == nil {
					respAfter.Body = decodeContent(nb, "")
					respAfter.BodySize = len(nb)
				}
			}
		}
		out.RespAfter = respAfter
	}

	switch {
	case wresp.Killed:
		out.Action = "killed"
	case wresp.Mock:
		out.Action = "mock"
	case wresp.RequestChanged || wresp.ResponseChanged:
		out.Action = "modified"
	default:
		out.Action = "noop"
	}

	s.maybeRecordDryRunLog(req, method, rawURL, durMs, out)
	return out
}

func (s *Server) maybeRecordDryRunLog(req ScriptDryRunRequest, method, rawURL string, durMs int64, res ScriptDryRunResult) {
	if strings.TrimSpace(req.RuleID) == "" {
		return
	}
	s.recordScriptLog(ScriptLogEntry{
		RuleID:     req.RuleID,
		RuleName:   req.RuleName,
		Script:     req.ScriptPath,
		FlowID:     "dryrun",
		Phase:      "dryrun",
		Method:     method,
		URL:        rawURL,
		DurationMs: durMs,
		Action:     res.Action,
		Logs:       res.Logs,
		Error:      res.Error,
		DryRun:     true,
	})
}
