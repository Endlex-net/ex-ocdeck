package lsp

import (
	"context"
	"errors"
	"slices"
	"sort"
	"sync"
	"time"
)

const (
	maxActive     = 2
	idleTimeout   = 10 * time.Minute
	coldBudget    = 10 * time.Second
	hotBudget     = 3 * time.Second
	crashWindow   = 5 * time.Minute
	crashLimit    = 3
	crashCooldown = 5 * time.Minute
)

var (
	errUnsupported    = errors.New("lsp: unsupported")
	errBinaryNotFound = errors.New("lsp: language server binary not found")
	errCoolingDown    = errors.New("lsp: crash cooldown")
	errCapacity       = errors.New("lsp: process capacity exhausted")
	errStale          = errors.New("lsp: start superseded by release")
	errPoolClosed     = errors.New("lsp: pool closed")
)

// startCall 是同一 key 的并发启动合并（singleflight）。
type startCall struct {
	done    chan struct{}
	sess    *session
	err     error
	cancel  context.CancelFunc
	waiters int    // 由 pool.mu 保护
	rootGen uint64 // 启动时 root 的代际，释放后过期
	epoch   uint64 // 启动时全局代际，releaseAll/关停后过期
}

// pool 按 (lang, canonicalRoot) 懒启动 gopls。额度 maxActive 限制的是实际 gopls 进程数：
// 启动中、运行中、以及已淘汰/已摘除但尚未退出的进程都占额度，额度满时新启动返回 errCapacity（warming）。
type pool struct {
	probe       *prober
	mu          sync.Mutex
	closed      bool
	epoch       uint64
	rootGen     map[string]uint64
	procs       int
	sessions    map[sessionKey]*session
	starts      map[sessionKey]*startCall
	crashes     map[sessionKey][]time.Time
	cooldown    map[sessionKey]time.Time
	unsupported map[sessionKey]bool
	startWG     sync.WaitGroup
}

func newPool() *pool {
	return &pool{
		probe:       newProber(),
		rootGen:     map[string]uint64{},
		sessions:    map[sessionKey]*session{},
		starts:      map[sessionKey]*startCall{},
		crashes:     map[sessionKey][]time.Time{},
		cooldown:    map[sessionKey]time.Time{},
		unsupported: map[sessionKey]bool{},
	}
}

// acquire 返回可用会话。cold 为 true 表示本次等待了启动（或合并到进行中的启动）。
// ctx 结束且无其他等待者时取消后台启动；有等待者时启动继续，供其复用。
func (p *pool) acquire(ctx context.Context, spec serverSpec, root string) (sess *session, cold bool, err error) {
	key := sessionKey{lang: spec.Lang, root: root}
	p.mu.Lock()
	if s, ok := p.sessions[key]; ok && s.client.alive() {
		s.lastUsed = time.Now()
		p.mu.Unlock()
		return s, false, nil
	}
	if p.closed {
		p.mu.Unlock()
		return nil, false, errPoolClosed
	}
	if p.unsupported[key] {
		p.mu.Unlock()
		return nil, false, errUnsupported
	}
	if time.Now().Before(p.cooldown[key]) {
		p.mu.Unlock()
		return nil, false, errCoolingDown
	}
	call, ok := p.starts[key]
	if !ok {
		if p.procs >= maxActive {
			// 已摘除但未退出的进程仍占额度，退出后即释放；此时不再淘汰健康会话，避免并发请求连环误杀。
			// exiting = procs - 运行中会话 - 启动中会话，恒等于已摘除未 reap 的进程数。
			if p.procs == len(p.sessions)+len(p.starts) {
				p.evictLRULocked(ctx)
			}
			p.mu.Unlock()
			return nil, false, errCapacity
		}
		p.procs++
		sctx, cancel := context.WithCancel(context.WithoutCancel(ctx))
		call = &startCall{done: make(chan struct{}), cancel: cancel, rootGen: p.rootGen[root], epoch: p.epoch}
		p.starts[key] = call
		p.startWG.Add(1)
		go p.runStart(sctx, key, spec, call)
	}
	call.waiters++
	p.mu.Unlock()

	select {
	case <-call.done:
		return call.sess, true, call.err
	case <-ctx.Done():
		p.mu.Lock()
		call.waiters--
		if call.waiters == 0 {
			call.cancel()
		}
		p.mu.Unlock()
		return nil, true, ctx.Err()
	}
}

// evictLRULocked 额度满时摘除最久未用的运行中会话并异步停止；其进程退出前仍占额度。调用方持有 p.mu。
func (p *pool) evictLRULocked(ctx context.Context) {
	var oldestKey sessionKey
	var oldest *session
	for k, s := range p.sessions {
		if oldest == nil || s.lastUsed.Before(oldest.lastUsed) {
			oldestKey, oldest = k, s
		}
	}
	if oldest == nil {
		return
	}
	delete(p.sessions, oldestKey)
	go oldest.stop(context.WithoutCancel(ctx))
}

func (p *pool) runStart(ctx context.Context, key sessionKey, spec serverSpec, call *startCall) {
	defer p.startWG.Done()
	ctx, cancel := context.WithTimeout(ctx, coldBudget)
	defer cancel()
	var sess *session
	err := errBinaryNotFound
	if bin, ok := p.probe.locate(ctx, spec); ok {
		sess, err = launch(ctx, key, spec, bin)
	}

	var victim *session
	p.mu.Lock()
	delete(p.starts, key)
	if sess == nil {
		p.procs--
	} else {
		go p.reap(sess)
	}
	switch {
	case err == nil && (p.closed || p.rootGen[key.root] != call.rootGen || p.epoch != call.epoch):
		// 启动期间已被释放/关停：不入池，立即回收。
		victim = sess
		err = errStale
	case err == nil:
		sess.lastUsed = time.Now()
		p.sessions[key] = sess
		go p.watch(key, sess)
	case errors.Is(err, errUnsupported):
		p.unsupported[key] = true
	case errors.Is(err, errBinaryNotFound), errors.Is(err, context.Canceled):
		// 未找到由 prober 负缓存节流；无等待者取消的启动不计入熔断。
	default:
		p.recordCrashLocked(key, time.Now())
	}
	call.err = err
	if err == nil {
		call.sess = sess
	}
	close(call.done)
	p.mu.Unlock()

	if victim != nil {
		victim.stop(ctx)
	}
}

// reap 在进程真正退出后释放额度。
func (p *pool) reap(s *session) {
	<-s.exited
	p.mu.Lock()
	p.procs--
	p.mu.Unlock()
}

// watch 监听会话进程退出；仍在表内的会话意外退出计为一次崩溃，主动摘除的不计。
func (p *pool) watch(key sessionKey, s *session) {
	<-s.client.done
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.sessions[key] == s {
		delete(p.sessions, key)
		p.recordCrashLocked(key, time.Now())
	}
}

// recordCrashLocked 记录崩溃；滚动窗口内达到 crashLimit 次则冷却 crashCooldown。调用方持有 p.mu。
func (p *pool) recordCrashLocked(key sessionKey, now time.Time) {
	var recent []time.Time
	for _, t := range append(p.crashes[key], now) {
		if now.Sub(t) < crashWindow {
			recent = append(recent, t)
		}
	}
	if len(recent) >= crashLimit {
		p.cooldown[key] = now.Add(crashCooldown)
		recent = nil
	}
	p.crashes[key] = recent
}

// drop 摘除满足 pred 的会话并逐个停止（停止不持锁，避免阻塞其他请求）。
func (p *pool) drop(ctx context.Context, pred func(sessionKey, *session) bool) {
	var victims []*session
	p.mu.Lock()
	for k, s := range p.sessions {
		if pred(k, s) {
			delete(p.sessions, k)
			victims = append(victims, s)
		}
	}
	p.mu.Unlock()
	for _, s := range victims {
		s.stop(ctx)
	}
}

func (p *pool) sweep(ctx context.Context, now time.Time) {
	p.drop(ctx, func(_ sessionKey, s *session) bool {
		return now.Sub(s.lastUsed) >= idleTimeout
	})
}

const (
	detailWorktree     = "worktree 不可用"
	detailNotInstalled = "gopls 未安装"
	detailCrashed      = "gopls 进程刚崩溃"
	detailCooling      = "gopls 连续崩溃，熔断冷却中"
	detailNoSupport    = "工作区不受 gopls 支持"
)

// state 只读返回 key 的状态，不触发启动。优先级：存活会话 > 启动在途 > 进程已退出未摘除 > 不支持 > 熔断冷却 > 刚崩溃 > 空闲。
func (p *pool) state(key sessionKey) (state ServerState, detail string) {
	now := time.Now()
	p.mu.Lock()
	defer p.mu.Unlock()
	s, hasSess := p.sessions[key]
	switch {
	case hasSess && s.client.alive():
		return ServerReady, ""
	case p.starts[key] != nil:
		return ServerWarming, ""
	case hasSess:
		return ServerUnavailable, detailCrashed
	case p.unsupported[key]:
		return ServerUnavailable, detailNoSupport
	case now.Before(p.cooldown[key]):
		return ServerUnavailable, detailCooling
	case slices.ContainsFunc(p.crashes[key], func(t time.Time) bool { return now.Sub(t) < crashWindow }):
		return ServerUnavailable, detailCrashed
	}
	return ServerIdle, ""
}

// processes 复制运行中会话的 (pid, root)。仅在 p.mu 内读内存表，调用方据此做系统采集时不持锁。
func (p *pool) processes() []ProcessInfo {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]ProcessInfo, 0, len(p.sessions))
	for k, s := range p.sessions {
		out = append(out, ProcessInfo{PID: s.cmd.Process.Pid, Root: k.root})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].PID < out[j].PID })
	return out
}

// releaseRoot 递增该 root 代际使在途启动过期，并停止其运行中会话。
func (p *pool) releaseRoot(ctx context.Context, root string) {
	p.mu.Lock()
	p.rootGen[root]++
	p.mu.Unlock()
	p.drop(ctx, func(k sessionKey, _ *session) bool { return k.root == root })
}

// releaseAll 递增全局代际使所有在途启动过期，并停止全部运行中会话。
func (p *pool) releaseAll(ctx context.Context) {
	p.mu.Lock()
	p.epoch++
	p.mu.Unlock()
	p.drop(ctx, func(sessionKey, *session) bool { return true })
}

// close 关停：拒绝新启动，取消在途启动并等待其收尾，再全量停止运行中会话。
func (p *pool) close(ctx context.Context) {
	p.mu.Lock()
	p.closed = true
	for _, c := range p.starts {
		c.cancel()
	}
	p.mu.Unlock()
	p.startWG.Wait()
	p.releaseAll(ctx)
}
