package reviewignore

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
)

// 全局文件屏蔽规则存储（镜像 branchprefix.Store：内存快照 + 写 mutex 串行化「校验 → 原子写 → 快照替换」；
// 启动加载不拒绝启动，损坏降级为空规则 + 可观察 loadErr）。
//   - 配置文件 <dataDir>/review-ignore.json：临时文件 + 原子 rename、0600。
//   - 结构 {"patterns": [...]}；缺失文件 = 无全局规则。
const configFileName = "review-ignore.json"

type snapshot struct {
	patterns []string
	loadErr  error
}

// Store 必须经 LoadStore 构造。
type Store struct {
	dataDir string
	mu      sync.Mutex
	cur     atomic.Pointer[snapshot]
}

// LoadStore 加载全局规则：缺失 → 空；损坏（JSON 非法 / 规则非法）→ 空规则 + 日志 + loadErr。MUST NOT 启动失败。
func LoadStore(dataDir string) *Store {
	s := &Store{dataDir: dataDir}
	patterns, err := loadConfigFile(dataDir)
	if err != nil {
		log.Printf("warning: review ignore config load failed for %s: %v", dataDir, err)
	}
	if patterns == nil {
		// 快照恒为非 nil 切片：HTTP 回显为 [] 而非 null（与项目级端点一致）。
		patterns = []string{}
	}
	s.cur.Store(&snapshot{patterns: patterns, loadErr: err})
	return s
}

// Patterns 返回当前生效的全局规则快照（调用方只读，勿修改返回切片）。
func (s *Store) Patterns() []string {
	return s.cur.Load().patterns
}

// LoadError 返回启动加载错误（损坏降级时非 nil）。
func (s *Store) LoadError() error {
	return s.cur.Load().loadErr
}

// Put 规范化校验 → 原子写 → 快照替换。校验或写盘失败保持旧快照与旧文件；返回规范化后的规则。
func (s *Store) Put(lines []string) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	patterns, err := Normalize(lines)
	if err != nil {
		return nil, err
	}
	if err := saveConfigFile(s.dataDir, patterns); err != nil {
		return nil, err
	}
	s.cur.Store(&snapshot{patterns: patterns})
	return patterns, nil
}

type diskConfig struct {
	Patterns []string `json:"patterns"`
}

func configPath(dataDir string) string {
	return filepath.Join(dataDir, configFileName)
}

func loadConfigFile(dataDir string) ([]string, error) {
	path := configPath(dataDir)
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("read review ignore config %s: %w", path, err)
	}
	var cfg diskConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, fmt.Errorf("parse review ignore config %s: %w", path, err)
	}
	patterns, err := Normalize(cfg.Patterns)
	if err != nil {
		return nil, fmt.Errorf("review ignore config %s invalid: %w", path, err)
	}
	return patterns, nil
}

func saveConfigFile(dataDir string, patterns []string) error {
	data, err := json.MarshalIndent(diskConfig{Patterns: patterns}, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal review ignore config: %w", err)
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return fmt.Errorf("ensure data dir: %w", err)
	}
	tmp, err := os.CreateTemp(dataDir, ".review-ignore-tmp-*")
	if err != nil {
		return fmt.Errorf("create temp: %w", err)
	}
	if err := commitTemp(tmp, data, configPath(dataDir)); err != nil {
		if rmErr := os.Remove(tmp.Name()); rmErr != nil && !os.IsNotExist(rmErr) {
			return errors.Join(err, rmErr)
		}
		return err
	}
	return nil
}

// commitTemp 写入临时文件（0600）并原子 rename 到 dst；失败时文件句柄已关闭，由调用方清理临时文件。
func commitTemp(tmp *os.File, data []byte, dst string) error {
	if err := tmp.Chmod(0o600); err != nil {
		return errors.Join(fmt.Errorf("chmod temp: %w", err), tmp.Close())
	}
	if _, err := tmp.Write(data); err != nil {
		return errors.Join(fmt.Errorf("write temp: %w", err), tmp.Close())
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp: %w", err)
	}
	if err := os.Rename(tmp.Name(), dst); err != nil {
		return fmt.Errorf("rename temp: %w", err)
	}
	return nil
}
