package api

import (
	"context"
	"errors"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"ocdeck/internal/infrastructure/procmon"
	storepkg "ocdeck/internal/infrastructure/store"
)

type fakeResourceSamples struct {
	mu      sync.Mutex
	rows    []storepkg.ResourceSampleRow
	buckets []storepkg.ResourceSampleBucket
	err     error
	since   int64
}

func (f *fakeResourceSamples) RecordResourceSample(_ context.Context, _ int64, row storepkg.ResourceSampleRow) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows = append(f.rows, row)
	return nil
}

func (f *fakeResourceSamples) ListResourceSampleBuckets(_ context.Context, since int64) ([]storepkg.ResourceSampleBucket, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.since = since
	return f.buckets, f.err
}

func (f *fakeResourceSamples) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.rows)
}

// stubProcessScan 替换全量 ps 采集入口，测试结束后还原。
func stubProcessScan(t *testing.T, fn func(context.Context) ([]procmon.Row, error)) {
	t.Helper()
	prev := systemProcessScan
	systemProcessScan = fn
	t.Cleanup(func() { systemProcessScan = prev })
}

func TestSummarizeResourceSampleCountsRunningOnly(t *testing.T) {
	procs := []systemProcessDTO{
		{Category: procCategorySelf, RSSBytes: 10, CPUPercent: 1.5, Status: procStatusRunning},
		{Category: procCategoryLSP, RSSBytes: 20, CPUPercent: 0.5, Status: procStatusRunning},
		{Category: procCategoryLSP, Status: procStatusUnavailable},
		{Category: procCategoryOpencode, RSSBytes: 30, CPUPercent: 2, Status: procStatusRunning},
		{Category: procCategoryOpencode, RSSBytes: 40, CPUPercent: 0, Status: procStatusRunning},
	}
	got := summarizeResourceSample(procs)
	want := storepkg.ResourceSampleRow{
		TotalRSSBytes:    100,
		TotalCPUPercent:  4,
		SelfRSSBytes:     10,
		LSPRSSBytes:      20,
		OpencodeRSSBytes: 70,
		ProcessCount:     4,
	}
	if got != want {
		t.Fatalf("summarizeResourceSample() = %+v, want %+v", got, want)
	}
}

func TestSampleSystemResourcesWritesSummary(t *testing.T) {
	stubProcessScan(t, func(context.Context) ([]procmon.Row, error) {
		return []procmon.Row{
			{PID: os.Getpid(), RSSBytes: 5 << 20, CPUPercent: 1, Args: "/bin/ocdeck-server"},
			{PID: 4242, RSSBytes: 7 << 20, CPUPercent: 2, Args: "opencode serve --port 4096 --hostname 127.0.0.1"},
		}, nil
	})
	fake := &fakeResourceSamples{}
	s := &Server{resourceSamples: fake}

	s.sampleSystemResources(context.Background())

	if len(fake.rows) != 1 {
		t.Fatalf("recorded %d rows, want 1", len(fake.rows))
	}
	want := storepkg.ResourceSampleRow{
		TotalRSSBytes:    12 << 20,
		TotalCPUPercent:  3,
		SelfRSSBytes:     5 << 20,
		OpencodeRSSBytes: 7 << 20,
		ProcessCount:     2,
	}
	if fake.rows[0] != want {
		t.Fatalf("recorded = %+v, want %+v", fake.rows[0], want)
	}
}

func TestSampleSystemResourcesSkipsFailedScan(t *testing.T) {
	stubProcessScan(t, func(context.Context) ([]procmon.Row, error) {
		return nil, errors.New("ps: exec failed")
	})
	fake := &fakeResourceSamples{}
	s := &Server{resourceSamples: fake}

	s.sampleSystemResources(context.Background())

	if n := fake.count(); n != 0 {
		t.Fatalf("recorded %d rows on failed scan, want 0", n)
	}
}

func TestRunResourceSamplerTicksAndStopsOnCancel(t *testing.T) {
	var scans atomic.Int32
	stubProcessScan(t, func(context.Context) ([]procmon.Row, error) {
		scans.Add(1)
		return nil, nil
	})
	fake := &fakeResourceSamples{}
	s := &Server{resourceSamples: fake}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		s.runResourceSampler(ctx, time.Millisecond)
		close(done)
	}()

	deadline := time.Now().Add(2 * time.Second)
	for fake.count() < 2 {
		if time.Now().After(deadline) {
			t.Fatalf("sampler recorded %d rows, want >= 2", fake.count())
		}
		time.Sleep(time.Millisecond)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("sampler did not exit after ctx cancel")
	}
	stopped := fake.count()
	time.Sleep(10 * time.Millisecond)
	if n := fake.count(); n != stopped {
		t.Fatalf("sampler wrote after exit: %d -> %d", stopped, n)
	}
}

func TestRunResourceSamplerSkipsFailedRoundsWithoutBreaking(t *testing.T) {
	var scans atomic.Int32
	stubProcessScan(t, func(context.Context) ([]procmon.Row, error) {
		scans.Add(1)
		return nil, errors.New("ps timeout")
	})
	fake := &fakeResourceSamples{}
	s := &Server{resourceSamples: fake}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		s.runResourceSampler(ctx, time.Millisecond)
		close(done)
	}()

	deadline := time.Now().Add(2 * time.Second)
	for scans.Load() < 3 {
		if time.Now().After(deadline) {
			t.Fatalf("scans = %d, want >= 3 (failed rounds must not stop the loop)", scans.Load())
		}
		time.Sleep(time.Millisecond)
	}
	cancel()
	<-done
	if n := fake.count(); n != 0 {
		t.Fatalf("recorded %d rows on failed scans, want 0", n)
	}
}
