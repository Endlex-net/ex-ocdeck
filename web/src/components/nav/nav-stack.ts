import type { SymbolPosition } from '../editor/symbol-nav';

/** 符号导航栈上限：超限丢弃最早一层（内存态，切任务清空）。 */
export const NAV_STACK_LIMIT = 30;

/** 可返回的来源位置：变更模式记路径（DiffViewer 隐藏挂载，滚动/编辑现场原样保留）；
 *  浏览模式记点击符号的落点，返回时定位回去。 */
export type NavFrame =
  | { mode: 'changes'; path: string }
  | { mode: 'browse'; path: string; line: number; character: number };

/** 跳转前的来源帧。 */
export function originFrame(mode: 'changes' | 'browse', path: string, at: SymbolPosition): NavFrame {
  return mode === 'changes' ? { mode, path } : { mode, path, line: at.line, character: at.character };
}

/** 入栈：返回新数组，超限丢弃最早一层。 */
export function pushNavFrame(stack: readonly NavFrame[], frame: NavFrame): NavFrame[] {
  return [...stack, frame].slice(-NAV_STACK_LIMIT);
}

/** 出栈：空栈返回 frame=null。 */
export function popNavFrame(stack: readonly NavFrame[]): { frame: NavFrame | null; rest: NavFrame[] } {
  if (stack.length === 0) return { frame: null, rest: [] };
  return { frame: stack[stack.length - 1], rest: stack.slice(0, -1) };
}
