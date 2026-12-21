// prompt_capability.go 实现 prompt 投递能力探测的 v2 链路（替代 v1 GET /doc 探测）：
// GET /openapi.json（根路径，无 /api 前缀——同 discover.go）解析
// paths["/api/session/{sessionID}/prompt"].post.operationId == "session.prompt"。
// 结果矩阵与 v1 ProbePromptAsyncCapability（internal/infrastructure/opencode/prompt_async.go）逐字对齐。
package opencode2

import (
	"context"
	"encoding/json"
	"io"
	"net/http"

	appagent "ocdeck/internal/application/agentprovider"
	domain "ocdeck/internal/domain/agentprovider"
)

// promptPathKey 是 v2 OpenAPI 中 prompt 端点的路径键（CONTRACT §3）。
const promptPathKey = "/api/session/{sessionID}/prompt"

// promptOperationID 是该端点 POST 的期望 operationId（CONTRACT §3）。
const promptOperationID = "session.prompt"

// promptCapabilityDoc 是 /openapi.json 的能力探测最小解析结构（仅探测所需）。
type promptCapabilityDoc struct {
	Paths map[string]struct {
		Post *struct {
			OperationID string `json:"operationId"`
		} `json:"post"`
	} `json:"paths"`
}

// ProbePromptAsyncCapability 请求 GET /openapi.json 并结构化解析，判定 prompt 投递能力。
// 只管请求与解析，不缓存。
//
// 结果语义矩阵（与 v1 逐字对齐）：
//   - 200 且 paths["/api/session/{sessionID}/prompt"].post.operationId == "session.prompt" → supported
//   - 200 但路径缺失 / post 缺失 / operationId 不符 → unsupported（fail-closed）
//   - 401/404/5xx/网络错误/畸形 JSON（含首值后尾随非空白垃圾）→ unknown
func (c *Client) ProbePromptAsyncCapability(ctx context.Context) appagent.ProbeCapabilityState {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/openapi.json", nil)
	if err != nil {
		return appagent.CapabilityUnknown
	}
	req.SetBasicAuth(c.username, c.password)
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return appagent.CapabilityUnknown
	}
	defer func() {
		// 关闭失败不改变已确定的判定（body 已读完或已丢弃），仅诊断记录。
		if err := resp.Body.Close(); err != nil {
			debugf("opencode2: probe prompt capability: close body: %v", err)
		}
	}()
	if resp.StatusCode != http.StatusOK {
		return appagent.CapabilityUnknown
	}
	// 畸形文档 unknown：首值解码后必须紧接 io.EOF（与 DiscoverContract 同语义）。
	dec := json.NewDecoder(resp.Body)
	var doc promptCapabilityDoc
	if err := dec.Decode(&doc); err != nil {
		return appagent.CapabilityUnknown
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return appagent.CapabilityUnknown
	}
	entry, ok := doc.Paths[promptPathKey]
	if !ok || entry.Post == nil || entry.Post.OperationID != promptOperationID {
		return appagent.CapabilityUnsupported
	}
	return appagent.CapabilitySupported
}

// ProbePromptAsyncCapability 按 binding 解析端点与凭据后探测 v2 prompt 投递能力
// （task 层 spiBridgeOCClient 的 v2 能力出口）。binding 校验/凭据派生失败 →
// unknown（探测底层不可用，零网络副作用）。
func (p *SPIProvider) ProbePromptAsyncCapability(ctx context.Context, b domain.TaskBinding) appagent.ProbeCapabilityState {
	c, _, err := p.resolveBinding(b)
	if err != nil {
		return appagent.CapabilityUnknown
	}
	return c.ProbePromptAsyncCapability(ctx)
}
