package uisrv

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"qing/core/internal/proxy"
)

func TestHandleBreakpointsPending_LiteAndFullContract(t *testing.T) {
	srv := newTestServerWithProxy(t)
	srv.srv.SetBreakpoints(&proxy.BreakpointStore{Enabled: true})

	// lite=1 响应仅返回 enabled / count / pending，不返回 resolutions。
	wLite := httptest.NewRecorder()
	srv.handleBreakpointsPending(wLite, httptest.NewRequest(http.MethodGet, "/api/breakpoints/pending?lite=1", nil))
	if wLite.Code != http.StatusOK {
		t.Fatalf("GET lite=1 status = %d, want 200", wLite.Code)
	}
	var liteResp map[string]any
	if err := json.Unmarshal(wLite.Body.Bytes(), &liteResp); err != nil {
		t.Fatalf("unmarshal lite response: %v", err)
	}
	if enabled, ok := liteResp["enabled"].(bool); !ok || !enabled {
		t.Fatalf("lite enabled = %v, want true", liteResp["enabled"])
	}
	if count, ok := liteResp["count"].(float64); !ok || int(count) != 0 {
		t.Fatalf("lite count = %v, want 0", liteResp["count"])
	}
	if _, hasRes := liteResp["resolutions"]; hasRes {
		t.Fatalf("lite response must not include resolutions: %+v", liteResp)
	}
	if pending, ok := liteResp["pending"].([]any); !ok || len(pending) != 0 {
		t.Fatalf("lite pending = %#v, want empty array", liteResp["pending"])
	}

	// 全量响应保持原有 enabled / pending / resolutions 契约。
	wFull := httptest.NewRecorder()
	srv.handleBreakpointsPending(wFull, httptest.NewRequest(http.MethodGet, "/api/breakpoints/pending", nil))
	if wFull.Code != http.StatusOK {
		t.Fatalf("GET full status = %d, want 200", wFull.Code)
	}
	var fullResp map[string]any
	if err := json.Unmarshal(wFull.Body.Bytes(), &fullResp); err != nil {
		t.Fatalf("unmarshal full response: %v", err)
	}
	if _, hasRes := fullResp["resolutions"]; !hasRes {
		t.Fatalf("full response missing resolutions: %+v", fullResp)
	}
	if _, hasPending := fullResp["pending"]; !hasPending {
		t.Fatalf("full response missing pending: %+v", fullResp)
	}
}
