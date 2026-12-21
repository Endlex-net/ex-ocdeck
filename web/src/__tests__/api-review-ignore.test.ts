// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { api } from '../api';

/* ==================== 屏蔽规则 API 端点（master-view M4 修订） ====================
 * 全局规则端点为 /config/review-ignore（后端已完工）；项目级仍为 /projects/{id}/review-ignore。
 * 仅 mock fetch，直接保护路径、方法与 JSON 形状。 */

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

function okJson(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function lastCall(): { url: string; method: string; body: unknown } {
  const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [string, RequestInit];
  return {
    url,
    method: init.method ?? 'GET',
    body: init.body ? JSON.parse(String(init.body)) : undefined,
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(() => Promise.resolve(okJson({ patterns: ['*.snap'] })));
});

describe('屏蔽规则 API 端点', () => {
  it('全局 GET /api/v1/config/review-ignore', async () => {
    const r = await api.getGlobalReviewIgnore();
    expect(lastCall()).toMatchObject({ url: '/api/v1/config/review-ignore', method: 'GET' });
    expect(r).toEqual({ patterns: ['*.snap'] });
  });

  it('全局 PUT /api/v1/config/review-ignore 整体替换 {patterns}', async () => {
    await api.putGlobalReviewIgnore(['*_test.go']);
    expect(lastCall()).toEqual({
      url: '/api/v1/config/review-ignore',
      method: 'PUT',
      body: { patterns: ['*_test.go'] },
    });
  });

  it('项目级端点保持 /projects/{id}/review-ignore 不变', async () => {
    await api.getReviewIgnore('p1');
    expect(lastCall()).toMatchObject({ url: '/api/v1/projects/p1/review-ignore', method: 'GET' });
  });
});
