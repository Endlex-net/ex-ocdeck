package api

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func readBodyTrimmed(t *testing.T, resp *http.Response) string {
	t.Helper()
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(b))
}

// GET git/human-ops 形状（契约 §2.4.1）：{"ops":[...]}，空时为 [] 而非 null。
// DELETE git/human-ops：body 可选，缺失或 paths 为空 = 清空，204 无响应体。
func TestHumanOpsAPI_ListShapeAndClear(t *testing.T) {
	s, _ := newDiffReviewAPIServer(t)
	ts := httptest.NewServer(s.mux)
	defer ts.Close()

	resp, err := http.DefaultClient.Do(authedReq("GET", ts.URL+"/api/v1/tasks/t1/git/human-ops", ""))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list status = %d, want 200", resp.StatusCode)
	}
	if got := readBodyTrimmed(t, resp); got != `{"ops":[]}` {
		t.Fatalf("list body = %s, want {\"ops\":[]}", got)
	}

	for _, body := range []string{"", `{"paths":["a.go"]}`, `{"paths":[]}`} {
		resp, err := http.DefaultClient.Do(authedReq("DELETE", ts.URL+"/api/v1/tasks/t1/git/human-ops", body))
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != http.StatusNoContent {
			t.Fatalf("DELETE body=%q status = %d, want 204", body, resp.StatusCode)
		}
		resp.Body.Close()
	}
}

// review-ignore 形状（契约 §2.5.3）：{"patterns":[...]}；空列表为 []；非法 JSON → invalid_input(422)。
func TestReviewIgnoreAPI_GetPutShape(t *testing.T) {
	s := newGitAPIServer(t, newMockGitBackend())
	ts := httptest.NewServer(s.mux)
	defer ts.Close()

	resp, err := http.DefaultClient.Do(authedReq("GET", ts.URL+"/api/v1/projects/p1/review-ignore", ""))
	if err != nil {
		t.Fatal(err)
	}
	if got := readBodyTrimmed(t, resp); got != `{"patterns":[]}` {
		t.Fatalf("GET body = %s, want {\"patterns\":[]}", got)
	}

	// 根锚定语法原样往返：/foo 仅锚定仓库根，a/foo 为路径，foo 为任意层 basename（契约 §2.5.2）。
	resp, err = http.DefaultClient.Do(authedReq("PUT", ts.URL+"/api/v1/projects/p1/review-ignore", `{"patterns":["*.snap","/foo","a/foo","foo"]}`))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT status = %d, want 200", resp.StatusCode)
	}
	if got := readBodyTrimmed(t, resp); got != `{"patterns":["*.snap","/foo","a/foo","foo"]}` {
		t.Fatalf("PUT body = %s", got)
	}

	resp, err = http.DefaultClient.Do(authedReq("PUT", ts.URL+"/api/v1/projects/p1/review-ignore", `not json`))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("malformed PUT status = %d, want 422 (invalid_input)", resp.StatusCode)
	}
	resp.Body.Close()
}
