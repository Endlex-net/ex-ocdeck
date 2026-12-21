package store

import (
	"context"
	"reflect"
	"testing"
)

// sampleRowOf 以 total 派生各字段，便于断言分组映射。
func sampleRowOf(total int64) ResourceSampleRow {
	return ResourceSampleRow{
		TotalRSSBytes:    total,
		TotalCPUPercent:  float64(total) / 10,
		SelfRSSBytes:     total + 1,
		LSPRSSBytes:      total + 2,
		OpencodeRSSBytes: total + 3,
		ProcessCount:     4,
	}
}

func bucketOf(ts, total int64, count int) ResourceSampleBucket {
	return ResourceSampleBucket{
		TS:               ts,
		TotalRSSBytes:    total,
		TotalCPUPercent:  float64(total) / 10,
		SelfRSSBytes:     total + 1,
		LSPRSSBytes:      total + 2,
		OpencodeRSSBytes: total + 3,
		SampleCount:      count,
	}
}

func TestResourceSampleBucketsLastSamplePerBucket(t *testing.T) {
	db := openTestDB(t)
	ctx := context.Background()
	// 写入顺序：(295,50) 先于 (290,51)——桶末值按采样 ts 取，不按写入顺序取；
	// (1199,41) 先于 (900,40)——桶 900 的末值为 ts=1199 的 41。
	for _, s := range []struct{ ts, total int64 }{
		{0, 10}, {150, 20}, {150, 25}, {295, 50}, {290, 51}, {300, 30}, {1199, 41}, {900, 40},
	} {
		if err := db.RecordResourceSample(ctx, s.ts, sampleRowOf(s.total)); err != nil {
			t.Fatalf("record ts=%d: %v", s.ts, err)
		}
	}

	got, err := db.ListResourceSampleBuckets(ctx, 0)
	if err != nil {
		t.Fatal(err)
	}
	// 桶 0 有 5 条（含同秒 150 两条）；桶 300 单条；600、1200 为空窗不返回；桶 900 有 2 条。
	want := []ResourceSampleBucket{bucketOf(0, 50, 5), bucketOf(300, 30, 1), bucketOf(900, 41, 2)}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("buckets = %+v, want %+v", got, want)
	}
}

func TestResourceSampleBucketsSinceWindow(t *testing.T) {
	db := openTestDB(t)
	ctx := context.Background()
	for _, s := range []struct{ ts, total int64 }{{0, 10}, {150, 20}, {300, 30}, {1199, 41}, {900, 40}} {
		if err := db.RecordResourceSample(ctx, s.ts, sampleRowOf(s.total)); err != nil {
			t.Fatal(err)
		}
	}

	got, err := db.ListResourceSampleBuckets(ctx, 300)
	if err != nil {
		t.Fatal(err)
	}
	want := []ResourceSampleBucket{bucketOf(300, 30, 1), bucketOf(900, 41, 2)}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("since=300 buckets = %+v, want %+v", got, want)
	}

	empty, err := db.ListResourceSampleBuckets(ctx, 2000)
	if err != nil {
		t.Fatal(err)
	}
	if len(empty) != 0 {
		t.Fatalf("empty window buckets = %+v, want none", empty)
	}
}

func TestRecordResourceSamplePrunesBeyondRetention(t *testing.T) {
	db := openTestDB(t)
	ctx := context.Background()
	const base int64 = 1000
	steps := []struct {
		now  int64
		want []int64
	}{
		{base, []int64{base}},
		// 边界：ts == now-86400 不清理（删除条件为 ts < now-86400）。
		{base + resourceSampleRetentionSec, []int64{base, base + resourceSampleRetentionSec}},
		// 超过 86400 秒的 base 被清理。
		{base + resourceSampleRetentionSec + 1, []int64{base + resourceSampleRetentionSec, base + resourceSampleRetentionSec + 1}},
	}
	for _, st := range steps {
		if err := db.RecordResourceSample(ctx, st.now, sampleRowOf(1)); err != nil {
			t.Fatal(err)
		}
		if got := residentSampleTS(t, db); !reflect.DeepEqual(got, st.want) {
			t.Fatalf("after record now=%d: ts = %v, want %v", st.now, got, st.want)
		}
	}
}

func residentSampleTS(t *testing.T, db *DB) []int64 {
	t.Helper()
	rows, err := db.QueryContext(context.Background(), `SELECT ts FROM resource_samples ORDER BY ts`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var ts int64
		if err := rows.Scan(&ts); err != nil {
			t.Fatal(err)
		}
		out = append(out, ts)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}
