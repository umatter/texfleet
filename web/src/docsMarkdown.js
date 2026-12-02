// Markdown -> HTML for the in-app documentation viewer.
//
// marked is a CONVERTER, not a sanitizer, and the difference is the whole
// reason this file exists. Measured against the version in this tree (18.0.11):
// `<script>alert(1)</script>` comes out verbatim, so does an `onerror=`
// attribute on a raw tag, and `[x](javascript:alert(1))` becomes a live
// `href="javascript:..."`. Docs.jsx injects the result with
// dangerouslySetInnerHTML — the only such call in web/src — so that output runs
// in the app's own origin, on a route that is reachable before login.
//
// Nothing hostile reaches it TODAY: every page comes from this repository's own
// docs/ directory, bundled at build time by import.meta.glob, and the server has
// no route that serves Markdown from anywhere else. The guard is here because
// this is the shape any future "render some Markdown" feature will copy — a
// README preview for an imported project, an assistant reply, a proposal
// comment — and each of those carries content TexFleet did not write.
//
// The layer implemented here is structural rather than corrective: raw HTML is
// never EMITTED, so there is no tag for a sanitizer to have to recognise, and a
// link keeps its href only if the scheme is one of the three that cannot
// execute. docsHtml.js runs DOMPurify over the result as the second layer, for
// whatever this file's author failed to anticipate.
//
// Deliberately importable from plain Node — no DOM, no React, no Vite-only
// syntax — so e2e-regressions.mjs can drive it as a pure function the way #MD1
// drives docformat.js. The DOM-dependent half lives in docsHtml.js precisely to
// keep that possible.
import { Marked } from 'marked';

// Escaped the same way marked escapes text, so a raw tag in a source file
// renders AS the tag it was written as instead of becoming one.
const escapeHtml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Heading ids, so in-page links (#slash-commands) work.
//
// Slugified from the heading's own MARKDOWN, not from the HTML it renders to.
// Slugifying the rendered form let the markup leak into the id: a heading
// containing a code span became `the-generated-code-tex-code` and an apostrophe
// became `won-39-t`, because `<code>` and `&#39;` were still in the string being
// slugified. Measured across the shipped pages, 4 of 58 internal anchored links
// pointed at ids that therefore did not exist; slugifying the source text
// resolves all 4 and breaks none of the other 54.
//
// The RULE is GitHub's, and that is the load-bearing part: these files render in
// two places — here, and on GitHub, where the same `page.md#anchor` links are
// followed — so an id that differs between them makes a link that can only ever
// work in one of them, silently. The previous rule collapsed every run of
// non-alphanumerics to one hyphen, trimmed the ends, and DELETED `_`; GitHub
// deletes punctuation outright, keeps `_`, and emits one hyphen per space
// without collapsing or trimming. Measured across the shipped pages, 13 of 131
// headings had two different ids under the two rules — every `_`, `&`, `'` and
// `↔` in a heading was one — and the two cross-page links that pointed at such a
// heading were dead in BOTH renderers, since neither spelling is what a reader
// copies. Under this rule the two agree everywhere, so `#DOC`'s dead-link check
// covers GitHub as well without computing a second slug.
//
// Known limit, deliberately not handled because no heading does it: GitHub slugs
// the RENDERED text, so a heading containing a link or an entity would still
// diverge — `[Text](url)` slugs here as `texturl` and there as `text`. A heading
// like that is what would reopen this.
const slugify = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}\p{M}_ -]/gu, '').replace(/ /g, '-');

// A URL is kept only when it cannot execute. Relative and fragment links carry
// no scheme at all and are the common case here: pages link to each other as
// `assistant.md#slash-commands` (GitHub-style, rewritten to in-app navigation
// by Docs.jsx's click handler), so "no scheme" must stay allowed.
//
// Tested against the scheme, not against a blocklist of bad ones: `javascript:`
// has too many spellings that a browser accepts and a blocklist does not
// (leading control characters, embedded newlines, `java\tscript:`), and every
// one of them fails an allowlist for free.
const SAFE_SCHEME = /^(https?:|mailto:)/i;
const hasScheme = /^[a-z][a-z0-9+.-]*:/i;
const safeUrl = (href) => {
  const raw = String(href ?? '').trim();
  // Strip the characters a browser ignores when parsing a scheme, so that
  // `java\nscript:x` is judged as `javascript:x` rather than as scheme-less.
  const probe = raw.replace(/[\u0000-\u0020\u007f]/g, '');
  if (!hasScheme.test(probe)) return raw;        // relative path or #fragment
  return SAFE_SCHEME.test(probe) ? raw : null;   // null = render without a link
};

const renderer = {
  heading({ tokens, depth }) {
    const text = this.parser.parseInline(tokens);
    // `raw` is the heading's source; slugify deletes the ` and * it may carry
    // as punctuation, the way GitHub does when it slugs the rendered text.
    const source = tokens.map((t) => t.raw ?? '').join('');
    return `<h${depth} id="${slugify(source)}">${text}</h${depth}>\n`;
  },
  // Both block-level and inline raw HTML arrive here (verified against 18.0.11:
  // a `<script>` block and a mid-paragraph `<b onclick=...>` both call this).
  html({ text }) {
    return escapeHtml(text);
  },
  link({ href, title, tokens }) {
    const text = this.parser.parseInline(tokens);
    const url = safeUrl(href);
    if (url === null) return text;
    const t = title ? ` title="${escapeHtml(title)}"` : '';
    return `<a href="${escapeHtml(url)}"${t}>${text}</a>`;
  },
  image({ href, title, text }) {
    const url = safeUrl(href);
    if (url === null) return escapeHtml(text);
    const t = title ? ` title="${escapeHtml(title)}"` : '';
    return `<img src="${escapeHtml(url)}" alt="${escapeHtml(text)}"${t}>`;
  },
};

// A private Marked instance rather than the package-global singleton. The
// global is process-wide state: `marked.use()` mutates it at module-evaluation
// time, so whichever module evaluated last would win, and a second feature
// adding its own renderer could silently drop this file's html/link overrides —
// i.e. quietly turn the guard off. An instance cannot be reconfigured from
// anywhere else.
const md = new Marked({ gfm: true });
md.use({ renderer });

/** Markdown -> HTML with raw HTML escaped and executable URLs stripped. */
export function docMarkdownToHtml(source) {
  return md.parse(String(source ?? ''));
}
