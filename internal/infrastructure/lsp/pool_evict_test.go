package lsp

import (
	"context"
	"errors"
	"strconv"
	"sync"
	"testing"
	"time"
)

// 额度被一个健康会话与一个已摘除未退出的进程占满时，并发的新请求都应 errCapacity，且不得再淘汰健康会话。
func TestPoolFullDoesNotEvictWhileVictimExiting(t *testing.T) {
	p := newPool()
	healthy := sessionKey{lang: "go", root: "/wt/healthy"}
	p.sessions[healthy] = &session{
		key:      healthy,
		client:   &rpcClient{done: make(chan struct{})},
		lastUsed: time.Now().Add(-time.Hour),
	}
	p.procs = maxActive
	spec := serverSpec{Lang: "go"}

	const n = 8
	errs := make(chan error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, err := p.acquire(context.Background(), spec, "/wt/new"+strconv.Itoa(i))
			errs <- err
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if !errors.Is(err, errCapacity) {
			t.Fatalf("acquire err = %v, want errCapacity", err)
		}
	}

	p.mu.Lock()
	_, alive := p.sessions[healthy]
	p.mu.Unlock()
	if !alive {
		t.Fatal("healthy session was evicted while an exiting process still held the slot")
	}
}
