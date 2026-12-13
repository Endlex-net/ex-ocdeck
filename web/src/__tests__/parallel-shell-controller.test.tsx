// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { ApiError } from '../api';
import type { TerminalInfo } from '../types';
import type { TerminalSelection } from '../parallel-workspace/model';
import {
  createShellController,
  SHELL_RESULT_UNKNOWN_MESSAGE,
  type ShellApi,
} from '../parallel-workspace/shell-controller';

/* 每栏 Shell 仲裁契约（parallel-orchestration-console tasks 3.1）：
 * deferred GET/POST/DELETE 乱序、mutation 中切换标签、失活/移除后过期、结果未知对账、
 * DELETE 按提交时选择回退、401 透传、缺失保存 Shell 提示且不自动新建。 */

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function terms(...ids: string[]): TerminalInfo[] {
  return ids.map((terminal_id) => ({ terminal_id }));
}

function setup(initial: TerminalSelection = { kind: 'ai' }) {
  let selection = initial;
  const picked: TerminalSelection[] = [];
  const calls = {
    list: [] as Deferred<TerminalInfo[]>[],
    create: [] as Deferred<TerminalInfo>[],
    close: [] as Deferred<void>[],
  };
  const api: ShellApi = {
    listTerminals: () => {
      const d = deferred<TerminalInfo[]>();
      calls.list.push(d);
      return d.promise;
    },
    createTerminal: () => {
      const d = deferred<TerminalInfo>();
      calls.create.push(d);
      return d.promise;
    },
    closeTerminal: () => {
      const d = deferred<void>();
      calls.close.push(d);
      return d.promise;
    },
  };
  const ctl = createShellController({
    taskID: 't1',
    api,
    getSelection: () => selection,
    selectTerminal: (s) => {
      selection = s;
      picked.push(s);
    },
  });
  ctl.attach();
  /** 模拟父层用户点击标签：记录版本并写入选择。 */
  const userSelect = (s: TerminalSelection) => ctl.select(s);
  /** 模拟父层外部改写选择（不经控制器）。 */
  const parentSet = (s: TerminalSelection) => {
    selection = s;
    ctl.noteSelection(s);
  };
  return {
    ctl,
    calls,
    picked,
    userSelect,
    parentSet,
    selection: () => selection,
  };
}

async function flush() {
  await new Promise((r) => setTimeout(r, 0));
}

describe('ShellController：GET 与 mutation 仲裁', () => {
  it('旧 GET 晚于 mutation 开始到达时整体丢弃，新列表才生效', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(true);
    expect(calls.list).toHaveLength(1);
    ctl.createShell();
    calls.list[0].resolve(terms('sh-old'));
    await flush();
    expect(ctl.getState().shells).toBeNull();
    expect(ctl.getState().listStatus).toBe('idle');
  });

  it('POST 成功：重新对账，selectionVersion 未变时选中新 Shell', async () => {
    const { ctl, calls, selection } = setup();
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    ctl.createShell();
    calls.create[0].resolve({ terminal_id: 'sh-new' });
    await flush();
    expect(calls.list).toHaveLength(2);
    expect(selection()).toEqual({ kind: 'shell', shellID: 'sh-new' });
    calls.list[1].resolve(terms('sh-a', 'sh-new'));
    await flush();
    expect(ctl.getState().shells).toEqual(['sh-a', 'sh-new']);
  });

  it('mutation 中切换标签：POST 成功只重新对账，不覆盖用户新选择', async () => {
    const { ctl, calls, picked, userSelect, selection } = setup();
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    ctl.createShell();
    userSelect({ kind: 'shell', shellID: 'sh-a' });
    const before = picked.length;
    calls.create[0].resolve({ terminal_id: 'sh-new' });
    await flush();
    expect(picked.length).toBe(before);
    expect(selection()).toEqual({ kind: 'shell', shellID: 'sh-a' });
    expect(calls.list).toHaveLength(2);
  });

  it('列表 loading 中 mutation 开始：旧 GET 结果不写回，但成功列表覆盖后即可对账', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(true);
    expect(ctl.getState().listStatus).toBe('loading');
    ctl.closeShell('sh-a'); // 无列表前 shells=null，不发请求
    expect(calls.close).toHaveLength(0);
    ctl.createShell();
    expect(ctl.getState().listStatus).toBe('idle');
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    expect(ctl.getState().shells).toBeNull();
  });
});

describe('ShellController：DELETE 与选择', () => {
  it('DELETE 成功按提交时的当前选择判定：当前选择已切走则不回退 AI', async () => {
    const { ctl, calls, userSelect, selection } = setup({ kind: 'shell', shellID: 'sh-a' });
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a', 'sh-b'));
    await flush();
    ctl.closeShell('sh-a');
    userSelect({ kind: 'shell', shellID: 'sh-b' });
    calls.close[0].resolve();
    await flush();
    expect(selection()).toEqual({ kind: 'shell', shellID: 'sh-b' });
    expect(calls.list).toHaveLength(2);
  });

  it('DELETE 成功时若提交时仍选中被删 Shell 则回退 AI', async () => {
    const { ctl, calls, selection } = setup({ kind: 'shell', shellID: 'sh-a' });
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a', 'sh-b'));
    await flush();
    ctl.closeShell('sh-a');
    calls.close[0].resolve();
    await flush();
    expect(selection()).toEqual({ kind: 'ai' });
    expect(calls.list).toHaveLength(2);
  });

  it('关闭目标不属于本栏列表时不发请求', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    ctl.closeShell('sh-zzz');
    expect(calls.close).toHaveLength(0);
  });

  it('非 ready（运行实例未决）时暂停全部 mutation', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(false);
    ctl.createShell();
    expect(calls.create).toHaveLength(0);
  });
});

describe('ShellController：结果未知与过期回包', () => {
  it('POST 网络错误：清 busy、显示结果未知、仅一次列表对账，不自动重试 POST', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    ctl.createShell();
    calls.create[0].reject(new ApiError(0, 'network_error', 'offline'));
    await flush();
    expect(ctl.getState().busy).toBeNull();
    expect(ctl.getState().opError).toBe(SHELL_RESULT_UNKNOWN_MESSAGE);
    expect(calls.create).toHaveLength(1);
    expect(calls.list).toHaveLength(2);
  });

  it('DELETE 失败同样显示结果未知并对账一次', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    ctl.closeShell('sh-a');
    calls.close[0].reject(new ApiError(500, 'internal', 'boom'));
    await flush();
    expect(ctl.getState().opError).toBe(SHELL_RESULT_UNKNOWN_MESSAGE);
    expect(calls.close).toHaveLength(1);
    expect(calls.list).toHaveLength(2);
  });

  it('失活/重新 runtime 后旧 POST 成功与失败均无副作用，且不清除新 busy', async () => {
    const { ctl, calls, picked } = setup();
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    ctl.createShell();
    ctl.setReady(false);
    ctl.invalidate();
    ctl.setReady(true);
    expect(calls.list).toHaveLength(2);
    ctl.createShell();
    expect(ctl.getState().busy).toBe('create');

    calls.create[0].reject(new ApiError(500, 'internal', 'stale'));
    await flush();
    expect(ctl.getState().busy).toBe('create');
    expect(ctl.getState().opError).toBe('');
    expect(calls.list).toHaveLength(2);

    calls.create[1].resolve({ terminal_id: 'sh-fresh' });
    await flush();
    expect(picked[picked.length - 1]).toEqual({ kind: 'shell', shellID: 'sh-fresh' });
  });

  it('过期 POST 成功不选中新 Shell、不发起列表', async () => {
    const { ctl, calls, picked } = setup();
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    ctl.createShell();
    ctl.detach();
    ctl.attach();
    const pickedBefore = picked.length;
    calls.create[0].resolve({ terminal_id: 'sh-stale' });
    await flush();
    expect(picked.length).toBe(pickedBefore);
    expect(calls.list).toHaveLength(1);
  });

  it('runtime 失效后旧 GET 的成功与错误都不写回列表与错误', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(true);
    ctl.invalidate();
    calls.list[0].reject(new ApiError(500, 'internal', 'stale'));
    await flush();
    expect(ctl.getState().listError).toBe('');
    expect(ctl.getState().listStatus).toBe('idle');
  });

  it('detach 后在途 GET 回包被丢弃', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(true);
    ctl.detach();
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    expect(ctl.getState().shells).toBeNull();
  });
});

describe('ShellController：401 透传与保存 Shell 恢复', () => {
  it('REST 401 不产生本栏错误提示，全局登出由 api 层处理', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    ctl.createShell();
    calls.create[0].reject(new ApiError(401, 'unauthorized', 'x'));
    await flush();
    expect(ctl.getState().busy).toBeNull();
    expect(ctl.getState().opError).toBe('');
    expect(calls.list).toHaveLength(1);
  });

  it('GET 401 不写入列表错误', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(true);
    calls.list[0].reject(new ApiError(401, 'unauthorized', 'x'));
    await flush();
    expect(ctl.getState().listError).toBe('');
    expect(ctl.getState().listStatus).toBe('idle');
  });

  it('保存 Shell 缺失于最新成功列表：提示并回退 AI，不自动新建 Shell', async () => {
    const { ctl, calls, selection } = setup({ kind: 'shell', shellID: 'sh-x' });
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    expect(ctl.getState().missingShellID).toBe('sh-x');
    expect(selection()).toEqual({ kind: 'ai' });
    expect(calls.create).toHaveLength(0);
    ctl.dismissMissing();
    expect(ctl.getState().missingShellID).toBeNull();
  });

  it('保存 Shell 所在列表加载失败：保留选择，不回退 AI、不提示缺失', async () => {
    const { ctl, calls, selection } = setup({ kind: 'shell', shellID: 'sh-x' });
    ctl.setReady(true);
    calls.list[0].reject(new ApiError(500, 'internal', 'down'));
    await flush();
    expect(selection()).toEqual({ kind: 'shell', shellID: 'sh-x' });
    expect(ctl.getState().missingShellID).toBeNull();
    expect(ctl.getState().shells).toBeNull();
    expect(ctl.getState().listStatus).toBe('error');
    ctl.reload();
    expect(calls.list).toHaveLength(2);
  });

  it('保存 Shell 存在于最新成功列表：保留选择，不提示', async () => {
    const { ctl, calls, selection } = setup({ kind: 'shell', shellID: 'sh-a' });
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    expect(selection()).toEqual({ kind: 'shell', shellID: 'sh-a' });
    expect(ctl.getState().missingShellID).toBeNull();
  });
});

describe('ShellController：失去 ready 即作废在途请求', () => {
  it('GET 在途时 setReady(false)：晚到的缺失结果不回退、不提示、不写选择', async () => {
    const { ctl, calls, picked, selection } = setup({ kind: 'shell', shellID: 'sh-x' });
    ctl.setReady(true);
    ctl.setReady(false);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    expect(picked).toHaveLength(0);
    expect(selection()).toEqual({ kind: 'shell', shellID: 'sh-x' });
    expect(ctl.getState().missingShellID).toBeNull();
    expect(ctl.getState().shells).toBeNull();
    expect(ctl.getState().listStatus).toBe('idle');
  });

  it('GET 在途时 setReady(false)：晚到的错误不写 listError', async () => {
    const { ctl, calls } = setup({ kind: 'shell', shellID: 'sh-x' });
    ctl.setReady(true);
    ctl.setReady(false);
    calls.list[0].reject(new ApiError(500, 'internal', 'late'));
    await flush();
    expect(ctl.getState().listError).toBe('');
    expect(ctl.getState().listStatus).toBe('idle');
    expect(calls.list).toHaveLength(1);
  });

  it('POST 在途时 setReady(false)：晚到成功不选中新 Shell、不对账、清除 busy', async () => {
    const { ctl, calls, picked } = setup();
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    ctl.createShell();
    ctl.setReady(false);
    expect(ctl.getState().busy).toBeNull();
    calls.create[0].resolve({ terminal_id: 'sh-new' });
    await flush();
    expect(picked).toHaveLength(0);
    expect(calls.list).toHaveLength(1);
    expect(ctl.getState().busy).toBeNull();
  });

  it('POST 在途时 setReady(false)：晚到失败不显示结果未知、不重试、不对账', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    ctl.createShell();
    ctl.setReady(false);
    calls.create[0].reject(new ApiError(0, 'network_error', 'offline'));
    await flush();
    expect(ctl.getState().opError).toBe('');
    expect(calls.create).toHaveLength(1);
    expect(calls.list).toHaveLength(1);
  });

  it('DELETE 在途时 setReady(false)：晚到成功不回退 AI、不补偿、不对账', async () => {
    const { ctl, calls, picked, selection } = setup({ kind: 'shell', shellID: 'sh-a' });
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a', 'sh-b'));
    await flush();
    ctl.closeShell('sh-a');
    ctl.setReady(false);
    calls.close[0].resolve();
    await flush();
    expect(picked).toHaveLength(0);
    expect(selection()).toEqual({ kind: 'shell', shellID: 'sh-a' });
    expect(calls.close).toHaveLength(1);
    expect(calls.list).toHaveLength(1);
  });

  it('DELETE 在途时 setReady(false)：晚到失败不显示结果未知、不重试', async () => {
    const { ctl, calls } = setup({ kind: 'shell', shellID: 'sh-a' });
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    ctl.closeShell('sh-a');
    ctl.setReady(false);
    calls.close[0].reject(new ApiError(500, 'internal', 'late'));
    await flush();
    expect(ctl.getState().opError).toBe('');
    expect(calls.close).toHaveLength(1);
    expect(calls.list).toHaveLength(1);
  });

  it('setReady(false) 不推进 epoch；再次 ready 按普通方式重新加载列表', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    const epoch = ctl.getState().epoch;
    ctl.setReady(false);
    expect(ctl.getState().epoch).toBe(epoch);
    ctl.setReady(true);
    expect(calls.list).toHaveLength(2);
    calls.list[1].resolve(terms('sh-a', 'sh-b'));
    await flush();
    expect(ctl.getState().shells).toEqual(['sh-a', 'sh-b']);
  });

  it('re-ready 后旧 POST 晚到不清除新 mutation 的 busy', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    ctl.createShell();
    ctl.setReady(false);
    ctl.setReady(true);
    calls.list[1].resolve(terms('sh-a'));
    await flush();
    ctl.createShell();
    expect(ctl.getState().busy).toBe('create');
    calls.create[0].reject(new ApiError(500, 'internal', 'stale'));
    await flush();
    expect(ctl.getState().busy).toBe('create');
    expect(ctl.getState().opError).toBe('');
  });
});

describe('ShellController：runtimeEpoch', () => {
  it('invalidate 推进 epoch 并清空列表与 busy', async () => {
    const { ctl, calls } = setup();
    ctl.setReady(true);
    calls.list[0].resolve(terms('sh-a'));
    await flush();
    const epoch = ctl.getState().epoch;
    ctl.invalidate();
    expect(ctl.getState().epoch).toBe(epoch + 1);
    expect(ctl.getState().shells).toBeNull();
  });
});
