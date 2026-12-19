package lsp

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestMain 让测试二进制以 gopls 名字（symlink）被拉起时充当受控 fake LSP 服务。
func TestMain(m *testing.M) {
	if filepath.Base(os.Args[0]) == "gopls" {
		runFakeGopls()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// fake 行为由环境变量控制：
//
//	LSP_FAKE_MODE: ""（正常）| crash（initialize 即退出）| slow（initialize 永不应答）|
//	               delay（initialize 延迟 1.5s 应答）| stall（initialize 后不再读取 stdin）|
//	               reverse（semtok 前先发 window/workDoneProgress/create 并等待应答）。
//	LSP_FAKE_STARTS: 设置时每次启动追加 "start" 与 "pid N" 两行，用于计数拉起次数与探测存活。
func runFakeGopls() {
	in := bufio.NewReader(os.Stdin)
	if p := os.Getenv("LSP_FAKE_STARTS"); p != "" {
		if f, err := os.OpenFile(p, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644); err == nil {
			_, _ = fmt.Fprintf(f, "start\npid %d\n", os.Getpid())
			_ = f.Close()
		}
	}
	mode := os.Getenv("LSP_FAKE_MODE")
	for {
		m, err := fakeRead(in)
		if err != nil {
			return
		}
		if mode == "stall" && m.Method == "initialized" {
			// 停止读取 stdin：后续 didOpen 将填满管道并阻塞。
			time.Sleep(time.Hour)
		}
		switch m.Method {
		case "initialize":
			switch mode {
			case "crash":
				os.Exit(3)
			case "slow":
				time.Sleep(time.Hour)
			case "delay":
				time.Sleep(1500 * time.Millisecond)
			}
			fakeReply(m.ID, map[string]any{"capabilities": map[string]any{
				"semanticTokensProvider": map[string]any{
					"legend": map[string]any{
						"tokenTypes":     []string{"namespace", "type", "parameter", "variable", "property", "function", "method", "keyword"},
						"tokenModifiers": []string{"definition", "readonly", "defaultLibrary", "interface"},
					},
				},
			}})
		case "textDocument/semanticTokens/full":
			if mode == "reverse" {
				fakeWrite(map[string]any{"jsonrpc": "2.0", "id": 900, "method": "window/workDoneProgress/create", "params": map[string]string{"token": "t"}})
				fakeAwaitReply(in, "900")
			}
			// 依次：funcDecl(0,0) / param(0,5) / keyword(1,0 丢弃) / builtinType(1,4)
			fakeReply(m.ID, map[string]any{"data": []uint32{0, 0, 4, 5, 1, 0, 5, 2, 2, 0, 1, 0, 3, 7, 0, 0, 4, 1, 1, 4}})
		case "textDocument/hover":
			fakeReply(m.ID, map[string]any{"contents": map[string]string{"kind": "markdown", "value": "fake"}})
		case "shutdown":
			fakeReply(m.ID, nil)
		case "exit":
			return
		}
	}
}

type fakeMsg struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
}

func fakeRead(r *bufio.Reader) (fakeMsg, error) {
	n := 0
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return fakeMsg{}, err
		}
		line = strings.TrimSpace(line)
		if line == "" {
			break
		}
		if v, ok := strings.CutPrefix(line, "Content-Length: "); ok {
			n, _ = strconv.Atoi(v)
		}
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(r, body); err != nil {
		return fakeMsg{}, err
	}
	var m fakeMsg
	err := json.Unmarshal(body, &m)
	return m, err
}

// fakeAwaitReply 读取直到收到指定 id 的应答（忽略其他消息）。
func fakeAwaitReply(r *bufio.Reader, id string) {
	for {
		m, err := fakeRead(r)
		if err != nil {
			os.Exit(4)
		}
		if m.Method == "" && string(m.ID) == id {
			return
		}
	}
}

func fakeReply(id json.RawMessage, result any) {
	fakeWrite(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
}

func fakeWrite(v any) {
	body, _ := json.Marshal(v)
	fmt.Fprintf(os.Stdout, "Content-Length: %d\r\n\r\n%s", len(body), body)
}
