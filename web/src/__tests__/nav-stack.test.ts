import { describe, expect, it } from 'vitest';
import {
  NAV_STACK_LIMIT,
  originFrame,
  popNavFrame,
  pushNavFrame,
  type NavFrame,
} from '../components/nav/nav-stack';

/* 符号导航栈（纯函数）：入栈/出栈顺序、30 层上限丢弃最早、空栈出栈、来源帧形态。 */

const f = (n: number): NavFrame => ({ mode: 'browse', path: `f${n}.ts`, line: n, character: 0 });

describe('nav-stack', () => {
  it('入栈不修改入参，出栈取栈顶并返回剩余', () => {
    const base: NavFrame[] = [f(1)];
    const pushed = pushNavFrame(base, f(2));
    expect(base).toEqual([f(1)]);
    expect(pushed).toEqual([f(1), f(2)]);

    const { frame, rest } = popNavFrame(pushed);
    expect(frame).toEqual(f(2));
    expect(rest).toEqual([f(1)]);
  });

  it('空栈出栈返回 null', () => {
    expect(popNavFrame([])).toEqual({ frame: null, rest: [] });
  });

  it(`超过 ${NAV_STACK_LIMIT} 层丢弃最早一层`, () => {
    let stack: NavFrame[] = [];
    for (let i = 0; i < NAV_STACK_LIMIT + 5; i++) stack = pushNavFrame(stack, f(i));
    expect(stack).toHaveLength(NAV_STACK_LIMIT);
    expect(stack[0]).toEqual(f(5));
    expect(stack[stack.length - 1]).toEqual(f(NAV_STACK_LIMIT + 4));
  });

  it('变更来源帧只记路径；浏览来源帧记点击符号落点', () => {
    expect(originFrame('changes', 'a.ts', { line: 3, character: 2 })).toEqual({ mode: 'changes', path: 'a.ts' });
    expect(originFrame('browse', 'b.ts', { line: 3, character: 2 })).toEqual({
      mode: 'browse',
      path: 'b.ts',
      line: 3,
      character: 2,
    });
  });
});
