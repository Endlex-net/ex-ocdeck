import { useState } from 'react';
import type { SystemProcessStatsBucket, SystemProcessStatsResponse } from '../api';
import { formatRSS } from './resource-format';

export const MEMORY_BUCKET_SECONDS = 300;
export const MEMORY_TREND_WINDOW_SECONDS = 24 * 60 * 60;
export const MEMORY_TREND_VIEWBOX = {
  width: 720,
  height: 104,
  left: 12,
  right: 12,
  top: 22,
  bottom: 88,
} as const;

export interface MemoryTrendPoint {
  ts: number;
  totalRssBytes: number;
  x: number;
  y: number;
}

export interface MemoryTrendModel {
  startTs: number;
  endTs: number;
  maxRssBytes: number;
  points: MemoryTrendPoint[];
  /** 每个数组是一段连续折线；缺桶时另起一段，绝不跨缺口连线。 */
  segments: MemoryTrendPoint[][];
  ticks: Array<{ ts: number; x: number }>;
}

/**
 * 桶 → SVG 坐标的纯映射。X 轴固定覆盖 collectedAt 之前的 24 小时，
 * Y 轴从 0 到当前窗口峰值；仅相邻的 5 分钟桶属于同一折线段。
 */
export function buildMemoryTrend(
  buckets: SystemProcessStatsBucket[],
  endTs: number,
): MemoryTrendModel {
  const startTs = endTs - MEMORY_TREND_WINDOW_SECONDS;
  const { width, left, right, top, bottom } = MEMORY_TREND_VIEWBOX;
  const plotWidth = width - left - right;
  const plotHeight = bottom - top;
  const xForTime = (ts: number) => left + ((ts - startTs) / MEMORY_TREND_WINDOW_SECONDS) * plotWidth;

  const byTimestamp = new Map<number, number>();
  for (const bucket of buckets) {
    if (!Number.isFinite(bucket.ts) || !Number.isFinite(bucket.totalRssBytes) || bucket.totalRssBytes < 0) continue;
    if (bucket.ts < startTs || bucket.ts > endTs) continue;
    byTimestamp.set(bucket.ts, bucket.totalRssBytes);
  }
  const ordered = [...byTimestamp.entries()].sort(([a], [b]) => a - b);
  const maxRssBytes = ordered.reduce((max, [, value]) => Math.max(max, value), 0);
  const yForValue = (value: number) => top + (1 - value / (maxRssBytes || 1)) * plotHeight;
  const points = ordered.map(([ts, totalRssBytes]) => ({
    ts,
    totalRssBytes,
    x: xForTime(ts),
    y: yForValue(totalRssBytes),
  }));

  const segments: MemoryTrendPoint[][] = [];
  for (const point of points) {
    const currentSegment = segments[segments.length - 1];
    const previous = currentSegment?.[currentSegment.length - 1];
    if (!previous || point.ts - previous.ts !== MEMORY_BUCKET_SECONDS) segments.push([point]);
    else segments[segments.length - 1].push(point);
  }

  return {
    startTs,
    endTs,
    maxRssBytes,
    points,
    segments,
    ticks: [startTs, startTs + MEMORY_TREND_WINDOW_SECONDS / 2, endTs].map((ts) => ({ ts, x: xForTime(ts) })),
  };
}

function trendEndTs(stats: SystemProcessStatsResponse): number {
  if (Number.isFinite(stats.collectedAt) && stats.collectedAt > 0) return stats.collectedAt;
  return stats.buckets.reduce((latest, bucket) => Math.max(latest, bucket.ts), 0) + MEMORY_BUCKET_SECONDS;
}

function clockTime(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function bucketTime(ts: number): string {
  return new Date(ts * 1000).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function linePath(points: MemoryTrendPoint[]): string {
  return points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`).join(' ');
}

export function MemoryTrendChart({ stats }: { stats: SystemProcessStatsResponse | null }) {
  const [hoveredTs, setHoveredTs] = useState<number | null>(null);
  const model = stats ? buildMemoryTrend(stats.buckets, trendEndTs(stats)) : null;
  const hasEnoughData = (model?.points.length ?? 0) >= 2;
  const hasGaps = (model?.segments.length ?? 0) > 1;
  const hoveredPoint = model?.points.find((point) => point.ts === hoveredTs) ?? null;
  const view = MEMORY_TREND_VIEWBOX;

  return (
    <section className="memory-trend" aria-labelledby="memory-trend-title">
      <div className="memory-trend-head">
        <h3 id="memory-trend-title">24 小时内存趋势</h3>
        <span className="memory-trend-note muted">
          总 RSS · 5 分钟聚合{hasGaps ? ' · 断线处无采样' : ''}
        </span>
      </div>
      {!hasEnoughData || !model ? (
        <div className="memory-trend-empty muted">数据收集中，稍后可见趋势</div>
      ) : (
        <div className="memory-trend-plot">
          <span className="memory-trend-max muted">峰值 {formatRSS(model.maxRssBytes)}</span>
          <svg
            className="memory-trend-svg"
            viewBox={`0 0 ${view.width} ${view.height}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`过去 24 小时总内存趋势，峰值 ${formatRSS(model.maxRssBytes)}`}
          >
            {model.ticks.map((tick) => (
              <line
                key={tick.ts}
                className="memory-trend-grid"
                x1={tick.x}
                x2={tick.x}
                y1={view.top}
                y2={view.bottom}
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {[view.top, view.bottom].map((y) => (
              <line
                key={y}
                className="memory-trend-grid"
                x1={view.left}
                x2={view.width - view.right}
                y1={y}
                y2={y}
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {model.segments.filter((segment) => segment.length > 1).map((segment) => (
              <path
                key={segment[0].ts}
                className="memory-trend-line"
                d={linePath(segment)}
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {model.segments.filter((segment) => segment.length === 1).map(([point]) => (
              <rect
                key={point.ts}
                className="memory-trend-isolated"
                x={point.x - 2}
                y={point.y - 2}
                width={4}
                height={4}
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {model.points.length > 0 && (
              <rect
                className="memory-trend-latest"
                x={model.points[model.points.length - 1].x - 2.5}
                y={model.points[model.points.length - 1].y - 2.5}
                width={5}
                height={5}
                vectorEffect="non-scaling-stroke"
              />
            )}
            {hoveredPoint && (
              <line
                className="memory-trend-cursor"
                x1={hoveredPoint.x}
                x2={hoveredPoint.x}
                y1={view.top}
                y2={view.bottom}
                vectorEffect="non-scaling-stroke"
              />
            )}
            {model.points.map((point) => (
              <circle
                key={`hit-${point.ts}`}
                className="memory-trend-hit"
                cx={point.x}
                cy={point.y}
                r={6}
                fill="transparent"
                onMouseEnter={() => setHoveredTs(point.ts)}
                onMouseLeave={() => setHoveredTs((current) => current === point.ts ? null : current)}
              >
                <title>{`${bucketTime(point.ts)}\n总内存 ${formatRSS(point.totalRssBytes)}`}</title>
              </circle>
            ))}
          </svg>
          <div className="memory-trend-x-axis muted" aria-hidden="true">
            {model.ticks.map((tick, index) => {
              const position = (tick.x / view.width) * 100;
              return (
                <span
                  key={tick.ts}
                  style={{
                    left: `${position}%`,
                    transform: index === 0 ? 'none' : index === model.ticks.length - 1 ? 'translateX(-100%)' : 'translateX(-50%)',
                  }}
                >
                  {clockTime(tick.ts)}
                </span>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
