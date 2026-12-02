// The browser half of rendering a documentation page: DOMPurify over the HTML
// docsMarkdown.js produced.
//
// Two layers rather than one, because they fail differently. docsMarkdown.js
// never EMITS raw HTML, so the tag set in its output is exactly what its own
// renderer wrote — a structural guarantee, and the one that is testable from
// plain Node (e2e-regressions.mjs's #DOC group drives it as a pure function).
// DOMPurify is the corrective layer: it parses the result the way a browser
// will and removes what a browser would honour, which is the half that catches
// whatever the first layer's author did not think of. Neither is redundant —
// the first cannot see how a browser resolves an ambiguous byte sequence, and
// the second is a dependency this file should not be the only thing standing on.
//
// Measured on the 13 pages in docs/ at the time of writing: the sanitizer
// removes nothing. The emitted inventory is `a code em h1 h2 h3 li ol p pre
// strong table tbody td th thead tr ul` with only `class`, `href` and `id`, all
// 102 heading ids survive, and all 82 links keep their href — including the
// GitHub-style relative ones (`assistant.md#slash-commands`) that Docs.jsx's
// click handler rewrites into in-app navigation. If a future page loses
// something to this pass, that is a real change in what the docs may contain,
// and it should be a deliberate one.
import DOMPurify from 'dompurify';
import { docMarkdownToHtml } from './docsMarkdown.js';

// ADD_ATTR is not needed for `id`: DOMPurify allows it by default. What it does
// do by default is SANITIZE_DOM, which DROPS an id whose value collides with a
// property of `document` or of a form (`id="forms"`, `id="images"`, `id="cookie"`).
// That is real DOM-clobbering protection and stays on; the cost is that a
// heading called "Fonts", "Links" or "Images" silently loses its anchor —
// `docs/typst.md` had exactly that and was renamed. #DOC cannot observe the drop
// (DOMPurify needs a DOM and that group runs in Node), so what it asserts
// instead is that no shipped heading slugifies to one of the colliding names.
// That is an approximation of DOMPurify's rule rather than the rule itself, and
// it is written out as a list for the same reason the sandbox matrix is: a
// clever derivation would agree with any bug in it.
const CONFIG = {
  USE_PROFILES: { html: true },
  // The docs are prose. Nothing here should ever need to reach the network or
  // embed another document, and saying so explicitly means a page that starts
  // trying to is a visible change rather than a quiet one.
  FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'object', 'embed', 'base', 'link', 'meta'],
  FORBID_ATTR: ['style', 'srcset', 'formaction', 'ping'],
};

/** Markdown -> HTML that is safe to inject. Browser only (DOMPurify needs a DOM). */
export function renderDocHtml(source) {
  return DOMPurify.sanitize(docMarkdownToHtml(source), CONFIG);
}
