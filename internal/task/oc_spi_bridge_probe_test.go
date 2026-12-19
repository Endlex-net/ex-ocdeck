// oc_spi_bridge_probe_test.go 落实 prompt 能力探测的 binding 分派：v2 binding 命中
// provider 探测出口且不回落 v1 fallback；v1 binding 维持 fallback。
package task

import (
	"context"
	"testing"

	appagent "ocdeck/internal/application/agentprovider"
	domain "ocdeck/internal/domain/agentprovider"
	"ocdeck/internal/infrastructure/store"
)

// probeSPIProvider 实现 v2 prompt 探测出口（promptCapabilityProber）。
type probeSPIProvider struct {
	appagent.Provider
	state appagent.ProbeCapabilityState
	calls int
}

func (p *probeSPIProvider) ProbePromptAsyncCapability(context.Context, domain.TaskBinding) appagent.ProbeCapabilityState {
	p.calls++
	return p.state
}

// plainSPIProvider 不实现探测出口（测试接缝形态）。
type plainSPIProvider struct {
	appagent.Provider
}

// probeFallbackOC 记录 fallback（v1 既有通道）的探测调用。
type probeFallbackOC struct {
	OCClient
	state appagent.ProbeCapabilityState
	calls int
}

func (c *probeFallbackOC) ProbePromptAsyncCapability(context.Context) appagent.ProbeCapabilityState {
	c.calls++
	return c.state
}

func TestSPIBridgeProbe_V2BindingHitsV2ProbeNoV1Fallback(t *testing.T) {
	cases := []struct {
		name  string
		state appagent.ProbeCapabilityState
	}{
		{"supported", appagent.CapabilitySupported},
		{"unsupported", appagent.CapabilityUnsupported},
		{"unknown", appagent.CapabilityUnknown},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			prov := &probeSPIProvider{state: tc.state}
			fb := &probeFallbackOC{state: appagent.CapabilitySupported}
			c := &spiBridgeOCClient{p: prov, binding: domain.TaskBinding{ProviderID: store.ProviderIDV2}, fallback: fb}
			if got := c.ProbePromptAsyncCapability(context.Background()); got != tc.state {
				t.Fatalf("state = %q, want %q", got, tc.state)
			}
			if prov.calls != 1 || fb.calls != 0 {
				t.Fatalf("provider calls=%d fallback calls=%d, want 1/0", prov.calls, fb.calls)
			}
		})
	}
}

func TestSPIBridgeProbe_V2ProviderWithoutProbeFailsClosed(t *testing.T) {
	fb := &probeFallbackOC{state: appagent.CapabilitySupported}
	c := &spiBridgeOCClient{p: &plainSPIProvider{}, binding: domain.TaskBinding{ProviderID: store.ProviderIDV2}, fallback: fb}
	if got := c.ProbePromptAsyncCapability(context.Background()); got != appagent.CapabilityUnknown {
		t.Fatalf("state = %q, want unknown", got)
	}
	if fb.calls != 0 {
		t.Fatalf("v2 binding fell back to v1 probe (%d calls)", fb.calls)
	}
}

func TestSPIBridgeProbe_V1BindingKeepsFallback(t *testing.T) {
	prov := &probeSPIProvider{state: appagent.CapabilityUnsupported}
	fb := &probeFallbackOC{state: appagent.CapabilitySupported}
	c := &spiBridgeOCClient{p: prov, binding: domain.TaskBinding{ProviderID: store.ProviderIDV1}, fallback: fb}
	if got := c.ProbePromptAsyncCapability(context.Background()); got != appagent.CapabilitySupported {
		t.Fatalf("state = %q, want fallback supported", got)
	}
	if prov.calls != 0 || fb.calls != 1 {
		t.Fatalf("provider calls=%d fallback calls=%d, want 0/1", prov.calls, fb.calls)
	}
}
