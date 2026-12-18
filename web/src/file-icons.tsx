import type { ReactNode } from 'react';

/**
 * Review 文件树图标：24x24 内联 SVG，以实色几何形保证 16px 下的辨识度。
 * 文件类型色是装饰信息，不作为状态或无障碍标签；文件名仍由调用方提供。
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

function Document({ children, color = '#91A3B8' }: { children?: ReactNode; color?: string }) {
  return (
    <>
      <path fill={color} d="M4 2.5h10l6 6v13H4z" />
      <path fill="#596B80" d="M14 2.5v6h6z" />
      {children}
    </>
  );
}

function GoMark() {
  return (
    <>
      <ellipse cx="6.1" cy="7" rx="3.2" ry="3.8" fill="#00ADD8" />
      <ellipse cx="17.9" cy="7" rx="3.2" ry="3.8" fill="#00ADD8" />
      <path
        fill="#00ADD8"
        d="M12 3.2c-4.9 0-7.7 3.1-7.7 8.2v3.4c0 4.1 3.1 6.4 7.7 6.4s7.7-2.3 7.7-6.4v-3.4c0-5.1-2.8-8.2-7.7-8.2z"
      />
      <ellipse cx="9.2" cy="9.3" rx="2.1" ry="2.5" fill="#E8F7FA" />
      <ellipse cx="14.8" cy="9.3" rx="2.1" ry="2.5" fill="#E8F7FA" />
      <ellipse cx="9.5" cy="9.6" rx=".8" ry="1.2" fill="#173042" />
      <ellipse cx="14.5" cy="9.6" rx=".8" ry="1.2" fill="#173042" />
      <path fill="#BEE8EF" d="M7.1 13.2c0-1.7 2.2-2.5 4.9-2.5s4.9.8 4.9 2.5-1.8 4.1-4.9 4.1-4.9-2.4-4.9-4.1z" />
      <path fill="#173042" d="M10.2 12.1h3.6v1.3h-3.6z" />
      <path fill="#FFF" d="M10.4 14.6h1.5v2.1h-1.5zm1.7 0h1.5v2.1h-1.5z" />
    </>
  );
}

function GearMark({ color = '#718399' }: { color?: string }) {
  return (
    <>
      <path
        fill={color}
        d="M15.3 10h3.2l.4 2 1.5.9 1.9-.8 1.6 2.7-1.3 1.4v1.8l1.3 1.4-1.6 2.7-1.9-.8-1.5.9-.4 2h-3.2l-.4-2-1.5-.9-1.9.8-1.6-2.7 1.3-1.4v-1.8l-1.3-1.4 1.6-2.7 1.9.8 1.5-.9z"
      />
      <circle cx="16.9" cy="17.1" r="2.1" fill="#AFC1D1" />
    </>
  );
}

function GoIcon({ kind, className }: { kind: 'go' | 'go-test'; className?: string }) {
  return (
    <FileSvg kind={kind} className={className}>
      <GoMark />
      {kind === 'go-test' && (
        <path
          d="m18.1 13.8 4.4 4.4-4.4 4.4-4.4-4.4z"
          fill="#E5534B"
          stroke="#26313D"
          strokeWidth="1.1"
          strokeLinejoin="round"
        />
      )}
    </FileSvg>
  );
}

function GoModIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="go-mod" className={className}>
      <Document color="#AFC1D1" />
      <path fill="#00ADD8" d="M6.5 6h5v1.6h-5zm0 3h4v1.6h-4z" />
      <GearMark />
    </FileSvg>
  );
}

function GoSumIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="go-sum" className={className}>
      <Document color="#AFC1D1" />
      <path fill="#00ADD8" d="M6.5 6h5v1.6h-5zm0 3h4v1.6h-4z" />
      <path
        fill="#6F8194"
        fillRule="evenodd"
        d="M12 14a4 4 0 0 1 8 0v2h2v6H10v-6h2v-2zm2 2h4v-2a2 2 0 0 0-4 0v2z"
      />
      <circle cx="16" cy="19" r="1" fill="#D9E3EB" />
    </FileSvg>
  );
}

function MarkdownIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="markdown" className={className}>
      <rect x="2.5" y="4" width="19" height="16" rx="2" fill="#519ABA" />
      <path fill="#F2F6F8" d="M5 16V8h2.4l2.5 4.2L12.4 8h2.4v8h-2v-4.7l-2.9 4.4L7 11.3V16z" />
      <path fill="#D8EDF3" d="M17.5 8h2v5h1.8l-2.8 3-2.8-3h1.8z" />
    </FileSvg>
  );
}

function JsonIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="json" className={className}>
      <Document color="#718399" />
      <path fill="#F2C14E" d="M9.7 7H8v3.2c0 1-.4 1.5-1.4 1.8v1c1 .3 1.4.8 1.4 1.8V18h1.7v-3c0-.9-.3-1.6-.9-2 .6-.4.9-1.1.9-2zm4.6 0H16v3.2c0 1 .4 1.5 1.4 1.8v1c-1 .3-1.4.8-1.4 1.8V18h-1.7v-3c0-.9.3-1.6.9-2-.6-.4-.9-1.1-.9-2z" />
    </FileSvg>
  );
}

function YamlIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="yaml" className={className}>
      <Document color="#8291A6" />
      <g fill="#D0BFFF">
        <circle cx="8" cy="8" r="1.3" />
        <circle cx="8" cy="12" r="1.3" />
        <circle cx="8" cy="16" r="1.3" />
        <path d="M11 7h6v2h-6zm0 4h5v2h-5zm0 4h6v2h-6z" />
      </g>
    </FileSvg>
  );
}

function SqlIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="sql" className={className}>
      <path fill="#4E9AAF" d="M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3v12c0 1.7-3.6 3-8 3s-8-1.3-8-3z" />
      <ellipse cx="12" cy="6" rx="8" ry="3" fill="#79C6D5" />
      <path fill="none" stroke="#B9E2E9" strokeWidth="1.3" d="M4 11c0 1.7 3.6 3 8 3s8-1.3 8-3M4 16c0 1.7 3.6 3 8 3s8-1.3 8-3" />
    </FileSvg>
  );
}

function TypeScriptIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="typescript" className={className}>
      <rect x="2.5" y="2.5" width="19" height="19" rx="2.2" fill="#3178C6" />
      <path fill="#FFF" d="M4.5 8h8v2.1H9.7V17H7.4v-6.9H4.5zm15.2.2v2.1h-4.3c-.5 0-.7.2-.7.5s.2.4.6.5l2.5.7c1.6.4 2.3 1.2 2.3 2.5 0 1.7-1.2 2.6-3.3 2.6h-4.4v-2.1h4.2c.5 0 .8-.2.8-.5s-.2-.4-.6-.5l-2.5-.7c-1.7-.5-2.4-1.3-2.4-2.6 0-1.6 1.2-2.5 3.2-2.5z" />
    </FileSvg>
  );
}

function CssIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="css" className={className}>
      <path fill="#8164C5" d="M3.5 3h17l-1.6 15L12 21.5 5.1 18z" />
      <path fill="#F1EBFF" d="M7.5 7h9v2.2l-4.7 1.8 4.7 1.8v2.2h-9v-2.1h5.2l-5.2-2 5.2-2H7.5z" />
    </FileSvg>
  );
}

function HtmlIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="html" className={className}>
      <path fill="#E56B45" d="M3.5 3h17l-1.6 15L12 21.5 5.1 18z" />
      <path fill="#FFF1E8" d="m9.3 7.8-4 4.2 4 4.2 1.4-1.5-2.6-2.7 2.6-2.7zm5.4 0-1.4 1.5 2.6 2.7-2.6 2.7 1.4 1.5 4-4.2z" />
    </FileSvg>
  );
}

function TomlIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="toml" className={className}>
      <Document color="#AFC1D1" />
      <path fill="#65778B" d="M6.5 6h5v1.6h-5zm0 3h4v1.6h-4z" />
      <GearMark color="#B68652" />
    </FileSvg>
  );
}

function GenericFileIcon({ className }: { className?: string }) {
  return (
    <FileSvg kind="file" className={className}>
      <Document />
      <path fill="#DCE5ED" d="M7 11h10v1.5H7zm0 3h10v1.5H7zm0 3h7v1.5H7z" />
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
        fill="#9BAABD"
        fillRule="evenodd"
        d="M2.5 5.2A2.2 2.2 0 0 1 4.7 3h5l2 2h7.6a2.2 2.2 0 0 1 2.2 2.2V19a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2zm2 3.6V19h15V7h-8.5l-2-2h-4.3v3.8zm1.8-2h4l1.3 1.4H4.5z"
      />
    </FileSvg>
  );
}
