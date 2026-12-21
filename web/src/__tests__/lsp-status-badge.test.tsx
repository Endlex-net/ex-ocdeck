// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { api } from '../api';
import { LSP_STATUS_POLL_MS, LspStatusBadge } from '../components/nav/LspStatusBadge';
import type { LspStatusResponse } from '../types';
import { mount, rerender } from './cm-test-env';

vi.mock('../api', () => ({
  api: { lspStatus: vi.fn() },
}));

/* LSP 状态灯：四态渲染与 tooltip、5s 轮询与卸载清理、refreshSeq 立即补拉、
 * 代际守卫（中止的旧请求不写入）、轮询失败保留上一次状态。 */

const flush = () =>
  act(async () => {
    for (let i = 0; i < 3; i++) await Promise.resolve();
  });
const statusOf = (c: HTMLElement) => c.querySelector<HTMLElement>('.lsp-status');
const lspCalls = () => vi.mocked(api.lspStatus).mock.calls.length;

beforeEach(() => {
  vi.mocked(api.lspStatus).mockReset();
});

describe('LspStatusBadge 四态渲染', () => {
  it.each<[LspStatusResponse, string, string]>([
    [{ status: 'ready' }, 'ready', 'LSP 就绪'],
    [{ status: 'warming' }, 'warming', 'LSP 启动中…'],
    [{ status: 'idle' }, 'idle', 'LSP 未启动'],
    [{ status: 'unavailable' }, 'unavailable', 'LSP 不可用'],
  ])('%j 渲染为 %s 态「%s」', async (resp, cls, label) => {
    vi.mocked(api.lspStatus).mockResolvedValue(resp);
    const { container, unmount } = mount(<LspStatusBadge taskID="t1" active refreshSeq={0} />);
    await flush();
    const el = statusOf(container);
    expect(el?.classList.contains(`lsp-status-${cls}`)).toBe(true);
    expect(el?.textContent).toBe(label);
    unmount();
  });

  it('unavailable：tooltip 展示 detail 与 installHint；其余状态无 tooltip', async () => {
    vi.mocked(api.lspStatus).mockResolvedValueOnce({
      status: 'unavailable',
      detail: 'gopls 崩溃，已熔断',
      installHint: 'go install golang.org/x/tools/gopls@latest',
    });
    const { container, unmount } = mount(<LspStatusBadge taskID="t1" active refreshSeq={0} />);
    await flush();
    expect(statusOf(container)?.title).toBe('gopls 崩溃，已熔断\ngo install golang.org/x/tools/gopls@latest');
    unmount();

    vi.mocked(api.lspStatus).mockResolvedValueOnce({ status: 'ready', detail: '内部细节' });
    const second = mount(<LspStatusBadge taskID="t1" active refreshSeq={0} />);
    await flush();
    expect(statusOf(second.container)?.hasAttribute('title')).toBe(false);
    second.unmount();
  });

  it('首个响应前不渲染', () => {
    vi.mocked(api.lspStatus).mockReturnValue(new Promise(() => {}));
    const { container, unmount } = mount(<LspStatusBadge taskID="t1" active refreshSeq={0} />);
    expect(statusOf(container)).toBeNull();
    unmount();
  });
});

describe('LspStatusBadge 轮询与清理', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(api.lspStatus).mockResolvedValue({ status: 'ready' });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('激活时立即拉取，之后每 5s 一次；卸载后停止', async () => {
    const { container, unmount } = mount(<LspStatusBadge taskID="t1" active refreshSeq={0} />);
    await flush();
    expect(lspCalls()).toBe(1);
    expect(statusOf(container)?.classList.contains('lsp-status-ready')).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(LSP_STATUS_POLL_MS);
    });
    expect(lspCalls()).toBe(2);
    unmount();
    await act(async () => {
      vi.advanceTimersByTime(LSP_STATUS_POLL_MS * 3);
    });
    expect(lspCalls()).toBe(2);
  });

  it('未激活时不拉取', async () => {
    const { unmount } = mount(<LspStatusBadge taskID="t1" active={false} refreshSeq={0} />);
    await act(async () => {
      vi.advanceTimersByTime(LSP_STATUS_POLL_MS * 2);
    });
    expect(lspCalls()).toBe(0);
    unmount();
  });

  it('refreshSeq 变化立即补拉，并中止在途旧请求（其迟到响应不写入）', async () => {
    let resolveFirst!: (r: LspStatusResponse) => void;
    vi.mocked(api.lspStatus).mockReturnValueOnce(
      new Promise<LspStatusResponse>((res) => {
        resolveFirst = res;
      }),
    );
    const { container, root, unmount } = mount(<LspStatusBadge taskID="t1" active refreshSeq={0} />);
    const firstSignal = vi.mocked(api.lspStatus).mock.calls[0][1] as AbortSignal;
    rerender(root, <LspStatusBadge taskID="t1" active refreshSeq={1} />);
    expect(firstSignal.aborted).toBe(true);
    expect(lspCalls()).toBe(2);
    await flush();
    expect(statusOf(container)?.classList.contains('lsp-status-ready')).toBe(true);
    await act(async () => {
      resolveFirst({ status: 'unavailable' });
    });
    expect(statusOf(container)?.classList.contains('lsp-status-ready')).toBe(true);
    unmount();
  });

  it('轮询失败保留上一次状态', async () => {
    vi.mocked(api.lspStatus)
      .mockResolvedValueOnce({ status: 'warming' })
      .mockRejectedValueOnce(new Error('network down'));
    const { container, unmount } = mount(<LspStatusBadge taskID="t1" active refreshSeq={0} />);
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(LSP_STATUS_POLL_MS);
    });
    await flush();
    expect(lspCalls()).toBe(2);
    expect(statusOf(container)?.classList.contains('lsp-status-warming')).toBe(true);
    unmount();
  });
});
