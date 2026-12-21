package api

import (
	"net/http"
	"strconv"
	"time"
)

const (
	resourceStatsDefaultHours = 24
	resourceStatsMaxHours     = 72
)

type systemProcessStatsBucketDTO struct {
	TS               int64   `json:"ts"`
	TotalRSSBytes    int64   `json:"totalRssBytes"`
	TotalCPUPercent  float64 `json:"totalCpuPercent"`
	SelfRSSBytes     int64   `json:"selfRssBytes"`
	LSPRSSBytes      int64   `json:"lspRssBytes"`
	OpencodeRSSBytes int64   `json:"opencodeRssBytes"`
	SampleCount      int     `json:"sampleCount"`
}

type systemProcessStatsDTO struct {
	Buckets     []systemProcessStatsBucketDTO `json:"buckets"`
	CollectedAt int64                         `json:"collectedAt"`
}

// handleSystemProcessStats 返回最近 hours 小时（1-72，默认 24）的 5 分钟桶趋势；无样本的桶不返回。
func (s *Server) handleSystemProcessStats(w http.ResponseWriter, r *http.Request) {
	hours := resourceStatsDefaultHours
	if raw := r.URL.Query().Get("hours"); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 1 || v > resourceStatsMaxHours {
			writeJSONError(w, http.StatusBadRequest, CodeInvalidInput, "hours must be an integer in [1, 72]")
			return
		}
		hours = v
	}
	if s.resourceSamples == nil {
		writeJSONError(w, http.StatusInternalServerError, CodeInternal, "resource samples store not configured")
		return
	}
	now := time.Now().Unix()
	rows, err := s.resourceSamples.ListResourceSampleBuckets(r.Context(), now-int64(hours)*3600)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, CodeInternal, "load resource samples failed")
		return
	}
	buckets := make([]systemProcessStatsBucketDTO, 0, len(rows))
	for _, b := range rows {
		buckets = append(buckets, systemProcessStatsBucketDTO{
			TS:               b.TS,
			TotalRSSBytes:    b.TotalRSSBytes,
			TotalCPUPercent:  b.TotalCPUPercent,
			SelfRSSBytes:     b.SelfRSSBytes,
			LSPRSSBytes:      b.LSPRSSBytes,
			OpencodeRSSBytes: b.OpencodeRSSBytes,
			SampleCount:      b.SampleCount,
		})
	}
	writeJSONBody(w, http.StatusOK, systemProcessStatsDTO{Buckets: buckets, CollectedAt: now})
}
