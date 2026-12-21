package lsp

import (
	"context"
	"ocdeck/internal/infrastructure/hostenv"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// negativeProbeTTL 是未找到语言服务器二进制时的负缓存时长。
const negativeProbeTTL = 60 * time.Second

type probeResult struct {
	path string
	at   time.Time
}

// prober 只探测、从不自动安装：task 有效 PATH → $GOPATH/bin → ~/go/bin → /opt/homebrew/bin → /usr/local/bin。
type prober struct {
	mu            sync.Mutex
	binary2Result map[string]probeResult
}

func newProber() *prober {
	return &prober{binary2Result: map[string]probeResult{}}
}

// locate 返回二进制绝对路径；未找到的结果缓存 negativeProbeTTL，期间不重复探测。
func (p *prober) locate(ctx context.Context, spec serverSpec) (path string, ok bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if r, hit := p.binary2Result[spec.Binary]; hit && (r.path != "" || time.Since(r.at) < negativeProbeTTL) {
		return r.path, r.path != ""
	}
	path = findBinary(ctx, spec.Binary)
	p.binary2Result[spec.Binary] = probeResult{path: path, at: time.Now()}
	return path, path != ""
}

// missing 只读最近一次探测结果：负缓存存在即视为未安装，不做探测也不随 TTL 过期（下次启动时再刷新）。
func (p *prober) missing(spec serverSpec) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	r, ok := p.binary2Result[spec.Binary]
	return ok && r.path == ""
}

func findBinary(ctx context.Context, name string) string {
	hostPath, _ := hostenv.Lookup("PATH")
	if p := lookIn(filepath.SplitList(hostPath), name); p != "" {
		return p
	}
	return lookIn([]string{goBinDir(ctx), homeGoBin(), "/opt/homebrew/bin", "/usr/local/bin"}, name)
}

func lookIn(dirs []string, name string) string {
	for _, dir := range dirs {
		if dir == "" {
			continue
		}
		if p := filepath.Join(dir, name); isExecutable(p) {
			return p
		}
	}
	return ""
}

func goBinDir(ctx context.Context) string {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "go", "env", "GOPATH").Output()
	if err != nil {
		return ""
	}
	gopath, _, _ := strings.Cut(strings.TrimSpace(string(out)), string(filepath.ListSeparator))
	if gopath == "" {
		return ""
	}
	return filepath.Join(gopath, "bin")
}

func homeGoBin() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, "go", "bin")
}

func isExecutable(path string) bool {
	fi, err := os.Stat(path)
	return err == nil && fi.Mode().IsRegular() && fi.Mode()&0o111 != 0
}
