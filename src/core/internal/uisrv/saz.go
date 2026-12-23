package uisrv

import (
	"archive/zip"
	"bufio"
	"bytes"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"qing/core/internal/i18n"
	"qing/core/internal/proxy"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	sazMaxEntries     = 4096
	sazMaxEntryBytes  = 64 << 20
	sazMaxTotalUnpack = 256 << 20
	zipMethodWinAES   = 99
)

type sazSession struct {
	prefix  string
	reqRaw  []byte
	respRaw []byte
	metaXML []byte
}

type sazMeta struct {
	XMLName  xml.Name `xml:"Session"`
	SID      string   `xml:"SID,attr"`
	BitFlags string   `xml:"BitFlags,attr"`
	Timers   struct {
		ClientBeginRequest  string `xml:"ClientBeginRequest,attr"`
		ClientDoneRequest   string `xml:"ClientDoneRequest,attr"`
		ServerBeginResponse string `xml:"ServerBeginResponse,attr"`
		ServerDoneResponse  string `xml:"ServerDoneResponse,attr"`
	} `xml:"Timers"`
	PipeInfo struct {
		ServerIP string `xml:"ServerIP,attr"`
	} `xml:"PipeInfo"`
	SessionFlags []struct {
		Name  string `xml:"N,attr"`
		Value string `xml:"V,attr"`
	} `xml:"SessionFlags>SessionFlag"`
}

func looksLikeSAZ(raw []byte) bool {
	if len(raw) < 4 {
		return false
	}
	return raw[0] == 'P' && raw[1] == 'K' &&
		(raw[2] == 0x03 || raw[2] == 0x05 || raw[2] == 0x07) &&
		(raw[3] == 0x04 || raw[3] == 0x06 || raw[3] == 0x08)
}

func stripUTF8BOM(b []byte) []byte {
	if len(b) >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF {
		return b[3:]
	}
	return b
}

func compareSAZPrefix(a, b string) bool {
	na, errA := strconv.Atoi(strings.TrimLeft(a, "0"))
	nb, errB := strconv.Atoi(strings.TrimLeft(b, "0"))
	if a == "0" || strings.Trim(a, "0") == "" {
		na, errA = 0, nil
	}
	if b == "0" || strings.Trim(b, "0") == "" {
		nb, errB = 0, nil
	}
	if errA == nil && errB == nil && na != nb {
		return na < nb
	}
	return a < b
}

func parseSAZBytes(raw []byte) ([]*proxy.Flow, []string, error) {
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return nil, nil, fmt.Errorf("%s", i18n.TActive(i18n.KeyCoreImpNotJson, "err", err))
	}
	if len(zr.File) > sazMaxEntries {
		return nil, nil, fmt.Errorf("%s", i18n.TActive(i18n.KeyCoreImpFileTooBig, "mb", importFileMax>>20))
	}

	sessions := make(map[string]*sazSession)
	order := make([]string, 0, 64)
	warnings := []string{}
	var totalUnpacked int64

	ensureSession := func(prefix string) *sazSession {
		if s, ok := sessions[prefix]; ok {
			return s
		}
		s := &sazSession{prefix: prefix}
		sessions[prefix] = s
		order = append(order, prefix)
		return s
	}

	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		if f.Flags&0x1 != 0 || f.Method == zipMethodWinAES {
			return nil, nil, fmt.Errorf("%s", i18n.TActive(i18n.KeyCoreImpSazEncrypted))
		}
		name := strings.ReplaceAll(f.Name, "\\", "/")
		base := path.Base(name)
		var kind, prefix string
		switch {
		case strings.HasSuffix(base, "_c.txt"):
			kind = "req"
			prefix = strings.TrimSuffix(base, "_c.txt")
		case strings.HasSuffix(base, "_s.txt"):
			kind = "resp"
			prefix = strings.TrimSuffix(base, "_s.txt")
		case strings.HasSuffix(base, "_m.xml"):
			kind = "meta"
			prefix = strings.TrimSuffix(base, "_m.xml")
		default:
			continue
		}
		if prefix == "" {
			continue
		}
		rc, openErr := f.Open()
		if openErr != nil {
			warnings = append(warnings, fmt.Sprintf("saz:%s: %v", base, openErr))
			continue
		}
		lim := io.LimitReader(rc, sazMaxEntryBytes+1)
		data, readErr := io.ReadAll(lim)
		_ = rc.Close()
		if readErr != nil {
			warnings = append(warnings, fmt.Sprintf("saz:%s: %v", base, readErr))
			continue
		}
		if int64(len(data)) > sazMaxEntryBytes {
			warnings = append(warnings, fmt.Sprintf("saz:%s: entry exceeds limit", base))
			continue
		}
		totalUnpacked += int64(len(data))
		if totalUnpacked > sazMaxTotalUnpack {
			return nil, nil, fmt.Errorf("%s", i18n.TActive(i18n.KeyCoreImpFileTooBig, "mb", importFileMax>>20))
		}
		s := ensureSession(prefix)
		switch kind {
		case "req":
			s.reqRaw = data
		case "resp":
			s.respRaw = data
		case "meta":
			s.metaXML = data
		}
	}

	sort.Slice(order, func(i, j int) bool {
		return compareSAZPrefix(order[i], order[j])
	})
	flows := make([]*proxy.Flow, 0, len(order))
	for i, prefix := range order {
		s := sessions[prefix]
		if len(s.reqRaw) == 0 {
			warnings = append(warnings, fmt.Sprintf("saz:%s: missing request", prefix))
			continue
		}
		flow, skippedConnect, warn := parseSAZSession(s, i+1)
		if skippedConnect {
			continue
		}
		if warn != "" {
			warnings = append(warnings, warn)
		}
		if flow != nil {
			flows = append(flows, flow)
		}
	}
	return flows, warnings, nil
}

func parseSAZSession(s *sazSession, seq int) (*proxy.Flow, bool, string) {
	var meta sazMeta
	if len(s.metaXML) > 0 {
		_ = xml.Unmarshal(stripUTF8BOM(s.metaXML), &meta)
	}
	reqBytes := stripUTF8BOM(s.reqRaw)
	req, err := http.ReadRequest(bufio.NewReader(bytes.NewReader(reqBytes)))
	if err != nil {
		return nil, false, fmt.Sprintf("saz:%s: invalid request (%v)", s.prefix, err)
	}
	defer func() { _ = req.Body.Close() }()

	if strings.EqualFold(strings.TrimSpace(req.Method), http.MethodConnect) {
		return nil, true, ""
	}

	reqBody, _ := io.ReadAll(req.Body)
	reqHeaders := make([][2]string, 0, len(req.Header)+1)
	hasHostHeader := false
	for k, vals := range req.Header {
		if strings.EqualFold(k, "Host") {
			hasHostHeader = true
		}
		for _, v := range vals {
			reqHeaders = append(reqHeaders, [2]string{k, v})
		}
	}
	if !hasHostHeader && strings.TrimSpace(req.Host) != "" {
		reqHeaders = append([][2]string{{"Host", req.Host}}, reqHeaders...)
	}

	rawURL := req.RequestURI
	if rawURL == "" && req.URL != nil {
		rawURL = req.URL.String()
	}
	host := strings.TrimSpace(req.Host)
	if host == "" && req.URL != nil {
		host = req.URL.Host
	}
	scheme := "http"
	if strings.HasPrefix(strings.ToLower(rawURL), "https://") {
		scheme = "https"
	} else if strings.HasSuffix(host, ":443") {
		scheme = "https"
	} else {
		for _, sf := range meta.SessionFlags {
			if strings.EqualFold(sf.Name, "x-scheme") && strings.EqualFold(sf.Value, "https") {
				scheme = "https"
				break
			}
		}
	}
	if !strings.Contains(rawURL, "://") && host != "" {
		p := rawURL
		if p == "" {
			p = "/"
		}
		if !strings.HasPrefix(p, "/") {
			p = "/" + p
		}
		rawURL = scheme + "://" + host + p
	}
	parsedURL, _ := url.Parse(rawURL)
	urlPath := "/"
	if parsedURL != nil && parsedURL.Path != "" {
		urlPath = parsedURL.Path
	}

	started := parseSAZTime(meta.Timers.ClientBeginRequest, seq)
	durMs := calcSAZDurationMs(meta.Timers.ClientBeginRequest, meta.Timers.ServerDoneResponse)

	flow := &proxy.Flow{
		Method:         req.Method,
		Scheme:         scheme,
		Host:           host,
		Path:           urlPath,
		URL:            rawURL,
		ReqHeaders:     reqHeaders,
		ReqContentType: headerValue(reqHeaders, "Content-Type"),
		Protocol:       req.Proto,
		ServerIP:       strings.TrimSpace(meta.PipeInfo.ServerIP),
		DurationMs:     durMs,
		Time:           started,
		ReqStartMs:     started.UnixMilli(),
		RespEndMs:      started.UnixMilli() + durMs,
		Source:         "saz",
	}

	var respBody []byte
	warn := ""
	if len(s.respRaw) > 0 {
		respBytes := stripUTF8BOM(s.respRaw)
		resp, respErr := http.ReadResponse(bufio.NewReader(bytes.NewReader(respBytes)), req)
		if respErr != nil {
			warn = fmt.Sprintf("saz:%s: invalid response (%v)", s.prefix, respErr)
		} else {
			defer func() { _ = resp.Body.Close() }()
			respBody, _ = io.ReadAll(resp.Body)
			respHeaders := make([][2]string, 0, len(resp.Header))
			for k, vals := range resp.Header {
				for _, v := range vals {
					respHeaders = append(respHeaders, [2]string{k, v})
				}
			}
			flow.StatusCode = resp.StatusCode
			flow.StatusText = strings.TrimSpace(strings.TrimPrefix(resp.Status, strconv.Itoa(resp.StatusCode)))
			flow.RespHeaders = respHeaders
			flow.RespContentType = headerValue(respHeaders, "Content-Type")
			if resp.Proto != "" {
				flow.Protocol = resp.Proto
			}
		}
	}

	flow.ApplyRawBodies(
		reqBody,
		respBody,
		headerValue(flow.ReqHeaders, "Content-Encoding"),
		headerValue(flow.RespHeaders, "Content-Encoding"),
	)
	flow.TotalSize = flow.ReqSize + flow.RespSize
	return flow, false, warn
}

var sazTimeLayouts = []string{
	time.RFC3339Nano,
	time.RFC3339,
	"2006-01-02T15:04:05.9999999-07:00",
	"2006-01-02T15:04:05.9999999Z07:00",
	"2006-01-02T15:04:05.9999999",
}

func parseSAZTimeRaw(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range sazTimeLayouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

func parseSAZTime(raw string, seq int) time.Time {
	if t, ok := parseSAZTimeRaw(raw); ok {
		return t
	}
	return time.Now().Add(time.Duration(seq) * time.Millisecond)
}

func calcSAZDurationMs(startRaw, endRaw string) int64 {
	start, ok1 := parseSAZTimeRaw(startRaw)
	end, ok2 := parseSAZTimeRaw(endRaw)
	if !ok1 || !ok2 || end.Before(start) {
		return 0
	}
	return end.Sub(start).Milliseconds()
}

func strconvItoaSafe(v string) int {
	n, _ := strconv.Atoi(strings.TrimSpace(v))
	return n
}
