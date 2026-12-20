// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import type { SystemProcessStatsBucket, SystemProcessStatsResponse } from '../api';
import {
  buildMemoryTrend,
  MEMORY_BUCKET_SECONDS,
  MEMORY_TREND_VIEWBOX,
  MEMORY_TREND_WINDOW_SECONDS,
  MemoryTrendChart,
} from '../components/MemoryTrendChart';
import { formatRSS } from '../components/resource-format';
import { mount } from './cm-test-env';

const END_TS = 1_800_000_000;
const MIB = 1024 * 1024;
const cleanups: Array<() => void> = [];

function bucket(ts: number, totalRssBytes: number): SystemProcessStatsBucket {
  return {
    ts,
    totalRssBytes,
    totalCpuPercent: 0,
    selfRssBytes: totalRssBytes,
    lspRssBytes: 0,
    opencodeRssBytes: 0,
    sampleCount: 1,
  };
}

function stats(buckets: SystemProcessStatsBucket[]): SystemProcessStatsResponse {
  return { buckets, collectedAt: END_TS };
}

function mountChart(buckets: SystemProcessStatsBucket[]) {
  const utils = mount(<MemoryTrendChart stats={stats(buckets)} />);
  cleanups.push(utils.unmount);
  return utils;
}

function mouseEnter(element: Element) {
  act(() => {
    element.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
}

function mouseLeave(element: Element) {
  act(() => {
    element.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
  });
}

function twoBuckets() {
  return [
    bucket(END_TS - MEMORY_BUCKET_SECONDS, 1024 * MIB),
    bucket(END_TS, 2 * 1024 * MIB),
  ];
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe('24 小时内存趋势', () => {
  it('纯函数把桶时间和 RSS 映射到固定 24 小时窗口及 0-峰值坐标', () => {
    const start = END_TS - MEMORY_TREND_WINDOW_SECONDS;
    const model = buildMemoryTrend([
      bucket(start, 0),
      bucket(END_TS, 2 * 1024 * MIB),
    ], END_TS);

    expect(model.startTs).toBe(start);
    expect(model.points).toHaveLength(2);
    expect(model.points[0].x).toBe(MEMORY_TREND_VIEWBOX.left);
    expect(model.points[0].y).toBe(MEMORY_TREND_VIEWBOX.bottom);
    expect(model.points[1].x).toBe(MEMORY_TREND_VIEWBOX.width - MEMORY_TREND_VIEWBOX.right);
    expect(model.points[1].y).toBe(MEMORY_TREND_VIEWBOX.top);
    expect(model.maxRssBytes).toBe(2 * 1024 * MIB);
    expect(model.ticks.map((tick) => tick.ts)).toEqual([
      start,
      start + MEMORY_TREND_WINDOW_SECONDS / 2,
      END_TS,
    ]);
  });

  it('缺失一个桶就拆分线段，渲染路径不会跨过缺口', () => {
    const base = END_TS - 4 * MEMORY_BUCKET_SECONDS;
    const buckets = [
      bucket(base, 100 * MIB),
      bucket(base + MEMORY_BUCKET_SECONDS, 120 * MIB),
      // base + 2 * 300 故意缺失
      bucket(base + 3 * MEMORY_BUCKET_SECONDS, 180 * MIB),
      bucket(base + 4 * MEMORY_BUCKET_SECONDS, 160 * MIB),
    ];
    const model = buildMemoryTrend(buckets, END_TS);
    expect(model.segments.map((segment) => segment.length)).toEqual([2, 2]);

    const { container } = mountChart(buckets);
    const paths = [...container.querySelectorAll<SVGPathElement>('.memory-trend-line')];
    expect(paths).toHaveLength(2);
    for (const path of paths) expect(path.getAttribute('d')?.match(/L/g)).toHaveLength(1);
    expect(container.querySelectorAll('.memory-trend-hit title')).toHaveLength(4);
    expect(container.textContent).toContain('断线处无采样');
  });

  it('hover 命中区域保持透明，仅显示定位准确的垂直十字线', () => {
    const buckets = twoBuckets();
    const model = buildMemoryTrend(buckets, END_TS);
    const { container } = mountChart(buckets);
    const hits = container.querySelectorAll('.memory-trend-hit');
    expect(container.querySelector('.memory-trend-cursor')).toBeNull();

    mouseEnter(hits[1]);

    const cursor = container.querySelector('.memory-trend-cursor');
    expect(cursor).not.toBeNull();
    expect(cursor?.getAttribute('x1')).toBe(String(model.points[1].x));
    expect(cursor?.getAttribute('x2')).toBe(String(model.points[1].x));
    expect(cursor?.getAttribute('y1')).toBe(String(MEMORY_TREND_VIEWBOX.top));
    expect(cursor?.getAttribute('y2')).toBe(String(MEMORY_TREND_VIEWBOX.bottom));
    expect(cursor?.getAttribute('vector-effect')).toBe('non-scaling-stroke');
    expect(hits[1].getAttribute('fill')).toBe('transparent');
    expect(container.querySelector('.memory-trend-latest')?.tagName.toLowerCase()).toBe('rect');
  });

  it('mouseLeave 后移除垂直十字线', () => {
    const { container } = mountChart(twoBuckets());
    const hit = container.querySelectorAll('.memory-trend-hit')[0];
    mouseEnter(hit);
    expect(container.querySelector('.memory-trend-cursor')).not.toBeNull();

    mouseLeave(hit);
    expect(container.querySelector('.memory-trend-cursor')).toBeNull();
  });

  it.each([
    ['没有桶', []],
    ['只有一个桶', [bucket(END_TS, 100 * MIB)]],
  ])('%s时显示收集空态而非空白坐标图', (_label, buckets) => {
    const { container } = mountChart(buckets);
    expect(container.textContent).toContain('数据收集中，稍后可见趋势');
    expect(container.querySelector('svg')).toBeNull();
  });

  it('趋势峰值与进程表格复用同一 RSS 单位格式化', () => {
    expect(formatRSS(512 * MIB)).toBe('512.0 MB');
    expect(formatRSS(1024 * MIB)).toBe('1.0 GB');
    expect(formatRSS(-1)).toBe('—');

    const { container } = mountChart([
      bucket(END_TS - MEMORY_BUCKET_SECONDS, 1024 * MIB),
      bucket(END_TS, 2 * 1024 * MIB),
    ]);
    expect(container.querySelector('.memory-trend-max')?.textContent).toBe('峰值 2.0 GB');
    expect(container.querySelector('.memory-trend-hit title')?.textContent).toContain('总内存 1.0 GB');
  });
});
