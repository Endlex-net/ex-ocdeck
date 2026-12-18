package api

// diff reviewed 三态 HTTP 面（契约 §2.2）：PUT 409 携带当前 reviewState/fingerprint；DELETE 返回 204。

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"ocdeck/internal/application"
)

// reviewedConflictBackend 让 MarkGitReviewed 恒返回指纹不一致的 409 载荷。
type reviewedConflictBackend struct {
	*mockGitBackend
}

func (b *reviewedConflictBackend) MarkGitReviewed(_ context.Context, _, _, _, _ string) (application.GitReviewedDTO, error) {
	return application.GitReviewedDTO{}, application.NewOpErr(application.CodeConflict,
		&application.GitReviewedConflictError{ReviewState: application.ReviewStateOutdated, Fingerprint: "fp-now"})
}

func TestGitAPI_ReviewedPut_Conflict409CarriesState(t *testing.T) {
	s := newGitAPIServer(t, &reviewedConflictBackend{mockGitBackend: newMockGitBackend()})
	ts := httptest.NewServer(s.mux)
	defer ts.Close()

	body := `{"scope":"working","path":"a.txt","expectedFingerprint":"fp-old"}`
	resp, err := http.DefaultClient.Do(authedReq("PUT", ts.URL+"/api/v1/tasks/tk1/git/reviewed", body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("status = %d, want 409", resp.StatusCode)
	}
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Error       struct{ Code, Message string } `json:"error"`
		ReviewState string                         `json:"reviewState"`
		Fingerprint string                         `json:"fingerprint"`
	}
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("decode %s: %v", raw, err)
	}
	if got.Error.Code != "conflict" || !strings.Contains(got.Error.Message, "diff changed") {
		t.Fatalf("error envelope = %+v", got.Error)
	}
	if got.ReviewState != application.ReviewStateOutdated || got.Fingerprint != "fp-now" {
		t.Fatalf("conflict state = %q/%q, want outdated/fp-now", got.ReviewState, got.Fingerprint)
	}
}

func TestGitAPI_ReviewedDelete_NoContent(t *testing.T) {
	s := newGitAPIServer(t, newMockGitBackend())
	ts := httptest.NewServer(s.mux)
	defer ts.Close()

	resp, err := http.DefaultClient.Do(authedReq("DELETE", ts.URL+"/api/v1/tasks/tk1/git/reviewed?scope=working&path=a.txt", ""))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", resp.StatusCode)
	}
}
