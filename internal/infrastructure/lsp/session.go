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
	"syscall"
	"time"
)

// maxOpenDocs 是单个 gopls 会话内同时保持打开的文档上限，超出按 LRU didClose。
const maxOpenDocs = 64

// stopGrace 是 shutdown/exit 之后等待进程退出的宽限，超时强杀进程组。
const stopGrace = 2 * time.Second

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

	mu   sync.Mutex // 串行化文档同步与请求，保证 version 与返回 tokens 对齐
	docs map[string]*openDoc
}

// openDoc 记录 gopls 中一个已打开文档的同步状态。
type openDoc struct {
	uri      string
	version  int
	mtime    time.Time
	size     int64
	hash     string
	lastUsed time.Time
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

// syncDoc 让 gopls 中的文档与磁盘一致。(mtime,size) 未变直接复用已知 hash；变化时经同一 FD 有界读取、规范化，
// contentHash 不同则先发 didChange 全量，再返回最新文档状态。调用方须持有 s.mu。
func (s *session) syncDoc(ctx context.Context, f *os.File, abs string, fi os.FileInfo) (*openDoc, error) {
	doc, ok := s.docs[abs]
	if ok && doc.mtime.Equal(fi.ModTime()) && doc.size == fi.Size() {
		doc.lastUsed = time.Now()
		return doc, nil
	}
	raw, err := readBounded(f, diffreview.FileEditMaxBytes)
	if err != nil {
		return nil, err
	}
	if diffreview.IsBinaryBytes(raw) {
		return nil, errUnsupported
	}
	text := normalizeSource(raw)
	hash := diffreview.SHA256Hex([]byte(text))
	switch {
	case !ok:
		if len(s.docs) >= maxOpenDocs {
			if err := s.closeLeastUsed(ctx); err != nil {
				return nil, err
			}
		}
		doc = &openDoc{uri: fileURI(abs), version: 1}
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
		return nil, err
	}
	doc.mtime, doc.size, doc.hash, doc.lastUsed = fi.ModTime(), fi.Size(), hash, time.Now()
	return doc, nil
}

func (s *session) closeLeastUsed(ctx context.Context) error {
	var oldest string
	var victim *openDoc
	for p, d := range s.docs {
		if victim == nil || d.lastUsed.Before(victim.lastUsed) {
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
