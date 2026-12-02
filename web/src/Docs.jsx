import React, { useEffect, useMemo, useRef } from 'react';
import { renderDocHtml } from './docsHtml.js';

// In-app documentation. The pages are the SAME Markdown files as docs/ in the
// repository — bundled at build time, so what GitHub shows and what the app
// shows cannot drift. Order here is the order in the sidebar.
const ORDER = [
  ['README', 'Overview'],
  ['getting-started', 'Getting started'],
  ['overleaf', 'Coming from Overleaf'],
  ['editor', 'The editor'],
  ['markdown', 'Markdown projects'],
  ['typst', 'Typst projects'],
  ['shortcuts', 'Keyboard shortcuts'],
  ['assistant', 'The assistant'],
  ['agents-mcp', 'Agents & MCP'],
  ['proposals-comments', 'Proposals & comments'],
  ['git-history', 'Git & history'],
  ['security-deployment', 'Security & deployment'],
  ['deployment', 'Deployment'],
  ['development', 'Development & CI'],
];
const RAW = import.meta.glob('../../docs/*.md', { query: '?raw', import: 'default', eager: true });
const PAGES = ORDER.map(([slug, title]) => ({ slug, title, md: RAW[`../../docs/${slug}.md`] ?? '' }))
  .filter((p) => p.md);
export const DOCS_SLUGS = PAGES.map((p) => p.slug);

// Markdown -> safe HTML lives in docsHtml.js: headings get ids so in-page links
// (#check_method) work, page links written for GitHub (assistant.md#x) keep
// their href and are rewritten to in-app navigation by the click handler below,
// and raw HTML is escaped rather than injected. The result goes into the DOM
// through dangerouslySetInnerHTML — the only such call in this app — which is
// why the sanitizing is not optional and does not live inline here.

export default function Docs({ page, onNavigate, onClose }) {
  const current = PAGES.find((p) => p.slug === page) ?? PAGES[0];
  const html = useMemo(() => renderDocHtml(current.md), [current]);
  const bodyRef = useRef(null);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // scroll to top (or to the hash) whenever the page changes
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const hash = location.hash.slice(1);
    const target = hash && el.querySelector(`#${CSS.escape(hash)}`);
    if (target) target.scrollIntoView(); else el.scrollTop = 0;
  }, [current, html]);

  const onClick = (e) => {
    const a = e.target.closest('a');
    if (!a) return;
    const href = a.getAttribute('href') ?? '';
    const m = /^([a-z0-9-]+)\.md(#.*)?$/i.exec(href);
    if (m) {
      e.preventDefault();
      onNavigate(m[1] === 'README' ? 'README' : m[1], m[2] ?? '');
    } else if (href.startsWith('#')) {
      e.preventDefault();
      bodyRef.current?.querySelector(`#${CSS.escape(href.slice(1))}`)?.scrollIntoView();
    } else if (/^https?:/.test(href)) {
      a.target = '_blank'; a.rel = 'noopener';
    }
  };

  return (
    <div className="docs" role="dialog" aria-label="Documentation">
      <div className="docs-head">
        <span className="mono-label">DOCS</span>
        <span className="docs-title">{current.title}</span>
        <div className="spacer" />
        <a className="ghost" href={`https://github.com/umatter/texfleet/blob/master/docs/${current.slug}.md`}
          target="_blank" rel="noopener">on GitHub ↗</a>
        <button className="ghost" onClick={onClose} title="Esc" aria-label="Close the docs">× close</button>
      </div>
      <div className="docs-body">
        <nav className="docs-nav">
          {PAGES.map((p, i) => (
            <button key={p.slug} className={p.slug === current.slug ? 'on' : ''} onClick={() => onNavigate(p.slug, '')}>
              <span className="t-num">{String(i).padStart(2, '0')}</span>{p.title}
            </button>
          ))}
        </nav>
        <article className="docs-page" ref={bodyRef} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />
      </div>
    </div>
  );
}
