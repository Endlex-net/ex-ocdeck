import { ApiError } from './api';

// 任务锁冲突是毫秒级瞬时状态（后端 tryLockTask → 409 conflict），只读请求可有限退避重试。
const BUSY_RETRY_DELAYS_MS = [250, 600];

/** 后端 `conflict`（HTTP 409，ApiError.code 为后端 error.code）；仅此判定为任务忙。 */
export function isTaskBusy(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.code === 'conflict';
}

/** 任务忙时退避重试（250ms、600ms，共 3 次尝试）。全部失败、非任务忙、或 stillWanted 为假时原样抛出。 */
export async function retryTaskBusy<T>(run: () => Promise<T>, stillWanted: () => boolean): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      const delay = BUSY_RETRY_DELAYS_MS[attempt];
      if (!isTaskBusy(err) || delay === undefined) throw err;
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (!stillWanted()) throw err;
    }
  }
}
