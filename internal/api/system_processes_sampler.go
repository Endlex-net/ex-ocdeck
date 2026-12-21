package api

import (
	"context"
	"log"
	"time"

	storepkg "ocdeck/internal/infrastructure/store"
)

// systemSampleInterval 后台资源采样周期。
const systemSampleInterval = 30 * time.Second

// StartResourceSampler 启动后台采样 goroutine，随 ctx 取消退出（不 drain）。resourceSamples 未注入时不启动。
func (s *Server) StartResourceSampler(ctx context.Context) {
	if s.resourceSamples == nil {
		return
	}
	go s.runResourceSampler(ctx, systemSampleInterval)
}

func (s *Server) runResourceSampler(ctx context.Context, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.sampleSystemResources(ctx)
		}
	}
}

// sampleSystemResources 执行一轮采集并写入总计快照。ps 失败时跳过本轮（不写库）；连续失败不熔断。
func (s *Server) sampleSystemResources(ctx context.Context) {
	procs, err := s.collectSystemProcesses(ctx)
	if err != nil {
		log.Printf("resource sampler: %v (skipped)", err)
		return
	}
	if err := s.resourceSamples.RecordResourceSample(ctx, time.Now().Unix(), summarizeResourceSample(procs)); err != nil {
		log.Printf("resource sampler: record: %v", err)
	}
}

// summarizeResourceSample 汇总运行中条目的总计与分组 rss / cpu，process_count 为运行中条目数。
// shell 命令组按 opencode 桶计入 opencode_rss（不新增列）；分组 cpu 无列，仅计入总计 cpu。
func summarizeResourceSample(procs []systemProcessDTO) storepkg.ResourceSampleRow {
	var row storepkg.ResourceSampleRow
	for _, p := range procs {
		if p.Status != procStatusRunning {
			continue
		}
		row.ProcessCount++
		row.TotalRSSBytes += p.RSSBytes
		row.TotalCPUPercent += p.CPUPercent
		switch p.Category {
		case procCategorySelf:
			row.SelfRSSBytes += p.RSSBytes
		case procCategoryLSP:
			row.LSPRSSBytes += p.RSSBytes
		case procCategoryOpencode, procCategoryShell:
			row.OpencodeRSSBytes += p.RSSBytes
		}
	}
	return row
}
