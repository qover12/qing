package uisrv

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"qing/core/internal/i18n"
	"qing/core/internal/proxy"
	"strconv"
	"strings"
	"time"
)

type chlsjFile struct {
	Sessions []chlsjSession `json:"sessions"`
}

// chlsjEncodedFlag 同时兼容 Charles 原生布尔值（"encoded": true）与字符串（"encoded": "base64" / "true"）。
type chlsjEncodedFlag string

func (f *chlsjEncodedFlag) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*f = ""
		return nil
	}
	var b bool
	if err := json.Unmarshal(trimmed, &b); err == nil {
		if b {
			*f = "base64"
		} else {
			*f = ""
		}
		return nil
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err == nil {
		*f = chlsjEncodedFlag(strings.TrimSpace(s))
		return nil
	}
	return nil
}

func (f chlsjEncodedFlag) isBase64() bool {
	v := strings.ToLower(strings.TrimSpace(string(f)))
	return v == "base64" || v == "true"
}

type chlsjSession struct {
	Method          string      `json:"method"`
	Scheme          string      `json:"scheme"`
	Host            string      `json:"host"`
	Port            int         `json:"port"`
	ActualPort      int         `json:"actualPort"`
	Path            string      `json:"path"`
	Query           string      `json:"query"`
	Protocol        string      `json:"protocol"`
	ProtocolVersion string      `json:"protocolVersion"`
	Status          string      `json:"status"`
	ResponseCode    int         `json:"responseCode"`
	Request         *chlsjSide  `json:"request"`
	Response        *chlsjSide  `json:"response"`
	Sizes           *chlsjSizes `json:"sizes"`
	Times           *chlsjTimes `json:"times"`
	Durations       *chlsjDurs  `json:"durations"`
	ServerAddr      string      `json:"serverAddress"`
	RemoteAddr      string      `json:"remoteAddress"`
	ClientAddr      string      `json:"clientAddress"`
}

type chlsjSide struct {
	Status     int             `json:"status"`
	MimeType   string          `json:"mimeType"`
	HeaderText string          `json:"headerText"`
	Header     *chlsjHeaderBox `json:"header"`
	Headers    []chlsjHeader   `json:"headers"`
	Body       *chlsjBody      `json:"body"`
	Sizes      *chlsjSideSizes `json:"sizes"`
}

type chlsjHeaderBox struct {
	FirstLine string        `json:"firstLine"`
	Headers   []chlsjHeader `json:"headers"`
}

type chlsjSideSizes struct {
	Headers int `json:"headers"`
	Body    int `json:"body"`
}

type chlsjHeader struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type chlsjBody struct {
	Text    string           `json:"text"`
	Encoded chlsjEncodedFlag `json:"encoded"`
	Size    int              `json:"size"`
}

type chlsjSizes struct {
	Request  int `json:"request"`
	Response int `json:"response"`
}

type chlsjTimes struct {
	Start            string `json:"start"`
	RequestBegin     string `json:"requestBegin"`
	ResponseComplete string `json:"responseComplete"`
}

type chlsjDurs struct {
	Total int64 `json:"total"`
}

// looksLikeCHLSJ 同时识别包装形态 `{"sessions":[...]}` 与 Charles 4/5 原生顶层数组 `[...]`，
// 并在数组形态下显式排除 qing 自有 `.flow` 数组结构（避免误吞）。
func looksLikeCHLSJ(raw []byte) bool {
	trimmed := bytes.TrimSpace(stripUTF8BOM(raw))
	if len(trimmed) == 0 {
		return false
	}
	if trimmed[0] == '{' {
		var probe struct {
			Sessions json.RawMessage `json:"sessions"`
		}
		if err := json.Unmarshal(trimmed, &probe); err != nil {
			return false
		}
		s := bytes.TrimSpace(probe.Sessions)
		return len(s) > 0 && s[0] == '['
	}
	if trimmed[0] == '[' {
		var items []map[string]json.RawMessage
		if err := json.Unmarshal(trimmed, &items); err != nil || len(items) == 0 {
			return false
		}
		for i := 0; i < len(items) && i < 5; i++ {
			m := items[i]
			if m == nil {
				continue
			}
			// qing .flow 数组项含 reqHeaders / respHeaders / statusCode 等驼峰字段，不视作 chlsj。
			if _, ok := m["reqHeaders"]; ok {
				return false
			}
			if _, ok := m["respHeaders"]; ok {
				return false
			}
			if _, ok := m["statusCode"]; ok {
				return false
			}
			score := 0
			for _, k := range []string{"protocolVersion", "actualPort", "times", "durations", "request", "response", "remoteAddress"} {
				if _, ok := m[k]; ok {
					score++
				}
			}
			if score >= 2 {
				return true
			}
		}
	}
	return false
}

func decodeCHLSJSessions(raw []byte) ([]chlsjSession, error) {
	trimmed := bytes.TrimSpace(stripUTF8BOM(raw))
	if len(trimmed) == 0 {
		return nil, fmt.Errorf("%s", i18n.TActive(i18n.KeyCoreImpNoContent))
	}
	if trimmed[0] == '[' {
		var sessions []chlsjSession
		if err := json.Unmarshal(trimmed, &sessions); err != nil {
			return nil, fmt.Errorf("%s", i18n.TActive(i18n.KeyCoreImpNotJson, "err", err))
		}
		return sessions, nil
	}
	var doc chlsjFile
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return nil, fmt.Errorf("%s", i18n.TActive(i18n.KeyCoreImpNotJson, "err", err))
	}
	return doc.Sessions, nil
}

func parseCHLSJBytes(raw []byte) ([]*proxy.Flow, []string, error) {
	sessions, err := decodeCHLSJSessions(raw)
	if err != nil {
		return nil, nil, err
	}
	if len(sessions) == 0 {
		return nil, nil, fmt.Errorf("%s", i18n.TActive(i18n.KeyCoreImpHarNoEntries))
	}
	flows := make([]*proxy.Flow, 0, len(sessions))
	warnings := []string{}
	for i := range sessions {
		s := &sessions[i]
		flow, warn := chlsjSessionToFlow(s, i+1)
		if warn != "" {
			warnings = append(warnings, warn)
		}
		if flow == nil {
			continue
		}
		flows = append(flows, flow)
	}
	return flows, warnings, nil
}

func collectCHLSJHeaders(side *chlsjSide) [][2]string {
	if side == nil {
		return nil
	}
	src := side.Headers
	if len(src) == 0 && side.Header != nil {
		src = side.Header.Headers
	}
	out := make([][2]string, 0, len(src))
	for _, h := range src {
		if strings.TrimSpace(h.Name) == "" {
			continue
		}
		out = append(out, [2]string{h.Name, h.Value})
	}
	return out
}

func chlsjSessionToFlow(s *chlsjSession, seq int) (*proxy.Flow, string) {
	method := strings.ToUpper(strings.TrimSpace(s.Method))
	scheme := strings.ToLower(strings.TrimSpace(s.Scheme))
	if scheme == "" {
		scheme = "http"
	}
	host := strings.TrimSpace(s.Host)
	if host == "" {
		return nil, fmt.Sprintf("chlsj:%d: missing host", seq)
	}
	port := s.ActualPort
	if port <= 0 {
		port = s.Port
	}
	hostWithPort := host
	if port > 0 && !strings.Contains(host, ":") {
		if !((scheme == "http" && port == 80) || (scheme == "https" && port == 443)) {
			hostWithPort = host + ":" + strconv.Itoa(port)
		}
	}

	rawPath := strings.TrimSpace(s.Path)
	if rawPath == "" {
		rawPath = "/"
	}
	if !strings.HasPrefix(rawPath, "/") {
		rawPath = "/" + rawPath
	}
	query := strings.TrimPrefix(strings.TrimSpace(s.Query), "?")
	fullURL := scheme + "://" + hostWithPort + rawPath
	if query != "" && !strings.Contains(rawPath, "?") {
		fullURL += "?" + query
	}
	if method == "" {
		method = "GET"
	}
	parsedURL, _ := url.Parse(fullURL)
	urlPath := rawPath
	if parsedURL != nil && parsedURL.Path != "" {
		urlPath = parsedURL.Path
	}

	reqHeaders := collectCHLSJHeaders(s.Request)
	respHeaders := collectCHLSJHeaders(s.Response)

	statusCode := s.ResponseCode
	if statusCode == 0 && s.Response != nil && s.Response.Status > 0 {
		statusCode = s.Response.Status
	}
	statusText := strings.TrimSpace(s.Status)
	if statusCode == 0 && statusText != "" {
		parts := strings.Fields(statusText)
		if len(parts) > 0 {
			statusCode = strconvItoaSafe(parts[0])
		}
	}
	if statusCode > 0 && s.Response != nil && s.Response.Header != nil && s.Response.Header.FirstLine != "" {
		if parts := strings.SplitN(strings.TrimSpace(s.Response.Header.FirstLine), " ", 3); len(parts) == 3 {
			statusText = strings.TrimSpace(parts[2])
		}
	}

	proto := strings.TrimSpace(s.ProtocolVersion)
	if proto == "" {
		proto = strings.TrimSpace(s.Protocol)
	}
	serverIP := strings.TrimSpace(s.ServerAddr)
	if serverIP == "" {
		serverIP = strings.TrimSpace(s.RemoteAddr)
	}

	var durMs int64
	if s.Durations != nil {
		durMs = s.Durations.Total
	}
	started := time.Now().Add(time.Duration(seq) * time.Millisecond)
	if s.Times != nil {
		for _, cand := range []string{s.Times.Start, s.Times.RequestBegin} {
			if t, ok := parseSAZTimeRaw(cand); ok {
				started = t
				break
			}
		}
		if durMs <= 0 && s.Times.Start != "" && s.Times.ResponseComplete != "" {
			durMs = calcSAZDurationMs(s.Times.Start, s.Times.ResponseComplete)
		}
	}

	reqCT := headerValue(reqHeaders, "Content-Type")
	if reqCT == "" && s.Request != nil {
		reqCT = strings.TrimSpace(s.Request.MimeType)
	}
	respCT := headerValue(respHeaders, "Content-Type")
	if respCT == "" && s.Response != nil {
		respCT = strings.TrimSpace(s.Response.MimeType)
	}

	flow := &proxy.Flow{
		Method:          method,
		Scheme:          scheme,
		Host:            hostWithPort,
		Path:            urlPath,
		URL:             fullURL,
		StatusCode:      statusCode,
		StatusText:      statusText,
		ReqHeaders:      reqHeaders,
		RespHeaders:     respHeaders,
		ReqContentType:  reqCT,
		RespContentType: respCT,
		Protocol:        proto,
		ServerIP:        serverIP,
		ClientAddr:      strings.TrimSpace(s.ClientAddr),
		DurationMs:      durMs,
		Time:            started,
		ReqStartMs:      started.UnixMilli(),
		RespEndMs:       started.UnixMilli() + durMs,
		Source:          "chlsj",
	}

	warn := ""
	var reqRaw, respRaw []byte
	if s.Request != nil && s.Request.Body != nil && s.Request.Body.Text != "" {
		raw, bWarn := decodeCHLSJBodyBytes(s.Request.Body, seq, "req")
		if bWarn != "" {
			warn = bWarn
		}
		reqRaw = raw
	}
	if s.Response != nil && s.Response.Body != nil && s.Response.Body.Text != "" {
		raw, bWarn := decodeCHLSJBodyBytes(s.Response.Body, seq, "resp")
		if bWarn != "" && warn == "" {
			warn = bWarn
		}
		respRaw = raw
	}

	// Charles .chlsj 导出的 body.text 按规范为已解压正文，故传空 Content-Encoding 避免二次解压失败。
	flow.ApplyRawBodies(reqRaw, respRaw, "", "")
	if len(reqRaw) == 0 {
		if s.Request != nil && s.Request.Sizes != nil && s.Request.Sizes.Body > 0 {
			flow.ReqSize = s.Request.Sizes.Body
		} else if s.Sizes != nil && s.Sizes.Request > 0 {
			flow.ReqSize = s.Sizes.Request
		}
	}
	if len(respRaw) == 0 {
		if s.Response != nil && s.Response.Sizes != nil && s.Response.Sizes.Body > 0 {
			flow.RespSize = s.Response.Sizes.Body
		} else if s.Sizes != nil && s.Sizes.Response > 0 {
			flow.RespSize = s.Sizes.Response
		}
	}
	flow.TotalSize = flow.ReqSize + flow.RespSize
	return flow, warn
}

func decodeCHLSJBodyBytes(b *chlsjBody, seq int, side string) ([]byte, string) {
	if b == nil || b.Text == "" {
		return nil, ""
	}
	if b.Encoded.isBase64() {
		raw, err := base64.StdEncoding.DecodeString(b.Text)
		if err != nil {
			return []byte(b.Text), fmt.Sprintf("chlsj:%d:%s: base64 decode failed", seq, side)
		}
		return raw, ""
	}
	return []byte(b.Text), ""
}
