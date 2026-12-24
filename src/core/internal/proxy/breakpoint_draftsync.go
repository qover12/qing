package proxy

// 新增：断点草稿的防抖写回（只写调试视图，不改客户端已放行的响应）。
//
// 问题：用户 报「断点执行窗里改的内容会丢」。
// 根因：修改只有在点【执行】时才经 applyRequestEdits / applyResponseEdits 写回 flow；
// 而超时分支（awaitResponseBreakpoint 的 `case <-timer.C`）是**原样放行后直接返回**，
// 于是超时那一刻用户改过的内容没有任何去处。
//
// 做法：前端每次输入防抖 400ms 后调 /api/breakpoints/draft-sync，
// 内核据此把草稿内容写回**该 flow 的调试视图副本**（body/header/状态码），
// 使主窗口的调试列表能查看/复制这些内容。
//
// ⚠ 与真实流量的区别（必须在 UI 上标明，见前端「超时自动放行，修改未生效」提示）：
//
// 这里写的是 flow 的**记录副本**，用于查看；
// 它**不会**改写已经发给客户端的报文，也不影响客户端后续请求。
// 若用户点【执行】，走的是原有的 applyXxxEdits，那条路径才真正改报文。

import (
	"log"
	"net/http"
	"net/url"
	"strings"
)

// SyncPendingDraft 把草稿内容写回该挂起项对应的 flow 记录副本（仅调试视图）。
//
// 返回 false 表示该 id 已不在挂起列表里（超时自动放行 / 已处置）——
// 属正常路径，不是错误；调用方应安静忽略。
func (s *Server) SyncPendingDraft(id string, act *BreakpointAction) bool {
	if act == nil {
		return false
	}
	s.pendMu.Lock()
	p, ok := s.pendings[id]
	var flowID string
	var phase string
	if ok && p != nil {
		flowID = p.Flow
		phase = p.Phase
	}
	s.pendMu.Unlock()
	if !ok || p == nil || flowID == "" {
		return false
	}

	s.mu.Lock()
	f := s.flowIdx[flowID]
	if f == nil {
		s.mu.Unlock()
		return false
	}
	// ---- 请求阶段 ----
	if phase == phaseRequest {
		if act.Method != "" {
			f.Method = act.Method
		}
		if act.URL != "" {
			if u, err := url.Parse(act.URL); err == nil {
				f.URL = act.URL
				if u.Host != "" {
					f.Host = u.Host
				}
				f.Scheme = u.Scheme
				f.Path = u.Path
			} else {
				log.Printf("断点草稿：用户填写的 URL 无法解析，已忽略 (%q)", act.URL)
			}
		}
		if len(act.ReqHeaders) > 0 {
			nh := make([][2]string, 0, len(act.ReqHeaders))
			for _, kv := range act.ReqHeaders {
				if strings.TrimSpace(kv[0]) == "" {
					continue
				}
				nh = append(nh, [2]string{kv[0], kv[1]})
			}
			f.ReqHeaders = nh
		}
		if act.ReqBody != nil {
			f.ReqBody = *act.ReqBody
			f.ReqBodySize = len(*act.ReqBody)
		}
		// ---- 响应阶段：草稿独立写入 RespDraft，绝不覆盖主视图（以客户端实际收到为准） ----
	} else {
		snap := f.RespDraft
		if snap == nil {
			if f.RespOrig != nil {
				cp := *f.RespOrig
				cp.Headers = copyHeaderPairs(f.RespOrig.Headers)
				snap = &cp
			} else {
				snap = &RespSnapshot{}
			}
		}
		if act.StatusCode >= 100 && act.StatusCode <= 599 {
			snap.StatusCode = act.StatusCode
			snap.StatusText = act.StatusText
			if snap.StatusText == "" {
				snap.StatusText = http.StatusText(act.StatusCode)
			}
		}
		if len(act.RespHeaders) > 0 {
			nh := make([][2]string, 0, len(act.RespHeaders))
			for _, kv := range act.RespHeaders {
				if strings.TrimSpace(kv[0]) == "" {
					continue
				}
				nh = append(nh, [2]string{kv[0], kv[1]})
			}
			snap.Headers = nh
		}
		if act.RespBody != nil {
			raw := []byte(*act.RespBody)
			snap.BodySize = len(raw)
			snap.BodyKept = int64(len(raw))
			snap.BodyFile = ""
			snap.BodyFileSize = 0
			snap.BodyFileCapped = false
			snap.BodyBase64 = ""
			snap.BodyOmitted = ""
			snap.Truncated = false
			if int64(len(raw)) > s.maxBodyCapture && s.spool != nil && s.spool.Enabled() && f.ID != "" {
				if name, sz, capped, ok := s.storeRespSnapshotBody(f.ID, spoolRespDraftSuffix, raw); ok {
					snap.Body = ""
					snap.BodyFile = name
					snap.BodyFileSize = sz
					snap.BodyFileCapped = capped
				} else {
					snap.Body = *act.RespBody
				}
			} else {
				snap.Body = *act.RespBody
			}
		}
		f.RespDraft = snap
	}
	// 草稿标记：供前端在调试列表上显示「草稿已改（未生效）」
	f.BreakpointDraftDirty = true
	// ⚠ 必须在**释放 s.mu 之后**再 publish：publish 内部自己 `s.mu.Lock`，
	// 而 Go 的 sync.Mutex 不可重入 —— 持锁调用它会**永久死锁**，
	// 且卡住的是会话库总锁 ⇒ 整个内核+界面一起冻死、进程退不掉。
	// （ 用户实测：qing 卡死在后台、只能任务管理器杀。回归见
	// breakpoint_draftsync_test.go::TestSyncPendingDraft_NoSelfDeadlock）
	s.mu.Unlock()

	s.publish(f)
	return true
}
