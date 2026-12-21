package lsp

import (
	"context"
	"errors"
	"log"
	"net/url"
	"ocdeck/internal/application/diffreview"
	"ocdeck/internal/infrastructure/hostenv"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// maxOpenDocs 是单个 gopls 会话内同时保持打开的文档上限，超出按 LRU didClose。
const maxOpenDocs = 64

// stopGrace 是 shutdown/exit 之后等待进程退出的宽限，超时强杀进程组。
const stopGrace = 2 * time.Second

// syncAttempts 是同步完成后又被并发改写时的重试次数，耗尽按 warming fail-open。
const syncAttempts = 2

var errSyncContended = errors.New("lsp: document changed during sync")

type sessionKey struct {
	lang string
	root string
}

// session 是一个已 initialize 的 gopls 进程（按 lang+canonicalRoot 唯一）。
type session struct {
	key         sessionKey
	cmd         *exec.Cmd
	client      *rpcClient
	exited      chan struct{}
	exitErr     error
	legendTypes []string
	legendMods  []string
	lastUsed    time.Time // 由 pool.mu 保护

	// mu 读写分离：文档同步（didOpen/didChange/didClose 与 docs 变更）独占写锁保证通知有序；
	// 请求在读锁内执行，RPC 期间文档状态固定（tokens 与 contentHash 对齐），只读请求之间可并发。
	mu   sync.RWMutex
	docs map[string]*openDoc
}

// openDoc 记录 gopls 中一个已打开文档的同步状态。
type openDoc struct {
	uri      string
	path     string
	version  int
	mtime    time.Time
	size     int64
	hash     string
	lastUsed atomic.Int64 // UnixNano；读路径在共享锁内更新，故用原子变量
}

// launch 拉起 gopls 并完成 initialize 握手。返回值非 nil 表示进程已启动（即使握手失败，进程也已被强杀回收），
// 调用方据此负责额度回收；返回 nil 仅表示未能启动进程。进程生命周期独立于 ctx（ctx 只约束握手）。
func launch(ctx context.Context, key sessionKey, spec serverSpec, bin string) (*session, error) {
	cmd := exec.CommandContext(context.WithoutCancel(ctx), bin, spec.Args...)
	cmd.Dir = key.root
	envKey2Value := hostenv.MergeSpawnEnv(map[string]string{"GOMEMLIMIT": "768MiB", "GOGC": "50"})
	for k, v := range envKey2Value {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	s := &session{key: key, cmd: cmd, exited: make(chan struct{}), docs: map[string]*openDoc{}}
	go func() {
		s.exitErr = cmd.Wait()
		close(s.exited)
	}()
	// 应答写入只受停滞计时器约束，不随启动预算取消。
	s.client = newRPCClient(context.WithoutCancel(ctx), stdout, stdin, s.kill)
	if err := s.initialize(ctx, spec); err != nil {
		s.kill()
		return s, err
	}
	return s, nil
}

// initialize 声明客户端能力与 legend 子集；响应无 semanticTokensProvider 视为 unsupported。
func (s *session) initialize(ctx context.Context, spec serverSpec) error {
	uri := fileURI(s.key.root)
	params := map[string]any{
		"processId": os.Getpid(),
		"rootUri":   uri,
		"workspaceFolders": []map[string]string{
			{"uri": uri, "name": filepath.Base(s.key.root)},
		},
		"capabilities": map[string]any{
			"workspace": map[string]any{"workspaceFolders": true},
			"textDocument": map[string]any{
				"synchronization": map[string]bool{"didSave": false},
				"semanticTokens": map[string]any{
					"requests":       map[string]bool{"full": true},
					"tokenTypes":     clientTokenTypes,
					"tokenModifiers": clientTokenModifiers,
					"formats":        []string{"relative"},
				},
				"hover": map[string]any{"contentFormat": []string{"markdown", "plaintext"}},
			},
		},
		"initializationOptions": spec.InitOptions,
	}
	var res struct {
		Capabilities struct {
			SemanticTokensProvider *struct {
				Legend struct {
					TokenTypes     []string `json:"tokenTypes"`
					TokenModifiers []string `json:"tokenModifiers"`
				} `json:"legend"`
			} `json:"semanticTokensProvider"`
		} `json:"capabilities"`
	}
	if err := s.client.call(ctx, "initialize", params, &res); err != nil {
		return err
	}
	if res.Capabilities.SemanticTokensProvider == nil {
		return errUnsupported
	}
	s.legendTypes = res.Capabilities.SemanticTokensProvider.Legend.TokenTypes
	s.legendMods = res.Capabilities.SemanticTokensProvider.Legend.TokenModifiers
	return s.client.notify(ctx, "initialized", map[string]any{})
}

// stop 优雅关停：shutdown → exit；握手或写入失败、或 stopGrace 内未退出则强杀进程组。
func (s *session) stop(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, stopGrace)
	defer cancel()
	if err := s.client.call(ctx, "shutdown", nil, nil); err != nil {
		s.kill()
		return
	}
	if err := s.client.notify(ctx, "exit", nil); err != nil {
		s.kill()
		return
	}
	select {
	case <-s.exited:
	case <-time.After(stopGrace):
		s.kill()
	}
}

// kill 强杀进程组并等待进程退出。进程组已不存在（ESRCH）属正常情况。
func (s *session) kill() {
	if err := syscall.Kill(-s.cmd.Process.Pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
		log.Printf("lsp: kill gopls process group %d: %v", s.cmd.Process.Pid, err)
	}
	<-s.exited
}

// isFresh 报告 abs 已同步且 (mtime,size) 与本次 stat 一致。只读，共享锁内可调用。
func (s *session) isFresh(abs string, fi os.FileInfo) bool {
	doc, ok := s.docs[abs]
	return ok && doc.mtime.Equal(fi.ModTime()) && doc.size == fi.Size()
}

// withSyncedDoc 保证 abs 与磁盘一致后，在共享锁内执行 fn。同步后若又被并发改写则重试，耗尽返回 errSyncContended。
func (s *session) withSyncedDoc(ctx context.Context, f *os.File, abs string, fi os.FileInfo, fn func(doc *openDoc) error) error {
	for range syncAttempts {
		if err := s.syncIfStale(ctx, f, abs, fi); err != nil {
			return err
		}
		if ran, err := s.runIfFresh(abs, fi, fn); ran {
			return err
		}
	}
	return errSyncContended
}

// syncIfStale 文档缺失或与磁盘不一致时在独占锁内同步；常态命中只取读锁。
func (s *session) syncIfStale(ctx context.Context, f *os.File, abs string, fi os.FileInfo) error {
	s.mu.RLock()
	fresh := s.isFresh(abs, fi)
	s.mu.RUnlock()
	if fresh {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.isFresh(abs, fi) {
		return nil
	}
	return s.syncDoc(ctx, f, abs, fi)
}

// runIfFresh 在读锁内执行 fn；文档已不新鲜时 ran=false。
func (s *session) runIfFresh(abs string, fi os.FileInfo, fn func(doc *openDoc) error) (ran bool, err error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if !s.isFresh(abs, fi) {
		return false, nil
	}
	doc := s.docs[abs]
	doc.lastUsed.Store(time.Now().UnixNano())
	return true, fn(doc)
}

// syncDoc 把磁盘内容同步到 gopls：新文档 didOpen；内容哈希变化时 didChange 全量。(mtime,size) 变化但哈希未变只刷新元数据。
// 经同一 FD 有界读取并规范化。调用方须持有 s.mu 写锁。
func (s *session) syncDoc(ctx context.Context, f *os.File, abs string, fi os.FileInfo) error {
	raw, err := readBounded(f, diffreview.FileEditMaxBytes)
	if err != nil {
		return err
	}
	if diffreview.IsBinaryBytes(raw) {
		return errUnsupported
	}
	text := normalizeSource(raw)
	hash := diffreview.SHA256Hex([]byte(text))
	doc, ok := s.docs[abs]
	switch {
	case !ok:
		if len(s.docs) >= maxOpenDocs {
			if err := s.closeLeastUsed(ctx); err != nil {
				return err
			}
		}
		doc = &openDoc{uri: fileURI(abs), path: abs, version: 1}
		err = s.client.notify(ctx, "textDocument/didOpen", map[string]any{"textDocument": map[string]any{
			"uri": doc.uri, "languageId": s.key.lang, "version": doc.version, "text": text,
		}})
		s.docs[abs] = doc
	case hash != doc.hash:
		doc.version++
		err = s.client.notify(ctx, "textDocument/didChange", map[string]any{
			"textDocument":   map[string]any{"uri": doc.uri, "version": doc.version},
			"contentChanges": []map[string]string{{"text": text}},
		})
	}
	if err != nil {
		return err
	}
	doc.mtime, doc.size, doc.hash = fi.ModTime(), fi.Size(), hash
	doc.lastUsed.Store(time.Now().UnixNano())
	return nil
}

func (s *session) closeLeastUsed(ctx context.Context) error {
	var oldest string
	var victim *openDoc
	for p, d := range s.docs {
		if victim == nil || d.lastUsed.Load() < victim.lastUsed.Load() {
			oldest, victim = p, d
		}
	}
	delete(s.docs, oldest)
	return s.client.notify(ctx, "textDocument/didClose", map[string]any{
		"textDocument": map[string]any{"uri": victim.uri},
	})
}

func fileURI(path string) string {
	return (&url.URL{Scheme: "file", Path: path}).String()
}
