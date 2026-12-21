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
	"sync"
	"testing"
	"time"
)

// fakeRefsDelay 让 decl 模式的 references 异步延迟应答，模拟跨包查询耗时。
const fakeRefsDelay = 1500 * time.Millisecond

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
//	               reverse（semtok 前先发 window/workDoneProgress/create 并等待应答）|
//	               decl（definition 回显点击位置，references 异步延迟应答）| use（definition 返回同文件 (0,5)）|
//	               ext（definition 返回库外 fmt 路径）| hovererr（definition 同 use，hover 返回 JSON-RPC error）。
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
			if mode == "hovererr" {
				fakeWrite(map[string]any{"jsonrpc": "2.0", "id": m.ID, "error": map[string]any{"code": -32603, "message": "boom"}})
			} else {
				fakeReply(m.ID, map[string]any{"contents": map[string]string{"kind": "markdown", "value": "fake"}})
			}
		case "textDocument/definition":
			fakeReply(m.ID, fakeDefinition(mode, m.Params))
		case "textDocument/references":
			if os.Getenv("LSP_FAKE_REFS") != "" {
				fakeReply(m.ID, fakeEnvLocs("LSP_FAKE_REFS"))
				break
			}
			// 异步应答：读循环不被阻塞，便于验证跳转在途时其他请求可并发。
			id, params := m.ID, m.Params
			go func() {
				time.Sleep(fakeRefsDelay)
				fakeReply(id, fakeReferences(params))
			}()
		case "textDocument/implementation":
			if os.Getenv("LSP_FAKE_IMPL_ERR") != "" {
				fakeWrite(map[string]any{"jsonrpc": "2.0", "id": m.ID, "error": map[string]any{"code": -32603, "message": "boom"}})
				break
			}
			if os.Getenv("LSP_FAKE_IMPL_DELAY") != "" {
				id := m.ID
				go func() {
					time.Sleep(fakeRefsDelay)
					fakeReply(id, fakeEnvLocs("LSP_FAKE_IMPL"))
				}()
				break
			}
			fakeReply(m.ID, fakeEnvLocs("LSP_FAKE_IMPL"))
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
	Params json.RawMessage `json:"params"`
}

// fakeParams 解析 definition/references 请求的文档与位置。
type fakeParams struct {
	TextDocument struct {
		URI string `json:"uri"`
	} `json:"textDocument"`
	Position wirePos `json:"position"`
}

func fakeLoc(uri string, start, end wirePos) wireLocation {
	return wireLocation{URI: uri, Range: wireRange{Start: start, End: end}}
}

// fakeDefinition: decl 回显点击位置（点击即声明）；use 返回同文件 (0,5)；ext 返回库外 fmt.Println 定义。
func fakeDefinition(mode string, raw json.RawMessage) any {
	var p fakeParams
	_ = json.Unmarshal(raw, &p)
	uri := p.TextDocument.URI
	switch mode {
	case "decl":
		return []wireLocation{fakeLoc(uri, p.Position, p.Position)}
	case "use", "hovererr":
		return []wireLocation{fakeLoc(uri, wirePos{Line: 0, Character: 5}, wirePos{Line: 0, Character: 9})}
	case "ext":
		return []wireLocation{fakeLoc("file:///usr/local/go/src/fmt/print.go", wirePos{Line: 10, Character: 5}, wirePos{Line: 10, Character: 12})}
	}
	return nil
}

// fakeEnvLocs 解码测试注入的 JSON 位置列表；环境变量为空时应答 null。
// LSP_FAKE_REFS 设置时 references 同步应答该列表；LSP_FAKE_IMPL 为 implementation 应答，
// LSP_FAKE_IMPL_ERR 令 implementation 返回 JSON-RPC error，LSP_FAKE_IMPL_DELAY 令其延迟应答。
func fakeEnvLocs(name string) []wireLocation {
	var locs []wireLocation
	_ = json.Unmarshal([]byte(os.Getenv(name)), &locs)
	return locs
}

// fakeReferences 在 decl 模式下返回：源文件 198 处、同包 _test.go 5 处、库外 1 处，用于验证测试过滤先于截断。
func fakeReferences(raw json.RawMessage) any {
	var p fakeParams
	_ = json.Unmarshal(raw, &p)
	src := p.TextDocument.URI
	testURI := strings.TrimSuffix(src, ".go") + "_test.go"
	locs := []wireLocation{fakeLoc("file:///usr/local/go/src/fmt/print.go", wirePos{Line: 3, Character: 1}, wirePos{Line: 3, Character: 4})}
	for i := range 198 {
		locs = append(locs, fakeLoc(src, wirePos{Line: i + 1, Character: 2}, wirePos{Line: i + 1, Character: 5}))
	}
	for i := range 5 {
		locs = append(locs, fakeLoc(testURI, wirePos{Line: i + 1, Character: 2}, wirePos{Line: i + 1, Character: 5}))
	}
	return locs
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

// fakeOutMu 串行化 stdout 写入：异步应答与读循环中的应答可能并发写出。
var fakeOutMu sync.Mutex

func fakeWrite(v any) {
	body, _ := json.Marshal(v)
	fakeOutMu.Lock()
	defer fakeOutMu.Unlock()
	fmt.Fprintf(os.Stdout, "Content-Length: %d\r\n\r\n%s", len(body), body)
}
