import type { ReactNode } from 'react';

/**
 * Review 文件树图标：统一的文档轮廓与单色符号，按 16px 渲染尺寸设计。
 * 配色由 design-system.css 的明暗主题 token 提供；几何图形不随主题分叉。
 * 1.5 单位的主轮廓在实际显示时为 1px；文件名仍由调用方提供。
 */
export type FileIconKind =
  | 'go'
  | 'go-test'
  | 'go-mod'
  | 'go-sum'
  | 'markdown'
  | 'json'
  | 'yaml'
  | 'sql'
  | 'typescript'
  | 'css'
  | 'html'
  | 'toml'
  | 'file';

/** 纯路径映射；特殊文件名与 Go 测试后缀优先于扩展名。 */
export function fileIconKind(path: string): FileIconKind {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  if (name === 'go.mod') return 'go-mod';
  if (name === 'go.sum') return 'go-sum';
  if (name.endsWith('_test.go')) return 'go-test';
  if (name.endsWith('.go')) return 'go';
  if (name.endsWith('.md')) return 'markdown';
  if (name.endsWith('.json')) return 'json';
  if (name.endsWith('.yaml') || name.endsWith('.yml')) return 'yaml';
  if (name.endsWith('.sql')) return 'sql';
  if (name.endsWith('.ts') || name.endsWith('.tsx')) return 'typescript';
  if (name.endsWith('.css')) return 'css';
  if (name.endsWith('.html')) return 'html';
  if (name.endsWith('.toml')) return 'toml';
  return 'file';
}

interface FileSvgProps {
  kind: FileIconKind | 'folder';
  className?: string;
  children: ReactNode;
}

function FileSvg({ kind, className = '', children }: FileSvgProps) {
  return (
    <svg
      className={`file-icon file-icon-${kind}${className ? ` ${className}` : ''}`}
      data-file-icon={kind}
      viewBox="0 0 24 24"
      width="1em"
      height="1em"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

const COLORS = {
  go: 'var(--file-icon-go)',
  markdown: 'var(--file-icon-markdown)',
  json: 'var(--file-icon-json)',
  yaml: 'var(--file-icon-yaml)',
  sql: 'var(--file-icon-sql)',
  typescript: 'var(--file-icon-typescript)',
  css: 'var(--file-icon-css)',
  html: 'var(--file-icon-html)',
  toml: 'var(--file-icon-toml)',
  file: 'var(--file-icon-file)',
  folder: 'var(--file-icon-folder)',
} as const;

/** 所有文件共用同一剪影、折角和底色，避免不同类型切换视觉语言。 */
function Document({ children, color = COLORS.file }: { children?: ReactNode; color?: string }) {
  return (
    <>
      <path
        fill="var(--file-icon-document-fill)"
        stroke={color}
        strokeWidth="1.5"
        strokeLinejoin="round"
        d="M4.5 2.5h9.5l5.5 5.5v13.5h-15z"
      />
      <path
        stroke={color}
        strokeOpacity=".55"
        strokeWidth="1.5"
        strokeLinejoin="round"
        d="M14 2.5V8h5.5"
      />
      {children}
    </>
  );
}

/* Menlo Bold 的真实字形轮廓：小尺寸下不依赖字体加载，也不会向文件行注入文本。 */
const GO_GLYPH =
  'M10.5 15.08V13.9H9.66V12.87H11.57V15.71Q11.22 16.01 10.79 16.16Q10.37 16.32 9.88 16.32Q8.68 16.32 8.02 15.48Q7.37 14.65 7.37 13.11Q7.37 11.54 8.03 10.71Q8.69 9.89 9.94 9.89Q10.31 9.89 10.68 9.99Q11.04 10.1 11.35 10.3V11.66Q11.09 11.32 10.76 11.16Q10.43 10.99 10.03 10.99Q9.33 10.99 8.99 11.51Q8.64 12.04 8.64 13.11Q8.64 14.14 8.97 14.68Q9.3 15.22 9.94 15.22Q10.13 15.22 10.27 15.18Q10.41 15.15 10.5 15.08ZM14.56 10.99Q14.09 10.99 13.87 11.49Q13.66 11.99 13.66 13.11Q13.66 14.22 13.87 14.72Q14.09 15.22 14.56 15.22Q15.03 15.22 15.25 14.72Q15.46 14.22 15.46 13.11Q15.46 11.99 15.25 11.49Q15.03 10.99 14.56 10.99ZM12.38 13.11Q12.38 11.52 12.93 10.7Q13.48 9.89 14.56 9.89Q15.64 9.89 16.19 10.7Q16.74 11.52 16.74 13.11Q16.74 14.69 16.19 15.51Q15.64 16.32 14.56 16.32Q13.48 16.32 12.93 15.51Q12.38 14.69 12.38 13.11Z';
const M_GLYPH =
  'M9.34 9.7H11.1L12 12.99L12.89 9.7H14.66V17.2H13.39V11.19L12.6 14.47H11.41L10.61 11.19V17.2H9.34Z';
const TS_GLYPH =
  'M10.05 16.5H8.83V11.37H7.25V10.3H11.63V11.37H10.05ZM14.12 13.78Q13.19 13.43 12.86 13.04Q12.54 12.65 12.54 11.99Q12.54 11.15 13.08 10.67Q13.62 10.19 14.56 10.19Q14.99 10.19 15.41 10.29Q15.84 10.38 16.26 10.57V11.77Q15.87 11.49 15.46 11.35Q15.05 11.2 14.65 11.2Q14.21 11.2 13.97 11.38Q13.74 11.56 13.74 11.89Q13.74 12.15 13.91 12.32Q14.08 12.48 14.63 12.69L15.16 12.89Q15.9 13.16 16.26 13.61Q16.61 14.07 16.61 14.76Q16.61 15.69 16.06 16.16Q15.5 16.62 14.38 16.62Q13.92 16.62 13.46 16.51Q12.99 16.4 12.56 16.18V14.92Q13.05 15.27 13.51 15.44Q13.97 15.61 14.42 15.61Q14.87 15.61 15.12 15.4Q15.37 15.2 15.37 14.83Q15.37 14.55 15.2 14.34Q15.04 14.13 14.72 14.01Z';
const TOML_GLYPH =
  'M10.05 16.5H8.83V11.37H7.25V10.3H11.63V11.37H10.05ZM12.37 14.29H16.75V15.27H12.37ZM12.37 12.4H16.75V13.38H12.37Z';

function HashMark({ color }: { color: string }) {
  return (
    <path
      stroke={color}
      strokeWidth="1.7"
      strokeLinecap="round"
      d="m10 10-.8 8m5.3-8-.8 8M7.5 12.2h9M7.2 15.8h9"
    />
  );
}

function GoIcon({ kind, className }: { kind: 'go' | 'go-test'; className?: string }) {
  return (
    <FileSvg kind={kind} className={className}>
      <Document color={COLORS.go}>
        <path
          fill={COLORS.go}
          d={GO_GLYPH}
          transform={kind === 'go-test' ? 'translate(-1 0)' : undefined}
        />
      </Document>
      {kind === 'go-test' && (
        <>
          <circle
            cx="18"
            cy="18"
            r="3.8"
            fill="var(--file-icon-test, #E5534B)"
            stroke="var(--file-icon-test-edge, #0D1117)"
            strokeWidth="1"
          />
          <path
            d="m16.2 18 1.2 1.2 2.3-2.5"
            stroke="var(--file-icon-test-mark, #0D1117)"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
    </FileSvg>
  );
}

function GoModIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="go-mod" className={className}>
      <Document color={COLORS.go}>
        <path fill={COLORS.go} d={M_GLYPH} />
      </Document>
    </FileSvg>
  );
}

function GoSumIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="go-sum" className={className}>
      <Document color={COLORS.go}>
        <HashMark color={COLORS.go} />
      </Document>
    </FileSvg>
  );
}

function MarkdownIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="markdown" className={className}>
      <Document color={COLORS.markdown}>
        <path fill={COLORS.markdown} d={M_GLYPH} transform="translate(-2.7 0)" />
        <path
          stroke={COLORS.markdown}
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M15.4 10.3v5.8m-2.2-1.8 2.2 2.2 2.2-2.2"
        />
      </Document>
    </FileSvg>
  );
}

function JsonIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="json" className={className}>
      <Document color={COLORS.json}>
        <path
          stroke={COLORS.json}
          strokeWidth="1.7"
          strokeLinecap="round"
          d="M9.2 9.8h-.4c-1 0-1.5.7-1.5 1.7v.8c0 .9-.5 1.4-1.4 1.6.9.2 1.4.7 1.4 1.6v.8c0 1 .5 1.7 1.5 1.7h.4m5.6-8.2h.4c1 0 1.5.7 1.5 1.7v.8c0 .9.5 1.4 1.4 1.6-.9.2-1.4.7-1.4 1.6v.8c0 1-.5 1.7-1.5 1.7h-.4"
        />
      </Document>
    </FileSvg>
  );
}

function YamlIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="yaml" className={className}>
      <Document color={COLORS.yaml}>
        <g fill={COLORS.yaml}>
          <circle cx="7.2" cy="10.3" r=".9" />
          <circle cx="7.2" cy="14" r=".9" />
          <circle cx="7.2" cy="17.7" r=".9" />
        </g>
        <path
          stroke={COLORS.yaml}
          strokeWidth="1.5"
          strokeLinecap="round"
          d="M10 10.3h6.5M10 14h5M10 17.7h6.5"
        />
      </Document>
    </FileSvg>
  );
}

function SqlIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="sql" className={className}>
      <Document color={COLORS.sql}>
        <path
          stroke={COLORS.sql}
          strokeWidth="1.4"
          strokeLinejoin="round"
          d="M7 10.3v6.4c0 1 2.2 1.8 5 1.8s5-.8 5-1.8v-6.4c0-1-2.2-1.8-5-1.8s-5 .8-5 1.8Z"
        />
        <path
          stroke={COLORS.sql}
          strokeWidth="1.4"
          d="M7 10.3c0 1 2.2 1.8 5 1.8s5-.8 5-1.8M7 13.5c0 1 2.2 1.8 5 1.8s5-.8 5-1.8"
        />
      </Document>
    </FileSvg>
  );
}

function TypeScriptIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="typescript" className={className}>
      <Document color={COLORS.typescript}>
        <path fill={COLORS.typescript} d={TS_GLYPH} />
      </Document>
    </FileSvg>
  );
}

function CssIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="css" className={className}>
      <Document color={COLORS.css}>
        <HashMark color={COLORS.css} />
      </Document>
    </FileSvg>
  );
}

function HtmlIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="html" className={className}>
      <Document color={COLORS.html}>
        <path
          stroke={COLORS.html}
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          d="m9.8 10-3.2 3.5 3.2 3.5m4.4-7 3.2 3.5-3.2 3.5"
        />
      </Document>
    </FileSvg>
  );
}

function TomlIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="toml" className={className}>
      <Document color={COLORS.toml}>
        <path fill={COLORS.toml} d={TOML_GLYPH} />
      </Document>
    </FileSvg>
  );
}

function GenericFileIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="file" className={className}>
      <Document>
        <path
          stroke={COLORS.file}
          strokeWidth="1.5"
          strokeLinecap="round"
          d="M7.5 10.5h9m-9 3.5h9m-9 3.5h6"
        />
      </Document>
    </FileSvg>
  );
}

const FILE_ICON_COMPONENTS: Record<FileIconKind, (props: { className?: string }) => ReactNode> = {
  go: (props) => <GoIcon kind="go" {...props} />,
  'go-test': (props) => <GoIcon kind="go-test" {...props} />,
  'go-mod': GoModIcon,
  'go-sum': GoSumIcon,
  markdown: MarkdownIcon,
  json: JsonIcon,
  yaml: YamlIcon,
  sql: SqlIcon,
  typescript: TypeScriptIcon,
  css: CssIcon,
  html: HtmlIcon,
  toml: TomlIcon,
  file: GenericFileIcon,
};

/** 同一文件类型始终解析到同一组件，调用方无需添加按行生成的 key。 */
export function FileTypeIcon({ path, className }: { path: string; className?: string }) {
  const Icon = FILE_ICON_COMPONENTS[fileIconKind(path)];
  return <Icon className={className} />;
}

export function FolderTreeIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="folder" className={className}>
      <path
        fill="var(--file-icon-folder-fill)"
        stroke={COLORS.folder}
        strokeWidth="1.5"
        strokeLinejoin="round"
        d="M2.5 7V6a1.5 1.5 0 0 1 1.5-1.5h5l2 2h9A1.5 1.5 0 0 1 21.5 8v10a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 18Z"
      />
      <path stroke={COLORS.folder} strokeOpacity=".45" strokeWidth="1.5" d="M2.5 9.5h19" />
    </FileSvg>
  );
}
