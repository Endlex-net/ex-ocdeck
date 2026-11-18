import { describe, it, expect, vi } from 'vitest';
import { createStore, type StoreDeps, type StreamHandlers } from '../hooks';
import type { Project } from '../types';

const p = (id: string): Project => ({
  id,
  name: id,
  path: '/p/' + id,
  kind: 'repo',
  default_branch: 'main',
  created_at: 0,
  task_count: 0,
  tasks_by_status: {},
  tasks: [],
});

/** 可控 loader：每次调用返回一个 deferred，按调用序号 resolve/reject。 */
function deferredLoader() {
  const calls: Array<{ resolve: (v: Project[]) => void; reject: (e: Error) => void }> = [];
  const loader = vi.fn(
    () =>
      new Promise<Project[]>((resolve, reject) => {
        calls.push({ resolve, reject });
      }),
  );
  return {
    loader,
    resolve: (i: number, v: Project[]) => calls[i].resolve(v),
    reject: (i: number, e: Error) => calls[i].reject(e),
  };
}

/** 记录每个订阅及其 close 调用；live() 为未关闭的订阅数。 */
function fakeStreams() {
  const subs: Array<{ handlers: StreamHandlers; close: ReturnType<typeof vi.fn> }> = [];
  const factory = vi.fn((handlers: StreamHandlers) => {
    const close = vi.fn();
    subs.push({ handlers, close });
    return { close };
  });
  const live = () => subs.filter((s) => s.close.mock.calls.length === 0).length;
  return { subs, factory, live };
}

async function flush(n = 10) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

const ids = (projects: Project[]) => projects.map((x) => x.id);

describe('projects store 双向来源栅栏（design D2 §1-5）', () => {
  it('SSE 数据帧先于 REST 提交：迟到的旧 REST 整体丢弃，不改 projects/error，不重启流', async () => {
    const loads = deferredLoader();
    const streams = fakeStreams();
    const handle = createStore({ loader: loads.loader, streamFactory: streams.factory });
    // REST R1 在途（index 0，revision=0 generation=0）
    streams.subs[0].handlers.onData([p('live')]);
    expect(ids(handle.getSnapshot().projects)).toEqual(['live']);
    loads.resolve(0, [p('stale')]);
    await flush();
    expect(ids(handle.getSnapshot().projects)).toEqual(['live']);
    expect(handle.getSnapshot().error).toBe('');
    expect(streams.factory).toHaveBeenCalledTimes(1);
    expect(streams.subs[0].close).not.toHaveBeenCalled();
    handle.store.dispose();
  });

  it('旧 REST 失败在 SSE 数据帧之后到达：同样丢弃错误，不污染 error', async () => {
    const loads = deferredLoader();
    const streams = fakeStreams();
    const handle = createStore({ loader: loads.loader, streamFactory: streams.factory });
    streams.subs[0].handlers.onData([p('live')]);
    loads.reject(0, new Error('boom'));
    await flush();
    expect(handle.getSnapshot().error).toBe('');
    expect(ids(handle.getSnapshot().projects)).toEqual(['live']);
    handle.store.dispose();
  });

  it('接受 REST 前先退役旧流并在发布时已无存活订阅，发布后仅建立唯一新订阅', async () => {
    const loads = deferredLoader();
    const streams = fakeStreams();
    const handle = createStore({ loader: loads.loader, streamFactory: streams.factory });
    loads.resolve(0, [p('r0')]);
    await flush();
    expect(streams.subs).toHaveLength(2);
    expect(streams.live()).toBe(1);

    const atPublish: Array<{ ids: string[]; live: number; subs: number }> = [];
    handle.store.subscribe(() => {
      atPublish.push({ ids: ids(handle.getSnapshot().projects), live: streams.live(), subs: streams.subs.length });
    });
    void handle.store.pollOnce();
    loads.resolve(1, [p('r2')]);
    await flush();

    // 发布时：旧流已关闭（live=0）、新流尚未创建（subs 仍为 2）
    expect(atPublish).toEqual([{ ids: ['r2'], live: 0, subs: 2 }]);
    expect(streams.subs).toHaveLength(3);
    expect(streams.live()).toBe(1);
    expect(streams.subs[2].close).not.toHaveBeenCalled();
    handle.store.dispose();
    expect(streams.live()).toBe(0);
  });

  it('已退役代际的排队 onData / onError 被忽略，不推进 revision 也不改 projects/error', async () => {
    const loads = deferredLoader();
    const streams = fakeStreams();
    const handle = createStore({ loader: loads.loader, streamFactory: streams.factory });
    loads.resolve(0, [p('r0')]);
    await flush();
    const assembled = streams.subs[1].handlers;
    void handle.store.pollOnce();
    loads.resolve(1, [p('r2')]);
    await flush();

    assembled.onData([p('late')]);
    assembled.onError('迟到的错误');
    expect(ids(handle.getSnapshot().projects)).toEqual(['r2']);
    expect(handle.getSnapshot().error).toBe('');
    handle.store.dispose();
  });

  it('流 error 不推进 revision：启动于错误之前的 REST 仍可被接受并清除 error', async () => {
    const loads = deferredLoader();
    const streams = fakeStreams();
    const handle = createStore({ loader: loads.loader, streamFactory: streams.factory });
    streams.subs[0].handlers.onError('项目连接中断');
    expect(handle.getSnapshot().error).toBe('项目连接中断');
    loads.resolve(0, [p('a')]);
    await flush();
    expect(handle.getSnapshot().error).toBe('');
    expect(ids(handle.getSnapshot().projects)).toEqual(['a']);
    expect(streams.live()).toBe(1);
    handle.store.dispose();
  });

  it('流 error 之后的新 REST 可作为回退提交（保留健康订阅直到 REST 被接受）', async () => {
    const loads = deferredLoader();
    const streams = fakeStreams();
    const handle = createStore({ loader: loads.loader, streamFactory: streams.factory });
    loads.resolve(0, [p('a')]);
    await flush();
    streams.subs[1].handlers.onError('连接中断');
    void handle.store.pollOnce();
    loads.resolve(1, [p('b')]);
    await flush();
    expect(handle.getSnapshot().error).toBe('');
    expect(ids(handle.getSnapshot().projects)).toEqual(['b']);
    expect(streams.live()).toBe(1);
    handle.store.dispose();
  });

  it('REST 失败不退役健康流', async () => {
    const loads = deferredLoader();
    const streams = fakeStreams();
    const handle = createStore({ loader: loads.loader, streamFactory: streams.factory });
    loads.resolve(0, [p('a')]);
    await flush();
    void handle.store.pollOnce();
    loads.reject(1, new Error('boom'));
    await flush();
    expect(handle.getSnapshot().error).toBe('boom');
    expect(ids(handle.getSnapshot().projects)).toEqual(['a']);
    expect(streams.subs).toHaveLength(2);
    expect(streams.live()).toBe(1);
    handle.store.dispose();
  });
});

describe('projects store single-flight / trailing / 轮询（语义保留）', () => {
  it('在途时 trailing refresh 在数据帧使旧 REST 失效后仍补发，并以补发结果 settle', async () => {
    const loads = deferredLoader();
    const streams = fakeStreams();
    const handle = createStore({ loader: loads.loader, streamFactory: streams.factory });
    let settled = false;
    const refreshP = handle.store.refresh().then(() => {
      settled = true;
    });
    streams.subs[0].handlers.onData([p('live')]);
    loads.resolve(0, [p('stale')]);
    await flush();
    expect(loads.loader).toHaveBeenCalledTimes(2); // trailing 补发
    expect(settled).toBe(false);
    loads.resolve(1, [p('fresh')]);
    await refreshP;
    expect(ids(handle.getSnapshot().projects)).toEqual(['fresh']);
    expect(streams.live()).toBe(1);
    handle.store.dispose();
  });

  it('在途期间兜底 tick 不并发新 loader（single-flight），接受后 tick 仍走 REST', async () => {
    const loads = deferredLoader();
    const streams = fakeStreams();
    let fire!: () => void;
    const handle = createStore({
      loader: loads.loader,
      streamFactory: streams.factory,
      startTimer: (f) => {
        fire = f;
        return () => {};
      },
    });
    fire();
    expect(loads.loader).toHaveBeenCalledTimes(1);
    loads.resolve(0, [p('a')]);
    await flush();
    fire();
    expect(loads.loader).toHaveBeenCalledTimes(2);
    loads.resolve(1, [p('b')]);
    await flush();
    expect(ids(handle.getSnapshot().projects)).toEqual(['b']);
    expect(streams.live()).toBe(1);
    handle.store.dispose();
  });

  it('多次接受 REST 后任意时刻至多一个存活订阅', async () => {
    const loads = deferredLoader();
    const streams = fakeStreams();
    const handle = createStore({ loader: loads.loader, streamFactory: streams.factory });
    for (let i = 0; i < 4; i++) {
      expect(streams.live()).toBeLessThanOrEqual(1);
      loads.resolve(i, [p(`r${i}`)]);
      await flush();
      void handle.store.pollOnce();
    }
    expect(streams.live()).toBeLessThanOrEqual(1);
    handle.store.dispose();
  });
});

describe('projects store dispose（401 / 释放语义）', () => {
  it('dispose 关闭当前订阅；在途 REST 之后成功也不得重建订阅或写入快照', async () => {
    const loads = deferredLoader();
    const streams = fakeStreams();
    const handle = createStore({ loader: loads.loader, streamFactory: streams.factory });
    handle.store.dispose();
    expect(streams.live()).toBe(0);
    loads.resolve(0, [p('a')]);
    await flush();
    expect(streams.factory).toHaveBeenCalledTimes(1);
    expect(streams.live()).toBe(0);
    expect(handle.getSnapshot().initialized).toBe(false);
  });

  it('dispose 后旧订阅的排队回调被忽略', () => {
    const loads = deferredLoader();
    const streams = fakeStreams();
    const deps: StoreDeps = { loader: loads.loader, streamFactory: streams.factory };
    const handle = createStore(deps);
    const held = streams.subs[0].handlers;
    handle.store.dispose();
    held.onData([p('late')]);
    held.onError('late');
    expect(handle.getSnapshot().projects).toEqual([]);
    expect(handle.getSnapshot().error).toBe('');
  });
});
