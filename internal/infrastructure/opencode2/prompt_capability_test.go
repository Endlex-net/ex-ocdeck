// prompt_capability_test.go 落实 v2 prompt 投递能力探测的结果矩阵（与 v1
// ProbePromptAsyncCapability 语义对齐）与 SPI 层 binding 解析出口。
package opencode2

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	appagent "ocdeck/internal/application/agentprovider"
)

func TestPromptCapability_Matrix(t *testing.T) {
	cases := []struct {
		name     string
		password string
		status   int
		body     string
		want     appagent.ProbeCapabilityState
	}{
		{"prompt path + operationId supported", "pw", 200, string(readFixture(t, "openapi_doc.json")), appagent.CapabilitySupported},
		{"prompt path missing unsupported", "pw", 200, `{"paths":{"/api/session":{"get":{"operationId":"session.list"}}}}`, appagent.CapabilityUnsupported},
		{"prompt post missing unsupported", "pw", 200, `{"paths":{"/api/session/{sessionID}/prompt":{"get":{"operationId":"session.prompt"}}}}`, appagent.CapabilityUnsupported},
		{"operationId mismatch unsupported", "pw", 200, `{"paths":{"/api/session/{sessionID}/prompt":{"post":{"operationId":"session.prompt_async"}}}}`, appagent.CapabilityUnsupported},
		{"v1 path only unsupported", "pw", 200, `{"paths":{"/session/{sessionID}/prompt_async":{"post":{"operationId":"session.prompt_async"}}}}`, appagent.CapabilityUnsupported},
		{"401 unknown", "bad-password", 200, `{}`, appagent.CapabilityUnknown},
		{"404 unknown", "pw", 404, "nope", appagent.CapabilityUnknown},
		{"500 unknown", "pw", 500, "boom", appagent.CapabilityUnknown},
		{"malformed json unknown", "pw", 200, "not-json", appagent.CapabilityUnknown},
		{"trailing garbage unknown", "pw", 200, `{"paths":{}} trailing`, appagent.CapabilityUnknown},
		{"second json value unknown", "pw", 200, `{"paths":{}} {}`, appagent.CapabilityUnknown},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := fixtureServer(t, route{path: "/openapi.json", status: tc.status, body: tc.body})
			c := newTestClient(t, srv, tc.password)
			if got := c.ProbePromptAsyncCapability(context.Background()); got != tc.want {
				t.Fatalf("state = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestPromptCapability_NetworkFailureUnknown(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	srv.Close() // 连接拒绝
	c := newTestClient(t, srv, "pw")
	if got := c.ProbePromptAsyncCapability(context.Background()); got != appagent.CapabilityUnknown {
		t.Fatalf("state = %q, want unknown", got)
	}
}

func TestPromptCapability_SPIProviderResolvesBinding(t *testing.T) {
	srv := fixtureServer(t, route{path: "/openapi.json", status: 200, body: string(readFixture(t, "openapi_doc.json"))})
	p := newTestProvider(t, srv.URL, ProviderOptions{})
	if got := p.ProbePromptAsyncCapability(context.Background(), testBinding(t)); got != appagent.CapabilitySupported {
		t.Fatalf("v2 binding state = %q, want supported", got)
	}

	// 非 v2 binding（v1 命名空间）fail-closed：binding 解析失败 → unknown，零网络副作用。
	v1 := testBinding(t)
	v1.ProviderID = "opencode-v1"
	if got := p.ProbePromptAsyncCapability(context.Background(), v1); got != appagent.CapabilityUnknown {
		t.Fatalf("v1 binding state = %q, want unknown", got)
	}
}
