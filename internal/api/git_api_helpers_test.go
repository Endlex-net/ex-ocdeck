package api

import (
	"context"
	"testing"

	"ocdeck/internal/application"
)

// mockGitBackend 注入 git 方法的 TaskBackend（git API 测试基座）。
type mockGitBackend struct {
	*fakeTaskBackend
	statusFn func(ctx context.Context, taskID, scope string) (application.GitStatusDTO, error)
	diffFn   func(ctx context.Context, taskID, scope, path string) (application.GitDiffDTO, error)
}

func newMockGitBackend() *mockGitBackend {
	return &mockGitBackend{fakeTaskBackend: &fakeTaskBackend{}}
}

func (m *mockGitBackend) GitStatus(ctx context.Context, taskID, scope string) (application.GitStatusDTO, error) {
	if m.statusFn != nil {
		return m.statusFn(ctx, taskID, scope)
	}
	return application.GitStatusDTO{}, nil
}

func (m *mockGitBackend) GitDiff(ctx context.Context, taskID, scope, path string) (application.GitDiffDTO, error) {
	if m.diffFn != nil {
		return m.diffFn(ctx, taskID, scope, path)
	}
	return application.GitDiffDTO{}, nil
}

// gitTaskBackend 为 env/task API 测试提供可返回固定 TaskRow 的 TaskBackend。
type gitTaskBackend struct {
	*fakeTaskBackend
	tasks    map[string]application.TaskRow
	statusFn func(ctx context.Context, taskID string) string
}

func newGitTaskBackend(rows ...application.TaskRow) *gitTaskBackend {
	g := &gitTaskBackend{
		fakeTaskBackend: &fakeTaskBackend{},
		tasks:           map[string]application.TaskRow{},
	}
	for _, r := range rows {
		g.tasks[r.ID] = r
	}
	return g
}

func (g *gitTaskBackend) Get(ctx context.Context, taskID string) (application.TaskRow, error) {
	r, ok := g.tasks[taskID]
	if !ok {
		return application.TaskRow{}, &application.OpError{Code: "not_found", Err: errNotFound(taskID)}
	}
	return r, nil
}

func (g *gitTaskBackend) List(ctx context.Context, projectID string) ([]application.TaskRow, error) {
	var out []application.TaskRow
	for _, r := range g.tasks {
		if r.ProjectID == projectID {
			out = append(out, r)
		}
	}
	return out, nil
}

func (g *gitTaskBackend) AgentStatus(ctx context.Context, taskID string) string {
	if g.statusFn != nil {
		return g.statusFn(ctx, taskID)
	}
	return ""
}

func errNotFound(id string) error {
	return &notFoundErr{id: id}
}

type notFoundErr struct{ id string }

func (e *notFoundErr) Error() string { return "task not found: " + e.id }

// newGitAPIServer 构造带 git backend 的 Server。
func newGitAPIServer(t *testing.T, tb TaskBackend) *Server {
	t.Helper()
	return newAPITestServer(t, tb)
}
