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
  get length() {
    return 0;
  },
});

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ status: 'warming' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }));
});

describe('api.lspNavigate', () => {
  it('以 0-based 坐标请求，includeTests 缺省为 0', async () => {
    const r = await api.lspNavigate('t1', 'a/b.go', 4, 9, false, false);

    const url = String(fetchMock.mock.calls[0][0]);
    expect(url.startsWith('/api/v1/tasks/t1/lsp/navigate?')).toBe(true);
    const qs = new URLSearchParams(url.split('?')[1]);
    expect(qs.get('path')).toBe('a/b.go');
    expect(qs.get('line')).toBe('4');
    expect(qs.get('character')).toBe('9');
    expect(qs.get('includeTests')).toBe('0');
    expect(qs.get('includeGenerated')).toBe('0');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'GET' });
    expect(r.status).toBe('warming');
  });

  it('includeTests/includeGenerated=true 带 1 并透传取消信号', async () => {
    const controller = new AbortController();
    await api.lspNavigate('t1', 'x.go', 0, 0, true, true, controller.signal);

    const url = String(fetchMock.mock.calls[0][0]);
    const qs = new URLSearchParams(url.split('?')[1]);
    expect(qs.get('includeTests')).toBe('1');
    expect(qs.get('includeGenerated')).toBe('1');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ signal: controller.signal });
  });
});
