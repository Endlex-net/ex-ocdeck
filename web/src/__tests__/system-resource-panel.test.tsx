// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { api, ApiError, type SystemProcessesResponse, type SystemProcessStatsResponse } from '../api';
import { SystemResourcePanel } from '../components/SystemResourcePanel';
import { DEFAULT_PALETTE_CONFIG } from '../components/PaletteConfigPanel';
import { SettingsPage } from '../pages/SettingsPage';
import { resolveRoute } from '../router';
import { mount, stubMatchMedia } from './cm-test-env';

vi.mock('../api', () => ({
  api: { getSystemProcesses: vi.fn(), getSystemProcessStats: vi.fn() },
  ApiError: class ApiError extends Error {
    constructor(public readonly status: number, public readonly code: string, message: string) {
      super(message);
    }
  },
}));

const MIB = 1024 * 1024;
const snapshot: SystemProcessesResponse = {
  collectedAt: 1797728523, // 2026-12-20T01:02:03Z
  processes: [
    { name: 'ocdeck-server', category: 'self', pid: 101, rssBytes: 256 * MIB, cpuPercent: 12.5, status: 'running' },
    { name: 'gopls', category: 'lsp', pid: 202, rssBytes: 128 * MIB, cpuPercent: 2, status: 'running' },
    { name: 'opencode service', category: 'opencode', pid: 303, rssBytes: 64 * MIB, cpuPercent: 0.5, status: 'running' },
    { name: 'shell: go test ./internal/...', category: 'shell', pid: 404, rssBytes: 96 * MIB, cpuPercent: 4.5, status: 'running' },
  ],
};
const statsSnapshot: SystemProcessStatsResponse = {
  collectedAt: snapshot.collectedAt,
  buckets: [0, 1, 2].map((index) => ({
    ts: Math.floor(snapshot.collectedAt / 300) * 300 - (2 - index) * 300,
    totalRssBytes: (400 + index * 24) * MIB,
    totalCpuPercent: 12 + index,
    selfRssBytes: 256 * MIB,
    lspRssBytes: 128 * MIB,
    opencodeRssBytes: (16 + index * 24) * MIB,
    sampleCount: 60,
  })),
};
const cleanups: Array<() => void> = [];

async function settle() {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function mountSettings() {
  const utils = mount(
    <SettingsPage
      tab="resources"
      paletteConfig={DEFAULT_PALETTE_CONFIG}
      paletteLoadState="ready"
      paletteLoadError=""
    />,
  );
  cleanups.push(utils.unmount);
  return utils;
}

function mountPanel(
  loadProcesses = api.getSystemProcesses,
  loadStats = api.getSystemProcessStats,
) {
  const utils = mount(<SystemResourcePanel loadProcesses={loadProcesses} loadStats={loadStats} />);
  cleanups.push(utils.unmount);
  return utils;
}

beforeEach(() => {
  vi.clearAllMocks();
  stubMatchMedia(false);
  vi.mocked(api.getSystemProcesses).mockResolvedValue(snapshot);
  vi.mocked(api.getSystemProcessStats).mockResolvedValue(statsSnapshot);
});

afterEach(async () => {
  while (cleanups.length) {
    const unmount = cleanups.pop()!;
    await act(async () => unmount());
  }
  vi.useRealTimers();
});

describe('SettingsPage 资源子标签', () => {
  it('深链直达，按自身 / 托管 LSP / 托管 opencode / shell 命令分组并显示合计', async () => {
    const { container } = mountSettings();
    await settle();

    expect(container.querySelector('#tab-resources')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('#panel-resources')).not.toBeNull();
    expect(resolveRoute('/configs#resources')).toEqual({ kind: 'page', page: 'configs', fragment: 'resources' });
    expect(container.textContent).toContain('ocdeck 自身');
    expect(container.textContent).toContain('托管 LSP');
    expect(container.textContent).toContain('托管 opencode');
    expect(container.textContent).toContain('ocdeck-server');
    expect(container.textContent).toContain('256.0 MB');
    expect([...container.querySelectorAll('.resource-group-row th > span:first-child')].map((el) => el.textContent)).toEqual([
      'ocdeck 自身', '托管 LSP', '托管 opencode', '托管 shell 命令',
    ]);
    const command = container.querySelector('.resource-command-name');
    expect(command?.textContent).toBe('go test ./internal/...');
    expect(command?.getAttribute('title')).toBe('go test ./internal/...');
    expect(command?.closest('tr')?.textContent).toContain('404');
    expect(command?.closest('tr')?.textContent).toContain('96.0 MB');
    expect(command?.closest('tr')?.textContent).toContain('4.5%');
    expect(container.textContent).toContain('全部相关进程合计（4 个进程）');
    expect(container.querySelector('.resource-summary-value')?.textContent).toBe('544.0 MB');
    expect(container.querySelector('.resource-summary-secondary')?.textContent).toContain('4 个');
    expect(container.querySelector('.resource-summary-secondary')?.textContent).toContain('19.5%');
    expect(container.querySelector('.resource-table tfoot .resource-number')?.textContent).toBe('544.0 MB');
    expect(container.querySelector('.memory-trend-line')).not.toBeNull();
    expect(api.getSystemProcessStats).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.getSystemProcessStats).mock.calls[0][0]).toBe(vi.mocked(api.getSystemProcesses).mock.calls[0][0]);
    expect(container.textContent).toContain('544.0 MB');
    expect(container.textContent).toContain('19.5%');
    expect(container.textContent).toContain('每 5 秒自动刷新');
    expect(container.textContent).toContain('采集于');
  });

  it('内存达到 GB 级别时换单位显示', async () => {
    vi.mocked(api.getSystemProcesses).mockResolvedValue({
      collectedAt: snapshot.collectedAt,
      processes: [
        { name: 'ocdeck-server', category: 'self', pid: 101, rssBytes: Math.floor(1.3 * 1024 * MIB), cpuPercent: 1, status: 'running' },
        { name: 'opencode service', category: 'opencode', pid: 303, rssBytes: 2 * 1024 * MIB, cpuPercent: 1, status: 'running' },
      ],
    });
    const { container } = mountPanel();
    await settle();

    expect(container.textContent).toContain('1.3 GB');
    expect(container.textContent).toContain('2.0 GB');
    // 合计 3.3 GB 同样换单位，且不再出现 GB 级数值的 MB 表达
    expect(container.textContent).toContain('3.3 GB');
    expect(container.textContent).not.toContain('3,379.2 MB');
  });

  it('缺进程是正常空态，不渲染错误告警', async () => {
    vi.mocked(api.getSystemProcesses).mockResolvedValue({ collectedAt: snapshot.collectedAt, processes: [snapshot.processes[0]] });
    const { container } = mountPanel();
    await settle();

    expect(container.textContent).toContain('当前没有运行中的 gopls 进程。');
    expect(container.textContent).toContain('未发现运行中的 opencode 进程。');
    expect(container.textContent).not.toContain('托管 shell 命令');
    expect(container.querySelector('.od-alert-danger')).toBeNull();
    expect(container.textContent).toContain('全部相关进程合计（1 个进程）');
  });

  it('每 5 秒静默更新；后台失败保留上次快照并提示陈旧', async () => {
    vi.useFakeTimers();
    const first = { ...snapshot, processes: [{ ...snapshot.processes[0], rssBytes: 100 * MIB }] };
    const second = { ...snapshot, processes: [{ ...snapshot.processes[0], rssBytes: 120 * MIB }] };
    const loader = vi.fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second)
      .mockRejectedValueOnce(new Error('offline'));
    const { container } = mountPanel(loader);
    await settle();
    expect(container.textContent).toContain('100.0 MB');

    await act(async () => { vi.advanceTimersByTime(5000); });
    await settle();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('120.0 MB');
    expect(container.textContent).not.toContain('刷新中…');

    await act(async () => { vi.advanceTimersByTime(5000); });
    await settle();
    expect(container.textContent).toContain('120.0 MB');
    expect(container.textContent).toContain('刷新失败，当前显示上次采集结果。读取资源占用失败，请稍后重试。');
    expect(api.getSystemProcessStats).toHaveBeenCalledTimes(3);
  });

  it('趋势接口失败不阻塞进程表格，不足两个桶时显示收集中', async () => {
    const statsLoader = vi.fn().mockRejectedValue(new Error('stats offline'));
    const { container } = mountPanel(api.getSystemProcesses, statsLoader);
    await settle();

    expect(container.querySelector('.resource-table')).not.toBeNull();
    expect(container.querySelector('.od-alert-danger')).toBeNull();
    expect(container.textContent).toContain('数据收集中，稍后可见趋势');
    expect(container.querySelector('.memory-trend-svg')).toBeNull();
  });

  it('手动刷新保留现值，仅按钮显示进行态', async () => {
    let resolveNext!: (value: SystemProcessesResponse) => void;
    const loader = vi.fn()
      .mockResolvedValueOnce(snapshot)
      .mockImplementationOnce(() => new Promise<SystemProcessesResponse>((resolve) => { resolveNext = resolve; }));
    const { container } = mountPanel(loader);
    await settle();
    const button = [...container.querySelectorAll('button')].find((el) => el.textContent === '立即刷新')!;
    await act(async () => { button.click(); });
    expect(container.textContent).toContain('刷新中…');
    expect(container.textContent).toContain('256.0 MB');

    await act(async () => { resolveNext(snapshot); });
    await settle();
    expect(container.textContent).not.toContain('刷新中…');
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('404 明确显示接口未接入；卸载中止在途采集', async () => {
    let signal: AbortSignal | undefined;
    const loader = vi.fn((nextSignal?: AbortSignal) => {
      signal = nextSignal;
      return Promise.reject(new ApiError(404, 'not_found', 'missing'));
    });
    const utils = mountPanel(loader);
    await settle();
    expect(utils.container.textContent).toContain('资源采集接口尚未接入。');
    expect(utils.container.querySelector('.resource-table')).toBeNull();

    const unmount = cleanups.pop()!;
    await act(async () => unmount());
    expect(signal?.aborted).toBe(true);
  });
});
