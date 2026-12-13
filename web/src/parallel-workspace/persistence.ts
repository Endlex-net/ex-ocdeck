import {
  PARALLEL_MAX_COLUMNS,
  createParallelWorkspace,
  normalizeColumnWidth,
  pickCurrentTaskID,
  type ParallelColumnConfig,
  type ParallelWorkspaceConfigV1,
  type TerminalSelection,
} from './model';

/** 本机单一布局快照 key（design D6）；不跨设备、不跨标签页实时同步。 */
export const PARALLEL_WORKSPACE_STORAGE_KEY = 'ocdeck:parallel-workspace';

/**
 * 恢复提示：
 * - unrecovered：根结构损坏 / 版本不支持 / 读取失败，已回到空配置，原值未被覆盖；
 * - sanitized：部分条目被清理（无效或重复 ID、超额、非法 terminal 回退 AI）。
 */
export type ParallelWorkspaceWarning = 'unrecovered' | 'sanitized';

export interface ParallelWorkspaceLoadResult {
  config: ParallelWorkspaceConfigV1;
  warning?: ParallelWorkspaceWarning;
}

/** 最小 Storage 接口，便于注入假实现。 */
export interface ParallelWorkspaceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ParallelWorkspaceStore {
  /** 读取并解码；读取抛错或内容不可用时返回空配置，且不写回存储。 */
  load(): ParallelWorkspaceLoadResult;
  /** 仅由调用方在已提交的配置变更后显式调用；失败时返回 error，调用方须保留内存配置并提示。 */
  save(config: ParallelWorkspaceConfigV1): { ok: true } | { ok: false; error: unknown };
}

const unrecovered = (): ParallelWorkspaceLoadResult => ({
  config: createParallelWorkspace(),
  warning: 'unrecovered',
});

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function decodeTerminal(raw: unknown): TerminalSelection | null {
  if (!isRecord(raw)) return null;
  if (raw.kind === 'ai') return { kind: 'ai' };
  if (raw.kind === 'shell' && typeof raw.shellID === 'string' && raw.shellID !== '') {
    return { kind: 'shell', shellID: raw.shellID };
  }
  return null;
}

/** 纯解码：raw 为 null 表示键不存在（空配置、无提示）。 */
export function decodeParallelWorkspace(raw: string | null): ParallelWorkspaceLoadResult {
  if (raw === null) return { config: createParallelWorkspace() };

  let root: unknown;
  try {
    root = JSON.parse(raw);
  } catch {
    return unrecovered();
  }
  if (!isRecord(root) || root.version !== 1 || !Array.isArray(root.columns)) return unrecovered();

  let sanitized = false;
  const columns: ParallelColumnConfig[] = [];
  for (const entry of root.columns) {
    if (columns.length >= PARALLEL_MAX_COLUMNS) {
      sanitized = true;
      break;
    }
    if (
      !isRecord(entry) ||
      typeof entry.taskID !== 'string' ||
      entry.taskID === '' ||
      columns.some((c) => c.taskID === entry.taskID)
    ) {
      sanitized = true;
      continue;
    }
    const terminal = decodeTerminal(entry.terminal);
    if (terminal === null) sanitized = true;
    const column: ParallelColumnConfig = { taskID: entry.taskID, terminal: terminal ?? { kind: 'ai' } };
    if (typeof entry.width === 'number' && Number.isFinite(entry.width)) {
      column.width = normalizeColumnWidth(entry.width);
    }
    columns.push(column);
  }

  const currentTaskID = pickCurrentTaskID(
    columns,
    typeof root.currentTaskID === 'string' ? root.currentTaskID : undefined,
  );
  return {
    config: { version: 1, columns, currentTaskID },
    ...(sanitized ? { warning: 'sanitized' as const } : {}),
  };
}

/** 序列化只包含 version / columns / currentTaskID；undefined 字段由 JSON 省略。 */
export function encodeParallelWorkspace(config: ParallelWorkspaceConfigV1): string {
  return JSON.stringify({ version: 1, columns: config.columns, currentTaskID: config.currentTaskID });
}

/**
 * localStorage 适配：getStorage 惰性获取以便把「访问 localStorage 即抛错」统一归入读写失败。
 * 生产用 `createParallelWorkspaceStore(() => localStorage)`。
 */
export function createParallelWorkspaceStore(getStorage: () => ParallelWorkspaceStorage): ParallelWorkspaceStore {
  return {
    load() {
      let raw: string | null;
      try {
        raw = getStorage().getItem(PARALLEL_WORKSPACE_STORAGE_KEY);
      } catch {
        return unrecovered();
      }
      return decodeParallelWorkspace(raw);
    },
    save(config) {
      try {
        getStorage().setItem(PARALLEL_WORKSPACE_STORAGE_KEY, encodeParallelWorkspace(config));
        return { ok: true };
      } catch (error) {
        return { ok: false, error };
      }
    },
  };
}
