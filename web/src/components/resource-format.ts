const number1 = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** RSS 全局面板统一使用二进制单位：达到 1 GiB 后显示 GB，其余显示 MB。 */
export function formatRSS(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const gib = 1024 * 1024 * 1024;
  if (bytes >= gib) return `${number1.format(bytes / gib)} GB`;
  return `${number1.format(bytes / (1024 * 1024))} MB`;
}

export function formatCPU(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—';
  return `${value.toFixed(1)}%`;
}
