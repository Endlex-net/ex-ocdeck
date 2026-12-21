package api

// 浏览模式文件列表 HTTP 形状（契约 §2.3）：{"files":[{"path"}]}，不携带 reviewState/fingerprint。

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"ocdeck/internal/application"
)

// filesBackend 让 GitFiles 返回固定路径列表。
type filesBackend struct {
	*mockGitBackend
}

func (b *filesBackend) GitFiles(_ context.Context, _ string) (application.GitFilesDTO, error) {
	return application.GitFilesDTO{Files: []application.GitFileEntry{{Path: "a.txt"}, {Path: "b/c.txt"}}}, nil
}

func TestGitAPI_Files_JsonShape(t *testing.T) {
	s := newGitAPIServer(t, &filesBackend{mockGitBackend: newMockGitBackend()})
	ts := httptest.NewServer(s.mux)
	defer ts.Close()

	resp, err := http.DefaultClient.Do(authedReq("GET", ts.URL+"/api/v1/tasks/tk1/git/files", ""))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}

	var top map[string][]map[string]any
	if err := json.Unmarshal(body, &top); err != nil {
		t.Fatalf("decode %s: %v", body, err)
	}
	if len(top) != 1 {
		t.Fatalf("top-level keys = %v, want only files", top)
	}
	var paths []string
	for _, f := range top["files"] {
		if len(f) != 1 {
			t.Fatalf("file entry keys = %v, want only path", f)
		}
		paths = append(paths, f["path"].(string))
	}
	if !reflect.DeepEqual(paths, []string{"a.txt", "b/c.txt"}) {
		t.Fatalf("paths = %v", paths)
	}
}
