import { describe, it, expect, vi } from 'vitest';
import {
  createParallelWorkspaceStore,
  decodeParallelWorkspace,
  encodeParallelWorkspace,
  PARALLEL_WORKSPACE_STORAGE_KEY,
  type ParallelWorkspaceStorage,
} from '../parallel-workspace/persistence';
import { parallelWorkspaceReducer, createParallelWorkspace, type ParallelWorkspaceConfigV1 } from '../parallel-workspace/model';

const raw = (value: unknown) => JSON.stringify(value);

/** 内存 Storage 假实现，记录写入次数。 */
function memoryStorage(initial?: string) {
  const data = new Map<string, string>();
  if (initial !== undefined) data.set(PARALLEL_WORKSPACE_STORAGE_KEY, initial);
  const setItem = vi.fn((key: string, value: string) => {
    data.set(key, value);
  });
  const storage: ParallelWorkspaceStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem,
  };
  return { storage, setItem, data };
}

describe('持久化 key 与根结构恢复', () => {
  it('key 固定为 ocdeck:parallel-workspace', () => {
    expect(PARALLEL_WORKSPACE_STORAGE_KEY).toBe('ocdeck:parallel-workspace');
  });

  it('键不存在：空配置且无提示', () => {
    expect(decodeParallelWorkspace(null)).toEqual({ config: { version: 1, columns: [] } });
  });

  it('损坏 JSON / 根结构错误 / 未知 version：空配置 + unrecovered，不自动选任务', () => {
    const bad = [
      '{not json',
      raw([1, 2]),
      raw({ version: 2, columns: [] }),
      raw({ version: 1 }),
      raw({ version: 1, columns: 'x' }),
      raw(null),
    ];
    for (const b of bad) {
      const r = decodeParallelWorkspace(b);
      expect(r.config).toEqual({ version: 1, columns: [] });
      expect(r.warning).toBe('unrecovered');
    }
  });

  it('读取抛错：unrecovered，且 load 不写回存储', () => {
    const setItem = vi.fn();
    const store = createParallelWorkspaceStore(() => ({
      getItem: () => {
        throw new Error('denied');
      },
      setItem,
    }));
    expect(store.load()).toEqual({ config: { version: 1, columns: [] }, warning: 'unrecovered' });
    expect(setItem).not.toHaveBeenCalled();
  });

  it('访问 storage 本身抛错（如沙箱禁用）同样归入 unrecovered', () => {
    const store = createParallelWorkspaceStore(() => {
      throw new Error('SecurityError');
    });
    expect(store.load().warning).toBe('unrecovered');
  });

  it('损坏内容 load 后不立即覆盖原值', () => {
    const { storage, setItem, data } = memoryStorage('{broken');
    const store = createParallelWorkspaceStore(() => storage);
    store.load();
    expect(setItem).not.toHaveBeenCalled();
    expect(data.get(PARALLEL_WORKSPACE_STORAGE_KEY)).toBe('{broken');
  });
});

describe('version 1 逐栏 sanitizer', () => {
  it('丢弃空/非字符串 taskID；重复 taskID 保留首次出现；提示 sanitized', () => {
    const r = decodeParallelWorkspace(
      raw({
        version: 1,
        columns: [
          { taskID: '', terminal: { kind: 'ai' } },
          { taskID: 7, terminal: { kind: 'ai' } },
          { taskID: 'a', terminal: { kind: 'shell', shellID: 's1' } },
          { taskID: 'a', terminal: { kind: 'ai' } },
          null,
        ],
      }),
    );
    expect(r.config.columns).toEqual([{ taskID: 'a', terminal: { kind: 'shell', shellID: 's1' } }]);
    expect(r.warning).toBe('sanitized');
  });

  it('仅保留前 4 项，超额提示 sanitized', () => {
    const cols = ['a', 'b', 'c', 'd', 'e'].map((taskID) => ({ taskID, terminal: { kind: 'ai' } }));
    const r = decodeParallelWorkspace(raw({ version: 1, columns: cols }));
    expect(r.config.columns.map((c) => c.taskID)).toEqual(['a', 'b', 'c', 'd']);
    expect(r.warning).toBe('sanitized');
  });

  it('非法 terminal 回退 AI 并警告；合法 Shell ID 原样保留（即使列表未加载）', () => {
    const r = decodeParallelWorkspace(
      raw({
        version: 1,
        columns: [
          { taskID: 'a', terminal: { kind: 'shell', shellID: 'not-yet-listed' } },
          { taskID: 'b', terminal: { kind: 'bogus' } },
          { taskID: 'c' },
        ],
      }),
    );
    expect(r.config.columns).toEqual([
      { taskID: 'a', terminal: { kind: 'shell', shellID: 'not-yet-listed' } },
      { taskID: 'b', terminal: { kind: 'ai' } },
      { taskID: 'c', terminal: { kind: 'ai' } },
    ]);
    expect(r.warning).toBe('sanitized');
  });

  it('shell terminal 缺 shellID 视为非法回退 AI', () => {
    const r = decodeParallelWorkspace(raw({ version: 1, columns: [{ taskID: 'a', terminal: { kind: 'shell', shellID: '' } }] }));
    expect(r.config.columns[0].terminal).toEqual({ kind: 'ai' });
    expect(r.warning).toBe('sanitized');
  });

  it('width 有限数值取整并 clamp 到 [560,1200]；非法 width 视为缺省', () => {
    const r = decodeParallelWorkspace(
      raw({
        version: 1,
        columns: [
          { taskID: 'a', terminal: { kind: 'ai' }, width: 100.4 },
          { taskID: 'b', terminal: { kind: 'ai' }, width: 9999 },
          { taskID: 'c', terminal: { kind: 'ai' }, width: 701.6 },
          { taskID: 'd', terminal: { kind: 'ai' }, width: 'wide' },
        ],
      }),
    );
    expect(r.config.columns.map((c) => c.width)).toEqual([560, 1200, 702, undefined]);
    expect('width' in r.config.columns[3]).toBe(false);
    expect(r.warning).toBeUndefined();
  });

  it('缺失/未知任务 ID 原样保留，不按活跃集合清理', () => {
    const r = decodeParallelWorkspace(raw({ version: 1, columns: [{ taskID: 'gone', terminal: { kind: 'ai' } }] }));
    expect(r.config.columns).toEqual([{ taskID: 'gone', terminal: { kind: 'ai' } }]);
    expect(r.warning).toBeUndefined();
  });

  it('currentTaskID 不在恢复栏位中时归一为首个 taskID；无栏则省略', () => {
    const withCurrent = decodeParallelWorkspace(
      raw({ version: 1, columns: [{ taskID: 'a', terminal: { kind: 'ai' } }, { taskID: 'b', terminal: { kind: 'ai' } }], currentTaskID: 'zz' }),
    );
    expect(withCurrent.config.currentTaskID).toBe('a');
    const kept = decodeParallelWorkspace(
      raw({ version: 1, columns: [{ taskID: 'a', terminal: { kind: 'ai' } }, { taskID: 'b', terminal: { kind: 'ai' } }], currentTaskID: 'b' }),
    );
    expect(kept.config.currentTaskID).toBe('b');
    const empty = decodeParallelWorkspace(raw({ version: 1, columns: [] }));
    expect(empty.config.currentTaskID).toBeUndefined();
    expect(JSON.parse(encodeParallelWorkspace(empty.config))).not.toHaveProperty('currentTaskID');
  });
});

describe('写入：仅显式 save，失败保留内存', () => {
  it('encode 只包含 version/columns/currentTaskID，并省略 undefined 字段', () => {
    const cfg: ParallelWorkspaceConfigV1 = {
      version: 1,
      columns: [{ taskID: 'a', terminal: { kind: 'ai' }, width: undefined }],
      currentTaskID: undefined,
    };
    expect(JSON.parse(encodeParallelWorkspace(cfg))).toEqual({ version: 1, columns: [{ taskID: 'a', terminal: { kind: 'ai' } }] });
  });

  it('save 写入 key 且可被 load 原样读回', () => {
    const { storage, setItem } = memoryStorage();
    const store = createParallelWorkspaceStore(() => storage);
    const cfg = parallelWorkspaceReducer(createParallelWorkspace(), { type: 'add', taskID: 'a', active: true });
    expect(store.save(cfg)).toEqual({ ok: true });
    expect(setItem).toHaveBeenCalledWith(PARALLEL_WORKSPACE_STORAGE_KEY, expect.any(String));
    expect(store.load()).toEqual({ config: cfg });
  });

  it('写入失败返回 error，调用方内存配置不被改写（纯 reducer 结果仍有效）', () => {
    const store = createParallelWorkspaceStore(() => ({
      getItem: () => null,
      setItem: () => {
        throw new DOMException('quota', 'QuotaExceededError');
      },
    }));
    const cfg = parallelWorkspaceReducer(createParallelWorkspace(), { type: 'add', taskID: 'a', active: true });
    const result = store.save(cfg);
    expect(result.ok).toBe(false);
    expect(cfg.columns.map((c) => c.taskID)).toEqual(['a']);
  });

  it('load 不触发任何写入；损坏值保留直至用户显式提交', () => {
    const { storage, setItem } = memoryStorage(raw({ version: 9, columns: [] }));
    createParallelWorkspaceStore(() => storage).load();
    expect(setItem).not.toHaveBeenCalled();
  });
});
