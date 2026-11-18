import { ApiError } from '../api';
import type { TerminalInfo } from '../types';
import { terminalKey, type TerminalSelection } from './model';

/* 每栏 Shell 请求仲裁（design D5）：runtimeEpoch + listGeneration + mutation 票据 + selectionVersion。
 * 纯 TS、与 React 解耦；挂载身份由 attach/detach 表达，detach 即令在途回包全部过期。 */

/** 写操作结果未知时的唯一提示；随后仅做一次列表对账，不自动重试 POST/DELETE。 */
export const SHELL_RESULT_UNKNOWN_MESSAGE = '操作结果未知，已重新读取 Shell 列表';

export interface ShellApi {
  listTerminals: (taskID: string) => Promise<TerminalInfo[]>;
  createTerminal: (taskID: string) => Promise<TerminalInfo>;
  closeTerminal: (tid: string) => Promise<void>;
}

export interface ShellControllerState {
  /** runtimeEpoch：失效即推进；同时作为 TerminalView connectionEpoch。 */
  epoch: number;
  /** 最新成功列表；null 表示尚无成功结果（不连接 Shell、不判定缺失）。 */
  shells: string[] | null;
  listStatus: 'idle' | 'loading' | 'ready' | 'error';
  listError: string;
  /** 单一 create/close busy 槽；有值即有在途 REST。 */
  busy: 'create' | 'close' | null;
  opError: string;
  /** 最新成功列表确认缺失的保存 Shell；用户关闭前持续显示。 */
  missingShellID: string | null;
}

export interface ShellControllerDeps {
  taskID: string;
  api: ShellApi;
  /** 父层持久化选择；读取须返回最新值（commit 时判定用）。 */
  getSelection: () => TerminalSelection;
  /** 父层唯一选择写入口。 */
  selectTerminal: (selection: TerminalSelection) => void;
}

export interface ShellController {
  getState: () => ShellControllerState;
  subscribe: (listener: () => void) => () => void;
  /** 挂载身份开始；detach 后所有在途回包均过期。 */
  attach: () => void;
  detach: () => void;
  /**
   * 运行实例可用（active 且 ID 非空）时为 true。false 时立即作废在途 GET/mutation 并清本地请求态，
   * 不推进 epoch、不发补偿请求；再次 true 时按普通方式重新加载列表。
   */
  setReady: (ready: boolean) => void;
  /** runtimeEpoch 推进：清列表、清 busy，使在途请求全部过期。 */
  invalidate: () => void;
  /** 仅记录选择版本（父层 prop 变化时调用）。 */
  noteSelection: (selection: TerminalSelection) => void;
  /** 记录版本并经父层写入选择（用户标签切换、归一）。 */
  select: (selection: TerminalSelection) => void;
  reload: () => void;
  createShell: () => void;
  closeShell: (shellID: string) => void;
  dismissMissing: () => void;
}

interface MutationTicket {
  id: number;
  selectionVersion: number;
}

function isUnauthorized(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof ApiError ? `[${err.code}] ${err.message}` : fallback;
}

export function createShellController(deps: ShellControllerDeps): ShellController {
  const { taskID, api } = deps;
  let state: ShellControllerState = {
    epoch: 0,
    shells: null,
    listStatus: 'idle',
    listError: '',
    busy: null,
    opError: '',
    missingShellID: null,
  };
  const listeners = new Set<() => void>();
  let mounted = false;
  let ready = false;
  // listGeneration：列表发起、mutation 开始与失效都会推进，旧 GET 回包据此整体丢弃。
  let listGen = 0;
  let mutationSeq = 0;
  let mutation: (MutationTicket & { kind: 'create' | 'close' }) | null = null;
  let selectionVersion = 0;
  let noted: string | undefined;

  function set(patch: Partial<ShellControllerState>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }

  function noteSelection(selection: TerminalSelection) {
    const key = terminalKey(selection);
    if (key === noted) return;
    noted = key;
    selectionVersion++;
  }

  function select(selection: TerminalSelection) {
    noteSelection(selection);
    deps.selectTerminal(selection);
  }

  function startList() {
    if (!mounted) return;
    const gen = ++listGen;
    set({ listStatus: 'loading', listError: '' });
    api.listTerminals(taskID).then(
      (terminals) => {
        if (gen !== listGen) return;
        const shells = terminals.map((t) => t.terminal_id);
        set({ shells, listStatus: 'ready', listError: '' });
        // 仅最新成功列表明确缺失才提示并回退 AI；不创建 Shell。
        const selection = deps.getSelection();
        if (selection.kind === 'shell' && !shells.includes(selection.shellID)) {
          set({ missingShellID: selection.shellID });
          select({ kind: 'ai' });
        }
      },
      (err: unknown) => {
        if (gen !== listGen) return;
        if (isUnauthorized(err)) {
          set({ listStatus: 'idle' });
          return;
        }
        set({ listStatus: 'error', listError: errorText(err, '获取终端列表失败') });
      },
    );
  }

  function canMutate(): boolean {
    return mounted && ready && state.busy === null;
  }

  function beginMutation(kind: 'create' | 'close'): MutationTicket & { kind: 'create' | 'close' } {
    const ticket = { id: ++mutationSeq, selectionVersion, kind };
    mutation = ticket;
    listGen++;
    set({
      busy: kind,
      opError: '',
      listStatus: state.listStatus === 'loading' ? 'idle' : state.listStatus,
    });
    return ticket;
  }

  /** 仅当前票据可清 busy 并进入提交；过期票据返回 false，调用方不得产生任何副作用。 */
  function settle(ticket: MutationTicket): boolean {
    if (mutation !== ticket) return false;
    mutation = null;
    set({ busy: null });
    return true;
  }

  function failMutation(ticket: MutationTicket, err: unknown) {
    if (!settle(ticket)) return;
    if (isUnauthorized(err)) return; // 401 交由全局认证失效流程，本栏不做局部提示。
    set({ opError: SHELL_RESULT_UNKNOWN_MESSAGE });
    startList();
  }

  function createShell() {
    if (!canMutate()) return;
    const ticket = beginMutation('create');
    api.createTerminal(taskID).then(
      (created) => {
        if (!settle(ticket)) return;
        startList();
        if (ticket.selectionVersion === selectionVersion) {
          select({ kind: 'shell', shellID: created.terminal_id });
        }
      },
      (err: unknown) => failMutation(ticket, err),
    );
  }

  function closeShell(shellID: string) {
    if (!canMutate() || !state.shells?.includes(shellID)) return;
    const ticket = beginMutation('close');
    api.closeTerminal(shellID).then(
      () => {
        if (!settle(ticket)) return;
        // 回退判定使用提交时的当前选择，而非发起时捕获的选择。
        const selection = deps.getSelection();
        if (selection.kind === 'shell' && selection.shellID === shellID) select({ kind: 'ai' });
        startList();
      },
      (err: unknown) => failMutation(ticket, err),
    );
  }

  /** 作废在途 GET 与 mutation 票据，并清空本地请求态；不触碰 epoch。 */
  function dropRequests(patch: Partial<ShellControllerState> = {}) {
    listGen++;
    mutation = null;
    set({
      shells: null,
      listStatus: 'idle',
      listError: '',
      busy: null,
      opError: '',
      missingShellID: null,
      ...patch,
    });
  }

  function invalidate() {
    dropRequests({ epoch: state.epoch + 1 });
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    attach() {
      mounted = true;
    },
    detach() {
      mounted = false;
      listGen++;
      mutation = null;
    },
    setReady(next) {
      if (!next) {
        // 在途请求只可能在 ready 期间发起；失去 ready 即整体作废，晚到回包不再产生任何本地效果。
        if (ready) dropRequests();
        ready = false;
        return;
      }
      ready = true;
      if (state.shells === null && state.listStatus !== 'loading') startList();
    },
    invalidate,
    noteSelection,
    select,
    reload() {
      if (mounted && ready) startList();
    },
    createShell,
    closeShell,
    dismissMissing() {
      set({ missingShellID: null });
    },
  };
}
