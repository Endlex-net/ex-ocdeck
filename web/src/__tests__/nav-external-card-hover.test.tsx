// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { NavExternalCard } from '../components/nav/NavExternalCard';
import { mount } from './cm-test-env';

/* 库外信息卡两形态：无 hover 保持纯路径卡片；有 hover 时签名等宽单独展示，正文按段落展示并截断超长内容。 */

const base = { externalPath: '/opt/x/y.go', canOpen: false, onOpen: vi.fn(), onClose: vi.fn() };

describe('NavExternalCard：hover 信息形态', () => {
  it('无 hover：保持纯路径形态，不渲染 hover 区块', () => {
    const { container, unmount } = mount(<NavExternalCard {...base} />);
    expect(container.querySelector('.nav-external-hover')).toBeNull();
    expect(container.querySelector('.nav-external-path')?.textContent).toBe('/opt/x/y.go');
    expect(container.textContent).toContain('目标在仓库外：y.go');
    unmount();
  });

  it('hover.contents 仅空白：视同无 hover', () => {
    const { container, unmount } = mount(<NavExternalCard {...base} hoverContents={'  \n '} />);
    expect(container.querySelector('.nav-external-hover')).toBeNull();
    unmount();
  });

  it('markdown hover：首个代码块为等宽签名，其余为正文段落', () => {
    const contents = '```go\nfunc Open(p string) error\n```\n\n第一段。\n\n第二段\n跨行。';
    const { container, unmount } = mount(<NavExternalCard {...base} hoverContents={contents} />);
    expect(container.querySelector('.nav-external-sig')?.textContent).toBe('func Open(p string) error');
    const paras = [...container.querySelectorAll('.nav-external-doc p')].map((p) => p.textContent);
    expect(paras).toEqual(['第一段。', '第二段\n跨行。']);
    unmount();
  });

  it('纯文本 hover（无代码块）：首行为签名，其余为正文', () => {
    const { container, unmount } = mount(
      <NavExternalCard {...base} hoverContents={'type T struct{}\n\n说明。'} />,
    );
    expect(container.querySelector('.nav-external-sig')?.textContent).toBe('type T struct{}');
    expect([...container.querySelectorAll('.nav-external-doc p')].map((p) => p.textContent)).toEqual(['说明。']);
    unmount();
  });

  it('超长正文截断并以省略号结尾，不撑爆卡片', () => {
    const contents = `\`\`\`go\nf()\n\`\`\`\n\n${'x'.repeat(3000)}`;
    const { container, unmount } = mount(<NavExternalCard {...base} hoverContents={contents} />);
    const text = container.querySelector('.nav-external-doc p')?.textContent ?? '';
    expect(text.endsWith('…')).toBe(true);
    expect(text.length).toBeLessThanOrEqual(1201);
    unmount();
  });
});
