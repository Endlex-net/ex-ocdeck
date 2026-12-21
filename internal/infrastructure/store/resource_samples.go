// resource_samples.go 实现进程资源总计时序采样的持久化（migration 0025）。
//
// 写入由后台采样器周期触发：插入与过期清理同一事务提交。读取按 5 分钟桶聚合，
// 每桶取桶内最后一次采样（趋势展示语义，非平均），无样本的桶不返回。
package store

import (
	"context"
	"fmt"
)

// resourceSampleRetentionSec 采样保留窗口（秒）：超出的行在写入时清理。
const resourceSampleRetentionSec = 86400

// ResourceSampleRow 为一次总计快照（写入参数）。
type ResourceSampleRow struct {
	TotalRSSBytes    int64
	TotalCPUPercent  float64
	SelfRSSBytes     int64
	LSPRSSBytes      int64
	OpencodeRSSBytes int64
	ProcessCount     int
}

// ResourceSampleBucket 为一个 5 分钟桶的末值快照（读取结果）。TS 为桶起点 floor(ts/300)*300。
type ResourceSampleBucket struct {
	TS               int64
	TotalRSSBytes    int64
	TotalCPUPercent  float64
	SelfRSSBytes     int64
	LSPRSSBytes      int64
	OpencodeRSSBytes int64
	SampleCount      int
}

// RecordResourceSample 写入一条快照（ts=now）并删除 ts < now-86400 的旧行，同一事务提交。
func (d *DB) RecordResourceSample(ctx context.Context, now int64, r ResourceSampleRow) error {
	return d.WithTx(ctx, func(q *Queries) error {
		if _, err := q.db.ExecContext(ctx,
			`INSERT INTO resource_samples (ts, total_rss, total_cpu, self_rss, lsp_rss, opencode_rss, process_count)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			now, r.TotalRSSBytes, r.TotalCPUPercent, r.SelfRSSBytes, r.LSPRSSBytes, r.OpencodeRSSBytes, r.ProcessCount); err != nil {
			return fmt.Errorf("store: insert resource sample: %w", err)
		}
		if _, err := q.db.ExecContext(ctx,
			`DELETE FROM resource_samples WHERE ts < ?`, now-resourceSampleRetentionSec); err != nil {
			return fmt.Errorf("store: prune resource samples: %w", err)
		}
		return nil
	})
}

// ListResourceSampleBuckets 返回 ts >= since 范围内有样本的 5 分钟桶（升序）。
// 桶内末值按 (ts, id) 取最大者：先比采样时间，同秒再比写入顺序。
func (q *Queries) ListResourceSampleBuckets(ctx context.Context, since int64) (out []ResourceSampleBucket, err error) {
	rows, err := q.db.QueryContext(ctx,
		`SELECT bucket, total_rss, total_cpu, self_rss, lsp_rss, opencode_rss, sample_count FROM (
		   SELECT ts / 300 * 300 AS bucket, total_rss, total_cpu, self_rss, lsp_rss, opencode_rss,
		          COUNT(*) OVER (PARTITION BY ts / 300) AS sample_count,
		          ROW_NUMBER() OVER (PARTITION BY ts / 300 ORDER BY ts DESC, id DESC) AS rn
		   FROM resource_samples WHERE ts >= ?
		 ) WHERE rn = 1 ORDER BY bucket`, since)
	if err != nil {
		return nil, fmt.Errorf("store: list resource sample buckets: %w", err)
	}
	defer func() {
		if cerr := rows.Close(); cerr != nil && err == nil {
			err = fmt.Errorf("store: close resource sample rows: %w", cerr)
		}
	}()
	for rows.Next() {
		var b ResourceSampleBucket
		if err := rows.Scan(&b.TS, &b.TotalRSSBytes, &b.TotalCPUPercent, &b.SelfRSSBytes,
			&b.LSPRSSBytes, &b.OpencodeRSSBytes, &b.SampleCount); err != nil {
			return nil, fmt.Errorf("store: scan resource sample bucket: %w", err)
		}
		out = append(out, b)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: iterate resource sample buckets: %w", err)
	}
	return out, nil
}
