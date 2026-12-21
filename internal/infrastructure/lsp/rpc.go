package lsp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	errClientClosed = errors.New("lsp: client closed")
	errBadFrame     = errors.New("lsp: frame without Content-Length")
	errWriteStalled = errors.New("lsp: stdin write stalled")
)

// writeStallTimeout 是单次 stdin 写入的期限。超时或请求预算结束仍未写完，即判定 gopls 已停止读取：
// 关闭写端并强杀进程组。写锁被永久占用时这是唯一出路，因为进程已不可信。
const writeStallTimeout = 5 * time.Second

// rpcClient 是手写的 stdio JSON-RPC 2.0 客户端（Content-Length 帧）。
// 请求 id 单调递增；gopls 发起的带 id 反向请求统一回空成功结果。
type rpcClient struct {
	w         io.WriteCloser
	wmu       sync.Mutex
	onStall   func()
	stallOnce sync.Once

	mu      sync.Mutex
	nextID  int64
	pending map[int64]chan rpcMessage
	done    chan struct{}
}

type rpcMessage struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

// rpcOut 是客户端发出的请求或通知；ID 为空时由 omitempty 省略（通知）。
type rpcOut struct {
	JSONRPC string `json:"jsonrpc"`
	ID      any    `json:"id,omitempty"`
	Method  string `json:"method,omitempty"`
	Params  any    `json:"params,omitempty"`
}

// rpcReply 是对 gopls 反向请求的应答；Result 为 nil 时必须编码为 null，因此不加 omitempty。
type rpcReply struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result"`
}

// newRPCClient 的 onStall 在写入停滞时调用（由 session 注入强杀），保证写端被关闭后进程必然退出。
func newRPCClient(ctx context.Context, r io.Reader, w io.WriteCloser, onStall func()) *rpcClient {
	c := &rpcClient{w: w, onStall: onStall, pending: map[int64]chan rpcMessage{}, done: make(chan struct{})}
	go c.readLoop(ctx, bufio.NewReader(r))
	return c
}

func (c *rpcClient) alive() bool {
	select {
	case <-c.done:
		return false
	default:
		return true
	}
}

// call 发送请求并等待应答。ctx 结束时异步发 $/cancelRequest 并返回 ctx.Err()。
func (c *rpcClient) call(ctx context.Context, method string, params, result any) error {
	ch := make(chan rpcMessage, 1)
	c.mu.Lock()
	c.nextID++
	id := c.nextID
	c.pending[id] = ch
	c.mu.Unlock()

	if err := c.write(ctx, rpcOut{JSONRPC: "2.0", ID: id, Method: method, Params: params}); err != nil {
		c.forget(id)
		return err
	}
	select {
	case msg := <-ch:
		if msg.Error != nil {
			return fmt.Errorf("%s: %s", method, msg.Error.Message)
		}
		if result == nil {
			return nil
		}
		return json.Unmarshal(msg.Result, result)
	case <-ctx.Done():
		c.forget(id)
		go c.notifyCancel(context.WithoutCancel(ctx), id)
		return ctx.Err()
	case <-c.done:
		c.forget(id)
		return errClientClosed
	}
}

// notifyCancel 异步发送 $/cancelRequest，不阻塞已超时的调用方；写阻塞由 write 的停滞监督兜底。
func (c *rpcClient) notifyCancel(ctx context.Context, id int64) {
	if err := c.notify(ctx, "$/cancelRequest", map[string]int64{"id": id}); err != nil {
		log.Printf("lsp: send $/cancelRequest %d: %v", id, err)
	}
}

func (c *rpcClient) notify(ctx context.Context, method string, params any) error {
	return c.write(ctx, rpcOut{JSONRPC: "2.0", Method: method, Params: params})
}

func (c *rpcClient) forget(id int64) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
}

// write 在期限内完成一帧写入。写协程不会泄漏：停滞时 stall 关闭写端，阻塞的写与排队的写都会以错误返回。
// 超时或 ctx 结束时视为停滞，直接绕过 wmu 处理（写锁可能正被阻塞写占用）。
func (c *rpcClient) write(ctx context.Context, v any) error {
	body, err := json.Marshal(v)
	if err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() {
		c.wmu.Lock()
		defer c.wmu.Unlock()
		_, err := fmt.Fprintf(c.w, "Content-Length: %d\r\n\r\n%s", len(body), body)
		done <- err
	}()
	timer := time.NewTimer(writeStallTimeout)
	defer timer.Stop()
	select {
	case err := <-done:
		return err
	case <-timer.C:
	case <-ctx.Done():
	}
	c.stall()
	return errWriteStalled
}

// stall 关闭写端并调用 onStall 强杀进程组；多次触发只执行一次。
func (c *rpcClient) stall() {
	c.stallOnce.Do(func() {
		if err := c.w.Close(); err != nil {
			log.Printf("lsp: close stalled stdin: %v", err)
		}
		c.onStall()
	})
}

// readLoop 持续消费 stdout；应答写失败说明连接已断，直接退出并关闭 done。
func (c *rpcClient) readLoop(ctx context.Context, r *bufio.Reader) {
	defer close(c.done)
	for {
		body, err := readFrame(r)
		if err != nil {
			return
		}
		var msg rpcMessage
		if err := json.Unmarshal(body, &msg); err != nil {
			continue
		}
		switch {
		case msg.Method != "" && msg.ID != nil:
			reply := rpcReply{JSONRPC: "2.0", ID: msg.ID, Result: reverseResult(msg.Method, msg.Params)}
			if err := c.write(ctx, reply); err != nil {
				return
			}
		case msg.Method != "":
			// 通知（window/logMessage、publishDiagnostics 等）不消费。
		case msg.ID != nil:
			c.deliver(msg)
		}
	}
}

func (c *rpcClient) deliver(msg rpcMessage) {
	var id int64
	if err := json.Unmarshal(msg.ID, &id); err != nil {
		return
	}
	c.mu.Lock()
	ch := c.pending[id]
	delete(c.pending, id)
	c.mu.Unlock()
	if ch != nil {
		ch <- msg
	}
}

// reverseResult 为 gopls 反向请求构造空成功结果：workspace/configuration 按 items 数回 null 数组，其余回 null。
func reverseResult(method string, params json.RawMessage) any {
	if method != "workspace/configuration" {
		return nil
	}
	var p struct {
		Items []json.RawMessage `json:"items"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil
	}
	return make([]any, len(p.Items))
}

func readFrame(r *bufio.Reader) ([]byte, error) {
	n := -1
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return nil, err
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			break
		}
		if k, v, ok := strings.Cut(line, ":"); ok && strings.EqualFold(strings.TrimSpace(k), "Content-Length") {
			if n, err = strconv.Atoi(strings.TrimSpace(v)); err != nil {
				return nil, err
			}
		}
	}
	if n < 0 {
		return nil, errBadFrame
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(r, body); err != nil {
		return nil, err
	}
	return body, nil
}
