package reviewignore

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestStore_MissingFileIsEmptyWithoutError(t *testing.T) {
	s := LoadStore(t.TempDir())
	if got := s.Patterns(); len(got) != 0 {
		t.Fatalf("patterns = %v, want empty", got)
	}
	if err := s.LoadError(); err != nil {
		t.Fatalf("LoadError = %v, want nil for missing file", err)
	}
}

// Put 规范化（去注释/空行/首尾空白/重复）→ 原子写（0600）→ 重启加载得到同一结果。
func TestStore_PutNormalizesPersistsAndReloads(t *testing.T) {
	dir := t.TempDir()
	s := LoadStore(dir)

	got, err := s.Put([]string{"# comment", "", "  *.snap  ", "*.snap", "/foo"})
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	want := []string{"*.snap", "/foo"}
	if !reflect.DeepEqual(got, want) || !reflect.DeepEqual(s.Patterns(), want) {
		t.Fatalf("Put returned %v, snapshot %v; want %v", got, s.Patterns(), want)
	}

	info, err := os.Stat(filepath.Join(dir, configFileName))
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("config perm = %o, want 0600", perm)
	}

	if reloaded := LoadStore(dir).Patterns(); !reflect.DeepEqual(reloaded, want) {
		t.Fatalf("reloaded = %v, want %v", reloaded, want)
	}
}

// 清空合法：Put 空列表落库为 []，重启后为空且无错误。
func TestStore_PutEmptyClearsAndReloadsEmpty(t *testing.T) {
	dir := t.TempDir()
	s := LoadStore(dir)
	if _, err := s.Put([]string{"*.snap"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Put(nil); err != nil {
		t.Fatalf("Put(nil): %v", err)
	}
	reloaded := LoadStore(dir)
	if len(reloaded.Patterns()) != 0 || reloaded.LoadError() != nil {
		t.Fatalf("after clear: patterns=%v err=%v", reloaded.Patterns(), reloaded.LoadError())
	}
}

// 非法输入拒绝且保持旧快照与旧文件（先校验后写盘）。
func TestStore_PutInvalidKeepsOldSnapshotAndFile(t *testing.T) {
	dir := t.TempDir()
	s := LoadStore(dir)
	if _, err := s.Put([]string{"*.snap"}); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(filepath.Join(dir, configFileName))
	if err != nil {
		t.Fatal(err)
	}

	cases := map[string][]string{
		"bad glob":      {"["},
		"empty segment": {"a//b"},
		"too long":      {strings.Repeat("a", MaxPatternLen+1)},
		"too many":      manyPatterns(MaxPatterns + 1),
	}
	for name, lines := range cases {
		if _, err := s.Put(lines); err == nil {
			t.Fatalf("%s: Put accepted invalid input", name)
		}
	}
	if got := s.Patterns(); !reflect.DeepEqual(got, []string{"*.snap"}) {
		t.Fatalf("snapshot changed after rejected Put: %v", got)
	}
	after, err := os.ReadFile(filepath.Join(dir, configFileName))
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("file changed after rejected Put")
	}
}

// 损坏 JSON：启动不失败，降级为空规则并暴露 loadErr（镜像 branchprefix 降级语义）。
func TestStore_CorruptJSONDegradesToEmpty(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, configFileName), []byte("{corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	s := LoadStore(dir)
	if len(s.Patterns()) != 0 {
		t.Fatalf("corrupt config patterns = %v, want empty", s.Patterns())
	}
	if s.LoadError() == nil {
		t.Fatal("corrupt config: LoadError is nil, want observable error")
	}
}

// 磁盘上的非法规则（如未闭合字符类）同样整体降级，不部分生效。
func TestStore_InvalidPatternOnDiskDegradesWhole(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, configFileName), []byte(`{"patterns":["*.snap","["]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	s := LoadStore(dir)
	if len(s.Patterns()) != 0 {
		t.Fatalf("invalid config partially applied: %v", s.Patterns())
	}
	if s.LoadError() == nil {
		t.Fatal("invalid config: LoadError is nil")
	}
}

func manyPatterns(n int) []string {
	out := make([]string, 0, n)
	for i := 0; i < n; i++ {
		out = append(out, "p"+strings.Repeat("x", i%7)+string(rune('a'+i%26))+strings.Repeat("y", i/26))
	}
	return out
}
