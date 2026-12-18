package api

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"ocdeck/internal/infrastructure/reviewignore"
)

// newReviewIgnoreConfigServer 镜像 newBranchPrefixServer：仅注入全局屏蔽规则 Store 的独立 Server。
func newReviewIgnoreConfigServer(t *testing.T, dataDir string) *httptest.Server {
	t.Helper()
	cfg := testConfig()
	s := &Server{
		cfg:       cfg,
		mux:       http.NewServeMux(),
		auth:      NewTokenAuthenticator(cfg.Token),
		wsClients: newWSClientRegistry(),
		webHub:    newWebHub(),
	}
	s.SetReviewIgnoreStore(reviewignore.LoadStore(dataDir))
	s.registerRoutes()
	ts := httptest.NewServer(s.mux)
	t.Cleanup(ts.Close)
	return ts
}

func TestReviewIgnoreConfig_GetDefaultEmpty(t *testing.T) {
	ts := newReviewIgnoreConfigServer(t, t.TempDir())
	resp, err := http.DefaultClient.Do(authedReq("GET", ts.URL+"/api/v1/config/review-ignore", ""))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET status = %d, want 200", resp.StatusCode)
	}
	if got := readBodyTrimmed(t, resp); got != `{"patterns":[]}` {
		t.Fatalf("GET body = %s, want {\"patterns\":[]}", got)
	}
}

// PUT 规范化后回显并落库；重启加载（新 Store）得到同一结果。
func TestReviewIgnoreConfig_PutNormalizesEchoesAndPersists(t *testing.T) {
	dataDir := t.TempDir()
	ts := newReviewIgnoreConfigServer(t, dataDir)

	resp, err := http.DefaultClient.Do(authedReq("PUT", ts.URL+"/api/v1/config/review-ignore",
		`{"patterns":["# c","*.snap"," *.snap ","/foo","a/foo","foo"]}`))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT status = %d, want 200", resp.StatusCode)
	}
	want := `{"patterns":["*.snap","/foo","a/foo","foo"]}`
	if got := readBodyTrimmed(t, resp); got != want {
		t.Fatalf("PUT body = %s, want %s", got, want)
	}

	reloaded := reviewignore.LoadStore(dataDir).Patterns()
	if !reflect.DeepEqual(reloaded, []string{"*.snap", "/foo", "a/foo", "foo"}) {
		t.Fatalf("reloaded patterns = %v", reloaded)
	}
}

// 校验拒绝 → 422（invalid_input），且不写盘：GET 仍为空。
func TestReviewIgnoreConfig_PutInvalidRejected422(t *testing.T) {
	ts := newReviewIgnoreConfigServer(t, t.TempDir())
	// 201 条互不相同的模式（去重后仍超限）。
	distinct := make([]string, 0, reviewignore.MaxPatterns+1)
	for i := 0; i <= reviewignore.MaxPatterns; i++ {
		distinct = append(distinct, fmt.Sprintf(`"p%d"`, i))
	}
	cases := map[string]string{
		"bad glob":      `{"patterns":["["]}`,
		"empty segment": `{"patterns":["a//b"]}`,
		"too long":      `{"patterns":["` + strings.Repeat("a", reviewignore.MaxPatternLen+1) + `"]}`,
		"too many":      `{"patterns":[` + strings.Join(distinct, ",") + `]}`,
		"malformed":     `not json`,
	}
	for name, body := range cases {
		resp, err := http.DefaultClient.Do(authedReq("PUT", ts.URL+"/api/v1/config/review-ignore", body))
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != http.StatusUnprocessableEntity {
			t.Fatalf("%s: PUT status = %d, want 422", name, resp.StatusCode)
		}
	}

	resp, err := http.DefaultClient.Do(authedReq("GET", ts.URL+"/api/v1/config/review-ignore", ""))
	if err != nil {
		t.Fatal(err)
	}
	if got := readBodyTrimmed(t, resp); got != `{"patterns":[]}` {
		t.Fatalf("after rejected PUTs GET = %s, want empty", got)
	}
}
