package api

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	storepkg "ocdeck/internal/infrastructure/store"
)

func serveSystemStats(t *testing.T, s *Server, query string) *httptest.ResponseRecorder {
	t.Helper()
	mux := http.NewServeMux()
	s.registerSystemRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/system/processes/stats"+query, nil))
	return rec
}

func TestHandleSystemProcessStatsHoursValidation(t *testing.T) {
	cases := []struct {
		name      string
		query     string
		wantCode  int
		wantHours int64 // 0 表示不校验窗口（请求应被拒绝）
	}{
		{"default", "", http.StatusOK, 24},
		{"min", "?hours=1", http.StatusOK, 1},
		{"max", "?hours=72", http.StatusOK, 72},
		{"zero", "?hours=0", http.StatusBadRequest, 0},
		{"above max", "?hours=73", http.StatusBadRequest, 0},
		{"negative", "?hours=-1", http.StatusBadRequest, 0},
		{"non integer", "?hours=abc", http.StatusBadRequest, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			fake := &fakeResourceSamples{}
			before := time.Now().Unix()
			rec := serveSystemStats(t, &Server{resourceSamples: fake}, c.query)
			after := time.Now().Unix()
			if rec.Code != c.wantCode {
				t.Fatalf("status = %d, want %d, body = %s", rec.Code, c.wantCode, rec.Body.String())
			}
			if c.wantHours == 0 {
				return
			}
			lo, hi := before-c.wantHours*3600, after-c.wantHours*3600
			if fake.since < lo || fake.since > hi {
				t.Fatalf("since = %d, want now-%dh in [%d, %d]", fake.since, c.wantHours, lo, hi)
			}
		})
	}
}

func TestHandleSystemProcessStatsBodyShape(t *testing.T) {
	fake := &fakeResourceSamples{buckets: []storepkg.ResourceSampleBucket{
		{TS: 300, TotalRSSBytes: 9, TotalCPUPercent: 1.5, SelfRSSBytes: 1, LSPRSSBytes: 2, OpencodeRSSBytes: 6, SampleCount: 3},
	}}
	rec := serveSystemStats(t, &Server{resourceSamples: fake}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	for _, key := range []string{`"buckets":[{`, `"ts":300`, `"totalRssBytes":9`, `"totalCpuPercent":1.5`,
		`"selfRssBytes":1`, `"lspRssBytes":2`, `"opencodeRssBytes":6`, `"sampleCount":3`, `"collectedAt":`} {
		if !strings.Contains(body, key) {
			t.Fatalf("body = %s, missing %s", body, key)
		}
	}
}

func TestHandleSystemProcessStatsEmptyBucketsIsArray(t *testing.T) {
	rec := serveSystemStats(t, &Server{resourceSamples: &fakeResourceSamples{}}, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"buckets":[]`) {
		t.Fatalf("status = %d body = %s, want buckets:[]", rec.Code, rec.Body.String())
	}
}

func TestHandleSystemProcessStatsErrors(t *testing.T) {
	if rec := serveSystemStats(t, &Server{}, ""); rec.Code != http.StatusInternalServerError {
		t.Fatalf("nil store status = %d, want 500", rec.Code)
	}
	fake := &fakeResourceSamples{err: errors.New("db busy")}
	if rec := serveSystemStats(t, &Server{resourceSamples: fake}, ""); rec.Code != http.StatusInternalServerError {
		t.Fatalf("store error status = %d, want 500", rec.Code)
	}
}
