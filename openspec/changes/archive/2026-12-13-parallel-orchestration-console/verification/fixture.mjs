// 性能预算输出 fixture：确定性生成器（design.md §性能预算 测量协议）。
// 每行：6 位序号 + 空格 + 8 组 SGR 色彩段（每段 12 个 ASCII 可见字符 + 2 个 CJK 字符）+ 重置 + 换行。
// 即每行 96 个 ASCII 可见字符、16 个 CJK 字符、8 组 SGR 切换。
// 用法：node fixture.mjs [行数]；缺省无限输出，固定 100 行/s。
// 调度按绝对时间点计算（无累计漂移），不做忙等待。

const LINES_PER_SECOND = 100;
const PERIOD_MS = 1000 / LINES_PER_SECOND;
const SGR_GROUPS = 8;
const ASCII_PER_GROUP = 12;
const CJK_PER_GROUP = 2;
const PRINTABLE_FIRST = 0x21; // '!'
const PRINTABLE_COUNT = 94; // 0x21..0x7e
const CJK_FIRST = 0x4e00;
const CJK_COUNT = 20902; // U+4E00..U+9FA5

function renderLine(seq) {
  let line = `${String(seq % 1000000).padStart(6, "0")} `;
  for (let g = 0; g < SGR_GROUPS; g++) {
    line += `\x1b[${31 + (g % 6)}m`;
    for (let i = 0; i < ASCII_PER_GROUP; i++) {
      const k = g * ASCII_PER_GROUP + i;
      line += String.fromCharCode(PRINTABLE_FIRST + ((seq + k) % PRINTABLE_COUNT));
    }
    for (let i = 0; i < CJK_PER_GROUP; i++) {
      const k = g * CJK_PER_GROUP + i;
      line += String.fromCharCode(CJK_FIRST + ((seq * 7 + k * 13) % CJK_COUNT));
    }
  }
  return `${line}\x1b[0m\n`;
}

const arg = process.argv[2];
const limit = arg === undefined ? Infinity : Number.parseInt(arg, 10);
if (!(limit >= 1)) {
  console.error("usage: node fixture.mjs [lines]");
  process.exit(2);
}

const start = performance.now();
let seq = 1;

function emit() {
  process.stdout.write(renderLine(seq));
  if (seq === limit) return;
  seq += 1;
  setTimeout(emit, Math.max(0, start + (seq - 1) * PERIOD_MS - performance.now()));
}

emit();
