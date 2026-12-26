package proxy

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	directUpstreamMaxConc = 64
	directUpstreamTimeout = 15 * time.Second
	directErrMaxRunes     = 120
)

var defaultDirectUpSem = make(chan struct{}, directUpstreamMaxConc)

func (s *Server) acquireDirectUpSem() (func(), bool) {
	sem := s.directUpSem
	if sem == nil {
		sem = defaultDirectUpSem
	}
	select {
	case sem <- struct{}{}:
		return func() { <-sem }, true
	default:
		return nil, false
	}
}

// matchDirectResponseRule 查找首条命中当前请求且开启「直接响应（秒回）」的替换响应规则。
// 若过滤表达式依赖上游响应字段（如状态码、响应头或响应 Content-Type），则跳过直出，
// 让请求自然退回等上游返回后再按正常响应阶段匹配。
func (s *Server) matchDirectResponseRule(f *Flow) *Rule {
	if f == nil || f.Hidden {
		return nil
	}
	s.ensureOrigin(f)
	for _, r := range s.rulesForFlow(f) {
		if !r.Enabled || r.Kind != "response" || r.Type != typeReplaceResponse || !r.DirectResponse {
			continue
		}
		if strings.TrimSpace(r.Filter) != "" && filterNeedsResponse(r.Filter) {
			continue
		}
		if matchFlowFilterOrPattern(r.Filter, r.Method, r.URLPattern, r.MatchType, r.WildcardEnabled, f, phaseRequest) {
			return r
		}
	}
	return nil
}

// inferDirectContentType 在未显式启用响应头时，根据正文类型与内容推断合理的 Content-Type。
func inferDirectContentType(body []byte, bodyType, bodyValue string) string {
	switch normBodyType(bodyType) {
	case bodyTypeEmpty:
		return ""
	case bodyTypeDynamic:
		return "application/json; charset=utf-8"
	case bodyTypeFile:
		if ext := filepath.Ext(strings.TrimSpace(bodyValue)); ext != "" {
			if ct := mime.TypeByExtension(ext); ct != "" {
				return ct
			}
		}
		if len(body) == 0 {
			return ""
		}
		return http.DetectContentType(body)
	}
	if len(body) == 0 {
		return ""
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) > 0 && (trimmed[0] == '{' || trimmed[0] == '[') && json.Valid(trimmed) {
		return "application/json; charset=utf-8"
	}
	low := bytes.ToLower(trimmed)
	if bytes.HasPrefix(low, []byte("<!doctype html")) || bytes.HasPrefix(low, []byte("<html")) {
		return "text/html; charset=utf-8"
	}
	if bytes.HasPrefix(low, []byte("<?xml")) {
		return "application/xml; charset=utf-8"
	}
	if utf8.Valid(body) {
		return "text/plain; charset=utf-8"
	}
	return http.DetectContentType(body)
}

func respCodeAllowsBody(code int) bool {
	return code != http.StatusNoContent && code != http.StatusNotModified && !(code >= 100 && code < 200)
}

// buildDirectResponse 在请求阶段合成基础响应并按序叠加替换响应、修改响应、响应断点与响应脚本。
// 返回 false 表示响应断点选择了中止，调用方应断开连接并发布中止态。
func (s *Server) buildDirectResponse(f *Flow, trigger *Rule) (*http.Response, []byte, bool) {
	resp := &http.Response{
		Proto:      "HTTP/1.1",
		ProtoMajor: 1,
		ProtoMinor: 1,
		StatusCode: http.StatusOK,
		Status:     "200 OK",
		Header:     make(http.Header, 4),
	}
	var bodyBytes []byte
	f.StatusCode = http.StatusOK
	f.StatusText = "OK"

	rules := s.rulesForFlow(f)
	anyHeadersOn := false
	lastBodyType := ""
	lastBodyValue := ""
	var replaceHits []*Rule
	for _, r := range rules {
		if !r.Enabled || r.Kind != "response" || r.Type != typeReplaceResponse {
			continue
		}
		if strings.TrimSpace(r.Filter) != "" && filterNeedsResponse(r.Filter) {
			continue
		}
		if !matchFlowFilterOrPattern(r.Filter, r.Method, r.URLPattern, r.MatchType, r.WildcardEnabled, f, phaseRequest) {
			continue
		}
		applyReplaceResponse(f, resp, &bodyBytes, r)
		if rulePartOn(r.HeadersOn, r.HeadersValue) {
			anyHeadersOn = true
		}
		if rulePartOn(r.BodyOn, r.BodyValue) {
			lastBodyType = r.BodyType
			lastBodyValue = r.BodyValue
		}
		f.markInterceptor("rewrite", r.ID, interceptorNameFallback(r.Name, r.Filter, r.URLPattern), HitDirResponse)
		replaceHits = append(replaceHits, r)
	}

	// 用户未显式启用响应头时自动推断 Content-Type；若已启用响应头（哪怕留空清空全部头）则严格尊重配置。
	if !anyHeadersOn && resp.Header.Get("Content-Type") == "" {
		if ct := inferDirectContentType(bodyBytes, lastBodyType, lastBodyValue); ct != "" {
			resp.Header.Set("Content-Type", ct)
		}
	}

	f.StatusCode = resp.StatusCode
	f.StatusText = cleanStatusText(resp.StatusCode, resp.Status)
	f.RespHeaders = headersToSlice(resp.Header)
	f.RespContentType = resp.Header.Get("Content-Type")
	f.RespBody = string(bodyBytes)

	// 叠加修改响应与旧版单目标响应规则（跳过 replaceResponse，避免重复执行）。
	headersChanged := s.rewriteResponsePhase(f, resp, &bodyBytes) > 0
	for _, r := range rules {
		if !r.Enabled || r.Kind != "response" || r.Type != "" || !ruleMatches(r, f) {
			continue
		}
		switch r.Target {
		case "header":
			applyHeaderRule(resp.Header, r)
			headersChanged = true
		case "body":
			nb := applyBodyRule(string(bodyBytes), r)
			bodyBytes = []byte(nb)
			f.RespBody = nb
		case "status":
			if r.Op == "set" || r.Op == "replace" {
				if code, err := strconv.Atoi(strings.TrimSpace(r.Value)); err == nil && code >= 100 && code <= 599 {
					resp.StatusCode = code
					resp.Status = fmt.Sprintf("%d %s", code, http.StatusText(code))
					f.StatusCode = code
					f.StatusText = cleanStatusText(code, resp.Status)
				}
			}
		}
		f.markInterceptor("rewrite", r.ID, interceptorNameFallback(r.Name, r.Filter, r.URLPattern), HitDirResponse)
	}
	if headersChanged || len(f.RespHeaders) == 0 {
		f.RespHeaders = headersToSliceOrdered(resp.Header, headerOrderFromSlice(f.RespHeaders))
	}
	if !f.AIRuleHit && s.AIFeatureOn(AIFeatureRewrite) {
		for _, r := range replaceHits {
			if s.isAIRewriteRuleID(r.ID) {
				f.AIRuleHit = true
				break
			}
		}
		if !f.AIRuleHit {
			for _, h := range f.InterceptorHits {
				if h.Kind == "rewrite" && s.isAIRewriteRuleID(h.ID) {
					f.AIRuleHit = true
					break
				}
			}
		}
	}

	if !s.awaitResponseBreakpoint(f, resp, &bodyBytes) {
		return nil, nil, false
	}
	respRes := s.ApplyScriptResponse(f, resp, bodyBytes, true)
	if respRes.Killed {
		f.Error = "脚本中止"
		return nil, nil, false
	}
	bodyBytes = respRes.Body

	stripResponseHopByHop(resp.Header)
	resp.Header.Del("Content-Encoding")
	resp.Header.Del("Transfer-Encoding")
	resp.Header.Del("Content-Length")
	s.stripAltSvcIfEnabled(resp.Header)

	if !respCodeAllowsBody(resp.StatusCode) {
		bodyBytes = nil
		resp.ContentLength = 0
	} else {
		resp.Header.Set("Content-Length", strconv.Itoa(len(bodyBytes)))
		resp.ContentLength = int64(len(bodyBytes))
	}

	f.StatusCode = resp.StatusCode
	f.StatusText = cleanStatusText(resp.StatusCode, resp.Status)
	f.RespHeaders = headersToSlice(resp.Header)
	f.RespContentType = resp.Header.Get("Content-Type")
	f.RespBody = printable(bodyBytes)
	f.captureImageBody(f.RespContentType, "", bodyBytes)
	f.RespSize = len(bodyBytes)
	f.RespBodySize = len(bodyBytes)
	f.RespBodyKept = int64(len(bodyBytes))
	f.RespHeadersSize = headersByteSize(f.RespHeaders, resp.Proto+" "+resp.Status)
	f.TotalSize = f.ReqHeadersSize + f.ReqBodySize + f.RespHeadersSize + f.RespBodySize
	f.RespTruncated = false
	f.Pending = false
	f.DirectResponse = true
	return resp, bodyBytes, true
}

func (s *Server) prepareDirectUpstreamMeta(f *Flow, trigger *Rule, bodyComplete bool) (bool, string) {
	ruleName := interceptorNameFallback(trigger.Name, trigger.Filter, trigger.URLPattern)
	if !trigger.directSendUpstreamOn() {
		f.DirectUpstream = "local"
		f.setRewriteStatus(trigger.ID, ruleName, HitDirResponse, RwStatusDirectLocal, "")
		return false, ruleName
	}
	if !bodyComplete {
		const msg = "流式请求体不支持后台转发"
		f.DirectUpstream = "failed"
		f.DirectUpstreamError = msg
		f.setRewriteStatus(trigger.ID, ruleName, HitDirResponse, RwStatusDirectFailed, msg)
		return false, ruleName
	}
	f.DirectUpstream = "pending"
	f.setRewriteStatus(trigger.ID, ruleName, HitDirResponse, RwStatusDirectPending, "")
	return true, ruleName
}

// respondDirectWriter 在 http.ResponseWriter 路径（明文 HTTP / H2 / H3）执行直接响应并按需后台发往上游。
// 返回 false 表示响应断点选择了中止（调用方应 panic(http.ErrAbortHandler)）。
func (s *Server) respondDirectWriter(
	f *Flow,
	w http.ResponseWriter,
	r *http.Request,
	trigger *Rule,
	outReq *http.Request,
	reqBody []byte,
	bodyComplete bool,
	start time.Time,
	doUpstream func(*http.Request) (*http.Response, error),
) bool {
	resp, bodyBytes, ok := s.buildDirectResponse(f, trigger)
	if !ok {
		s.publish(f)
		return false
	}
	sendBg, ruleName := s.prepareDirectUpstreamMeta(f, trigger, bodyComplete)
	for k, vs := range resp.Header {
		for _, v := range vs {
			w.Header().Add(k, v)
		}
	}
	now := time.Now()
	f.RespStartMs = now.UnixMilli()
	w.WriteHeader(resp.StatusCode)
	if !strings.EqualFold(r.Method, http.MethodHead) && len(bodyBytes) > 0 {
		if _, werr := w.Write(bodyBytes); werr != nil {
			f.Error = werr.Error()
		}
	}
	end := time.Now()
	f.RespEndMs = end.UnixMilli()
	f.DurationMs = end.Sub(start).Milliseconds()
	s.publish(f)

	if sendBg && doUpstream != nil {
		s.launchDirectUpstream(f.ID, trigger.ID, ruleName, outReq, reqBody, doUpstream)
	}
	return true
}

// respondDirectConn 在裸连接路径（MITM H1 / 明文隧道）执行直接响应并按需后台发往上游。
// 返回 false 表示连接已关闭（响应断点中止或写失败），调用方不得继续复用该连接。
func (s *Server) respondDirectConn(
	f *Flow,
	conn net.Conn,
	req *http.Request,
	trigger *Rule,
	outReq *http.Request,
	reqBody []byte,
	bodyComplete bool,
	start time.Time,
	doUpstream func(*http.Request) (*http.Response, error),
) bool {
	resp, bodyBytes, ok := s.buildDirectResponse(f, trigger)
	if !ok {
		s.publish(f)
		_ = conn.Close()
		return false
	}
	sendBg, ruleName := s.prepareDirectUpstreamMeta(f, trigger, bodyComplete)
	if req != nil && req.Close {
		resp.Header.Set("Connection", "close")
	}
	var headBuf bytes.Buffer
	statusText := http.StatusText(resp.StatusCode)
	if statusText == "" {
		statusText = cleanStatusText(resp.StatusCode, resp.Status)
	}
	fmt.Fprintf(&headBuf, "HTTP/1.1 %d %s\r\n", resp.StatusCode, statusText)
	_ = resp.Header.Write(&headBuf)
	headBuf.WriteString("\r\n")

	now := time.Now()
	f.RespStartMs = now.UnixMilli()
	writeOK := true
	if _, werr := conn.Write(headBuf.Bytes()); werr != nil {
		f.Error = werr.Error()
		writeOK = false
	} else if !strings.EqualFold(req.Method, http.MethodHead) && len(bodyBytes) > 0 {
		if _, werr := conn.Write(bodyBytes); werr != nil {
			f.Error = werr.Error()
			writeOK = false
		}
	}
	end := time.Now()
	f.RespEndMs = end.UnixMilli()
	f.DurationMs = end.Sub(start).Milliseconds()
	s.publish(f)

	if sendBg && doUpstream != nil {
		s.launchDirectUpstream(f.ID, trigger.ID, ruleName, outReq, reqBody, doUpstream)
	}
	if !writeOK {
		_ = conn.Close()
		return false
	}
	return true
}

func truncateDirectErr(s string) string {
	s = strings.TrimSpace(s)
	rs := []rune(s)
	if len(rs) <= directErrMaxRunes {
		return s
	}
	return string(rs[:directErrMaxRunes]) + "..."
}

func (s *Server) launchDirectUpstream(
	flowID, ruleID, ruleName string,
	outReq *http.Request,
	reqBody []byte,
	doUpstream func(*http.Request) (*http.Response, error),
) {
	if outReq == nil || doUpstream == nil {
		return
	}
	release, ok := s.acquireDirectUpSem()
	if !ok {
		s.updateDirectUpstreamResult(flowID, ruleID, ruleName, 0, "后台并发队列已满", nil, "")
		return
	}
	// 客户端秒回后可能立即断开连接，必须剥离取消信号并设置独立超时。
	bgCtx, cancel := context.WithTimeout(context.WithoutCancel(outReq.Context()), directUpstreamTimeout)
	bgReq := outReq.Clone(bgCtx)
	reqBodyCopy := bytes.Clone(reqBody)
	if len(reqBodyCopy) > 0 {
		bgReq.Body = io.NopCloser(bytes.NewReader(reqBodyCopy))
		bgReq.ContentLength = int64(len(reqBodyCopy))
		bgReq.GetBody = func() (io.ReadCloser, error) {
			return io.NopCloser(bytes.NewReader(reqBodyCopy)), nil
		}
	} else {
		bgReq.Body = http.NoBody
		bgReq.ContentLength = 0
	}
	ipt := &fetchTrace{}
	bgReq = bgReq.WithContext(ipt.withTrace(bgReq.Context()))

	go func() {
		defer release()
		defer cancel()
		resp, err := doUpstream(bgReq)
		serverIP := ""
		if v, ok := ipt.ip.Load().(string); ok {
			serverIP = v
		}
		if err != nil {
			s.updateDirectUpstreamResult(flowID, ruleID, ruleName, 0, truncateDirectErr(err.Error()), nil, serverIP)
			return
		}
		defer resp.Body.Close()

		respLimit := s.maxBodyCapture
		if respLimit <= 0 {
			respLimit = 512 * 1024
		}
		raw, trunc := readBodyCapped(resp.Body, respLimit)
		enc := contentEncodingOf(resp.Header)
		decoded := decodeContent(raw, enc)
		bodyBytes := []byte(decoded)
		if isBinaryProtoContentType(resp.Header.Get("Content-Type")) {
			bodyBytes = raw
		}
		stub := &Flow{ID: flowID}
		origSnap := s.captureRespSnapshot(stub, resp, &bodyBytes)
		origSnap.Truncated = trunc || origSnap.Truncated
		origSnap.BodySize = len(raw)
		origSnap.BodyKept = int64(len(raw))
		s.updateDirectUpstreamResult(flowID, ruleID, ruleName, resp.StatusCode, "", origSnap, serverIP)
	}()
}

// cloneFlowForUpdate 深拷贝 Flow 中可能并发读写的切片字段，避免锁外修改副本时与读取方产生数据竞争。
func cloneFlowForUpdate(cur *Flow) *Flow {
	c := *cur
	c.ReqHeaders = copyHeaderPairs(cur.ReqHeaders)
	c.RespHeaders = copyHeaderPairs(cur.RespHeaders)
	if len(cur.Interceptors) > 0 {
		c.Interceptors = append([]string(nil), cur.Interceptors...)
	}
	if len(cur.InterceptorHits) > 0 {
		c.InterceptorHits = append([]InterceptorHit(nil), cur.InterceptorHits...)
	}
	if len(cur.Notes) > 0 {
		c.Notes = append([]string(nil), cur.Notes...)
	}
	if len(cur.ScriptLogs) > 0 {
		c.ScriptLogs = cloneFlowScriptLogs(cur.ScriptLogs)
	}
	return &c
}

func (s *Server) updateDirectUpstreamResult(
	flowID, ruleID, ruleName string,
	statusCode int,
	errMsg string,
	origSnap *RespSnapshot,
	serverIP string,
) {
	// 严守锁顺序红线：publish 内部会重新获取 s.mu，必须先解锁再调用。
	s.mu.Lock()
	if s.isFlowDiscardedLocked(flowID) {
		s.mu.Unlock()
		return
	}
	cur, ok := s.flowIdx[flowID]
	if !ok || cur == nil {
		s.mu.Unlock()
		return
	}
	next := cloneFlowForUpdate(cur)
	s.mu.Unlock()

	if serverIP != "" && next.ServerIP == "" && !isSelfServerIP(serverIP) {
		next.ServerIP = serverIP
	}
	if errMsg != "" {
		next.DirectUpstream = "failed"
		next.DirectUpstreamError = errMsg
		next.setRewriteStatus(ruleID, ruleName, HitDirResponse, RwStatusDirectFailed, errMsg)
	} else {
		next.DirectUpstream = "sent"
		next.DirectUpstreamStatus = statusCode
		next.DirectUpstreamError = ""
		if origSnap != nil {
			next.RespOrig = origSnap
		}
		note := ""
		if statusCode > 0 {
			note = strconv.Itoa(statusCode)
		}
		next.setRewriteStatus(ruleID, ruleName, HitDirResponse, RwStatusDirectSent, note)
	}
	s.publish(next)
}
