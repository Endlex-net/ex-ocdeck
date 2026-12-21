// Package lsp 是 gopls 语义 token 与 hover 的旁路增强层。所有失败都 fail-open 为 Status，
// 调用方（API）据此回退到词法高亮，不影响 diff/批注/编辑主路径。
package lsp

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"ocdeck/internal/domain/event"
	"ocdeck/internal/infrastructure/eventbus"
	"path/filepath"
	"sync"
	"time"
)

// Status 是端点对外的 fail-open 状态字段。
type Status string

const (
	StatusOK          Status = "ok"
	StatusWarming     Status = "warming"
	StatusUnavailable Status = "unavailable"
	StatusUnsupported Status = "unsupported"
)

// TokensResult 的 Data 为固定类别 4 元组扁平数组 (deltaLine, deltaStart, length, categoryIndex)，
// 类别名见 Legend（即 tokenCategories）。ContentHash 仅 ok 时有效。
type TokensResult struct {
	Status      Status
	ContentHash string
	Legend      []string
	Data        []uint32
	InstallHint string
}

// HoverResult.Contents 为 gopls hover 结果中的 contents 原样透传。
type HoverResult struct {
	Status      Status
	Contents    json.RawMessage
	InstallHint string
}

type Service struct {
	pool *pool

	mu        sync.Mutex
	task2Root map[string]string // 任务 → canonical root，供生命周期事件按任务释放进程

	sub *eventbus.Sub
	wg  sync.WaitGroup
}

func New() *Service {
	return &Service{pool: newPool(), task2Root: map[string]string{}}
}

// Start 订阅 task 主题：suspended/archived/deleting 与 deleted 立即释放对应 root 进程；
// 订阅溢出时保守全量释放；周期回收空闲会话。
func (s *Service) Start(ctx context.Context, bus *eventbus.Bus) {
	s.sub = bus.Subscribe(event.TopicTask)
	s.wg.Add(1)
	go s.loop(ctx)
}

// Stop 退订、等待事件循环退出，再关停 pool（拒绝新启动，取消并等待在途启动，全量收割 gopls 进程）。
func (s *Service) Stop(ctx context.Context) {
	s.sub.Close()
	s.wg.Wait()
	s.pool.close(ctx)
}

func (s *Service) loop(ctx context.Context) {
	defer s.wg.Done()
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case ev, ok := <-s.sub.C():
			if !ok {
				return
			}
			s.onEvent(ctx, ev)
		case <-s.sub.Overflow():
			s.sub.ClearOverflow()
			s.pool.releaseAll(ctx)
		case now := <-ticker.C:
			s.pool.sweep(ctx, now)
		}
	}
}

func (s *Service) onEvent(ctx context.Context, ev event.Event) {
	switch ev.Type {
	case event.TypeTaskDeleted:
		s.releaseTask(ctx, ev.RID)
	case event.TypeTaskStatusChanged:
		p, ok := ev.Payload.(event.TaskStatusChangedPayload)
		if ok && (p.To == "suspended" || p.To == "archived" || p.To == "deleting") {
			s.releaseTask(ctx, ev.RID)
		}
	}
}

func (s *Service) releaseTask(ctx context.Context, taskID string) {
	s.mu.Lock()
	root, ok := s.task2Root[taskID]
	delete(s.task2Root, taskID)
	s.mu.Unlock()
	if ok {
		s.pool.releaseRoot(ctx, root)
	}
}

// ProcessInfo 是运行中 gopls 进程的只读快照项（系统进程监控采集用）。
type ProcessInfo struct {
	PID  int
	Root string // canonical root
}

// ProcessSnapshot 返回运行中 gopls 进程的 (pid, root)。仅读内存快照，不做系统采集。
func (s *Service) ProcessSnapshot() []ProcessInfo {
	return s.pool.processes()
}

// ServerState 是 gopls 对 worktree 的只读状态，即状态端点的 status 字段。
type ServerState string

const (
	ServerIdle        ServerState = "idle"
	ServerWarming     ServerState = "warming"
	ServerReady       ServerState = "ready"
	ServerUnavailable ServerState = "unavailable"
)

// ServerStatusResult 的 Detail 说明 unavailable 原因；InstallHint 仅在 gopls 未安装时给出。
type ServerStatusResult struct {
	State       ServerState
	Detail      string
	InstallHint string
}

// ServerStatus 只读汇报 root 的 gopls 状态：不探测二进制、不启动进程、不触发冷启动。
// 未安装取最近一次探测的负缓存；从未探测过的 worktree 视为 idle。
func (s *Service) ServerStatus(root string) ServerStatusResult {
	spec := serverSpecs[0] // 当前仅注册 gopls
	canon, err := filepath.EvalSymlinks(root)
	if err != nil {
		return ServerStatusResult{State: ServerUnavailable, Detail: detailWorktree}
	}
	if s.pool.probe.missing(spec) {
		return ServerStatusResult{State: ServerUnavailable, Detail: detailNotInstalled, InstallHint: spec.InstallHint}
	}
	state, detail := s.pool.state(sessionKey{lang: spec.Lang, root: canon})
	return ServerStatusResult{State: state, Detail: detail}
}

// SemanticTokens 返回 rel 的 gopls 语义 token。任何失败以 Status 表达，不返回 error。
func (s *Service) SemanticTokens(ctx context.Context, taskID, root, rel string) TokensResult {
	res := TokensResult{Legend: tokenCategories, Data: []uint32{}}
	status, hint := s.withDoc(ctx, taskID, root, rel, hotBudget, func(ctx context.Context, sess *session, doc *openDoc) error {
		var tok struct {
			Data []uint32 `json:"data"`
		}
		params := map[string]any{"textDocument": map[string]any{"uri": doc.uri}}
		if err := sess.client.call(ctx, "textDocument/semanticTokens/full", params, &tok); err != nil {
			return err
		}
		res.Data = normalizeTokens(sess.legendTypes, sess.legendMods, tok.Data)
		res.ContentHash = doc.hash
		return nil
	})
	res.Status, res.InstallHint = status, hint
	return res
}

// Hover 透传 gopls textDocument/hover 的 contents。line/character 为 UTF-16 坐标。
func (s *Service) Hover(ctx context.Context, taskID, root, rel string, line, character int) HoverResult {
	var res HoverResult
	status, hint := s.withDoc(ctx, taskID, root, rel, hotBudget, func(ctx context.Context, sess *session, doc *openDoc) error {
		var hov struct {
			Contents json.RawMessage `json:"contents"`
		}
		params := map[string]any{
			"textDocument": map[string]any{"uri": doc.uri},
			"position":     map[string]int{"line": line, "character": character},
		}
		if err := sess.client.call(ctx, "textDocument/hover", params, &hov); err != nil {
			return err
		}
		res.Contents = hov.Contents
		return nil
	})
	res.Status, res.InstallHint = status, hint
	return res
}

// withDoc 解析语言与 canonical root，在拉起进程前完成受限打开（禁锢 + 大小/类型短路），再获取 gopls、
// 同步文档并在 session 共享锁内执行 fn。冷启动等待预算 coldBudget，热态 RPC 预算 hot。
func (s *Service) withDoc(ctx context.Context, taskID, root, rel string, hot time.Duration, fn func(ctx context.Context, sess *session, doc *openDoc) error) (status Status, hint string) {
	spec, ok := specForPath(rel)
	if !ok {
		return StatusUnsupported, ""
	}
	if root == "" {
		return StatusUnavailable, ""
	}
	canon, err := filepath.EvalSymlinks(root)
	if err != nil {
		return StatusUnavailable, ""
	}
	f, abs, fi, err := openSource(canon, rel)
	if err != nil {
		return StatusUnsupported, ""
	}
	defer func() {
		if err := f.Close(); err != nil {
			log.Printf("lsp: close source %s: %v", abs, err)
		}
	}()

	s.mu.Lock()
	s.task2Root[taskID] = canon
	s.mu.Unlock()

	cctx, cancel := context.WithTimeout(ctx, coldBudget)
	defer cancel()
	sess, cold, err := s.pool.acquire(cctx, spec, canon)
	if err != nil {
		if errors.Is(err, errBinaryNotFound) {
			return StatusUnavailable, spec.InstallHint
		}
		return classify(err), ""
	}
	rctx := cctx
	if !cold {
		var cancelHot context.CancelFunc
		rctx, cancelHot = context.WithTimeout(cctx, hot)
		defer cancelHot()
	}
	err = sess.withSyncedDoc(rctx, f, abs, fi, func(doc *openDoc) error {
		return fn(rctx, sess, doc)
	})
	if err != nil {
		return classify(err), ""
	}
	return StatusOK, ""
}

// classify 把内部错误映射为 fail-open 状态：额度满、同步竞争与超时/取消为 warming，不支持为 unsupported，其余 unavailable。
func classify(err error) Status {
	switch {
	case errors.Is(err, errUnsupported):
		return StatusUnsupported
	case errors.Is(err, errCapacity), errors.Is(err, errSyncContended), errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
		return StatusWarming
	}
	return StatusUnavailable
}
