// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
vi.stubGlobal('localStorage', {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  get length() { return 0; },
});

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ buckets: [], collectedAt: 1797728523 }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }));
});

describe('api.getSystemProcessStats', () => {
  it('请求 24 小时趋势端点并透传取消信号', async () => {
    const controller = new AbortController();
    const result = await api.getSystemProcessStats(controller.signal);

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/system/processes/stats?hours=24', expect.objectContaining({
      method: 'GET',
      signal: controller.signal,
    }));
    expect(result.collectedAt).toBe(1797728523);
    expect(result.buckets).toEqual([]);
  });
});
