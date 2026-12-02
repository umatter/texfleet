import React, { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Mark from './Mark.jsx';
import Editor from './Editor.jsx';
import BuildSource from './BuildSource.jsx';
import PdfView from './PdfView.jsx';
import ProposalReview from './ProposalReview.jsx';
import { DialogProvider, useDialog } from './Dialog.jsx';
import { EditorSelection } from '@codemirror/state';
import Splitter, { useLayout, usePersistedState } from './Splitter.jsx';
import { fileTag, seedFor } from './languages.js';
import Docs, { DOCS_SLUGS } from './Docs.jsx';
import Account from './Account.jsx';
import Projects from './Projects.jsx';
import { docFormatOf, hasGeneratedSource as generatedSource, hasSourceMap as sourceMap, hasRootExtension, isRootName } from './docformat.js';
import OverleafMigrate from './OverleafMigrate.jsx';
import { isFromOverleaf } from './overleafRun.js';
import { buildFileTree, revealAncestors, flattenVisible, splitForMiddleTruncation } from './fileTree.js';
import { hunkKey, locateHunks } from './trackedChanges.js';

// Throws on a non-2xx: an error body handed back as data crashes list consumers
// (projects.map, files.some…) far from the request that actually failed.
// Tab order: what you reach for most, first — and the numbers on the strip are
// the shortcuts, so this list defines both. Keep it the single source of truth.
// One page of the audit log. The panel used to fetch the newest 200 rows and
// render ten of them, so a project's history simply stopped — and the server
// had no cursor to reach past 200 either. The rendered window IS the paging
// unit now: without that, a "load older" control appends rows below a slice
// that never grows and appears inert, which is worse than not having one.
const AUDIT_PAGE = 50;

const TAB_ORDER = [
  { id: 'assistant' }, { id: 'proposals' }, { id: 'comments' },
  { id: 'history' }, { id: 'agents' }, { id: 'log' },
];

// Action shortcuts. One list feeds the key handler AND the hints on the
// buttons, so a binding can never be documented one way and wired another.
// Letters are Alt-only: Ctrl/Cmd+letter belongs to the browser and the editor
// (Ctrl+F is find, Ctrl+S save) and must keep reaching them. The digits and B
// accept Alt or Cmd/Ctrl, see the handler. `id` names the action the
// component supplies at runtime.
const ACTIONS = [
  { id: 'fixBuild', code: 'KeyF', keys: 'Alt+F', label: 'Fix my build' },
  { id: 'compile', code: 'Enter', keys: 'Alt+Enter', label: 'Compile' },
  { id: 'addComment', code: 'KeyC', keys: 'Alt+C', label: 'Comment on the selection or line' },
  { id: 'locate', code: 'KeyL', keys: 'Alt+L', label: 'Locate the current line in the PDF' },
  { id: 'theme', code: 'KeyD', keys: 'Alt+D', label: 'Toggle dark mode' },
];
const hint = (id) => ACTIONS.find((a) => a.id === id)?.keys ?? '';

// Theme. public/theme.js applied the initial value before first paint (stored
// choice, else system preference); toggling here records an explicit choice,
// after which theme.js stops following the system.
const currentTheme = () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
const applyTheme = (t) => {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem('tf.theme', t); } catch { /* private mode: holds for this tab only */ }
};

const api = async (path, opts) => {
  // content-type ONLY when there is a body. Fastify answers a bodyless request
  // that claims application/json with 400 FST_ERR_CTP_EMPTY_JSON_BODY BEFORE
  // the route runs, so declaring it unconditionally broke every DELETE this
  // helper made: measured, revoking an agent token and clearing a stored git
  // credential both answered 400 from the panels that offer them, and the file
  // delete could not work at all. e2e-regressions.mjs's own client carries the
  // same rule with the same reason. Projects.jsx and Account.jsx were unaffected
  // because they call fetch directly and set no content-type.
  const hasBody = opts?.body !== undefined && opts?.body !== null;
  const r = await fetch(path, {
    ...opts,
    headers: {
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      ...opts?.headers,
    },
    body: hasBody ? JSON.stringify(opts.body) : undefined,
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(j?.error || r.statusText || `HTTP ${r.status}`);
  return j;
};

// A stable empty array for the Editor's `tracked` prop while suggest mode is
// on. A fresh [] on every render would move the signature Editor.jsx keys its
// decoration dispatch on, throwing away the mapped positions that signature
// exists to preserve — on every keystroke.
const NO_TRACKED = [];

// How old a change-set is, for the tracked-change card. A change-set's base is
// frozen when it opens, so a month-old suggestion diffs against text that has
// moved — the reader has to see that before accepting it, and a bare timestamp
// makes them do the arithmetic. Both backends store this column as
// 'YYYY-MM-DD HH:MM:SS' in UTC (db.js translates datetime('now') for pg to the
// same shape), which Date.parse would otherwise read as LOCAL time; anything
// already carrying a zone or a 'T' is passed through untouched.
// The tracked-change card's own bounds, kept in step with .tc-card's max-width
// and max-height in style.css — the placement below clamps against them.
const CARD_W = 340, CARD_H = 220;

const ageOf = (ts) => {
  if (!ts) return 'age unknown';
  const t = Date.parse(/[TZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${String(ts).replace(' ', 'T')}Z`);
  if (!Number.isFinite(t)) return String(ts);
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min old`;
  if (s < 172800) return `${Math.round(s / 3600)} h old`;
  return `${Math.round(s / 86400)} days old`;
};

// Which folders the user has explicitly expanded in the FILES tree,
// per project. Guarded independently of usePersistedState's helper (Splitter.jsx)
// since this key is per-PROJECT, not a single global layout choice — private
// mode / cleared site data must fall back to "nothing remembered", which is
// the same as the default (collapsed to the open file), not an error.
// The name a downloaded PDF is saved under: the project's name, minus what a
// filesystem would refuse or mangle (separators, control characters, the
// Windows-reserved set, leading dots), so "Paper: draft/2" saves as a file
// rather than as a path.
const pdfFileName = (name) => {
  const base = String(name ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 120);
  return `${base || 'document'}.pdf`;
};

const treeStoreKey = (projectId) => `tf.tree.${projectId}`;
const loadExpandedDirs = (projectId) => {
  try {
    const raw = localStorage.getItem(treeStoreKey(projectId));
    const arr = raw ? JSON.parse(raw) : null;
    return new Set(Array.isArray(arr) ? arr : []);
  } catch { return new Set(); }
};
const saveExpandedDirs = (projectId, set) => {
  try { localStorage.setItem(treeStoreKey(projectId), JSON.stringify([...set])); } catch { /* not important enough to fail on */ }
};

// /docs and /docs/<page> deep-link into the in-app documentation. The server
// serves index.html for any non-API path, so these URLs are shareable and
// work before login — the docs are not behind the account.
const docsFromPath = () => {
  const m = /^\/docs(?:\/([a-z0-9-]+))?\/?$/i.exec(location.pathname);
  if (!m) return null;
  return DOCS_SLUGS.includes(m[1]) ? m[1] : 'README';
};

export default function App() {
  const [user, setUser] = useState(undefined); // undefined = checking
  const [docs, setDocs] = useState(docsFromPath);
  // Not URL-backed the way docs is: the docs are shareable and readable before
  // login, while this is about the session you are already in.
  const [account, setAccount] = useState(false);

  useEffect(() => {
    fetch('/api/auth/me')
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null) // offline: fall through to the login screen
      .then(setUser);
  }, []);

  const openDocs = useCallback((slug = 'README', hash = '') => {
    history.pushState(null, '', `/docs/${slug}${hash}`);
    setDocs(slug);
  }, []);
  const closeDocs = useCallback(() => {
    if (docsFromPath()) history.pushState(null, '', '/');
    setDocs(null);
  }, []);
  useEffect(() => {
    const onPop = () => setDocs(docsFromPath());
    // Alt+/ from anywhere — including the login screen
    const onKey = (e) => {
      if (e.code === 'Slash' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault(); openDocs();
      }
    };
    window.addEventListener('popstate', onPop);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('popstate', onPop); window.removeEventListener('keydown', onKey); };
  }, [openDocs]);

  return (
    <DialogProvider>
      {user === undefined ? <div className="boot">loading…</div>
        : user === null ? <AuthScreen onLogin={setUser} onDocs={openDocs} />
        : <ProjectGate user={user} onLogout={() => setUser(null)} onDocs={openDocs}
            onAccount={() => setAccount(true)} />}
      {docs && <Docs page={docs} onNavigate={openDocs} onClose={closeDocs} />}
      {account && user && <Account user={user} onClose={() => setAccount(false)} />}
    </DialogProvider>
  );
}

function AuthScreen({ onLogin, onDocs }) {
  const [mode, setMode] = useState('login');
  const [err, setErr] = useState(null);
  const submit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const body = Object.fromEntries(f.entries());
    try {
      const r = await fetch(`/api/auth/${mode}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!r.ok) return setErr(j.error);
      onLogin(j);
    } catch (e) {
      setErr(e.message);
    }
  };
  return (
    <div className="boot">
      <h1>TEX<b>FLEET</b></h1>
      <form className="auth" onSubmit={submit}>
        {mode === 'register' && <input name="name" placeholder="display name" required />}
        <input name="email" type="email" placeholder="email" required autoFocus />
        <input name="password" type="password" placeholder={mode === 'register' ? 'password (min 12 chars)' : 'password'} required />
        {err && <div className="auth-err">{err}</div>}
        <button className="primary" type="submit">{mode === 'login' ? 'Log in' : 'Create account'}</button>
        <div className="mono-label" style={{ textAlign: 'center' }}>AGENT-NATIVE LATEX — EST. 2026</div>
        <button type="button" className="ghost" onClick={() => { setErr(null); setMode(mode === 'login' ? 'register' : 'login'); }}>
          {mode === 'login' ? 'No account? Register' : 'Have an account? Log in'}
        </button>
        <button type="button" className="ghost" onClick={() => onDocs()} title="Alt+/">docs</button>
      </form>
    </div>
  );
}

function ProjectGate({ user, onLogout, onDocs, onAccount }) {
  const [projects, setProjects] = useState(null);
  const [project, setProject] = useState(null);
  const [migrating, setMigrating] = useState(false);
  const zipRef = useRef(null);
  const { askFields, notify } = useDialog();

  useEffect(() => {
    api('/api/projects').then((ps) => {
      setProjects(ps);
      if (ps.length) setProject(ps[0]);
    }).catch((e) => {
      console.error('load projects failed', e);
      setProjects([]);
    });
  }, []);

  const adopt = (p) => { setProjects((ps) => [p, ...ps]); setProject(p); };
  // adopt() switches the active project, which for thirty adoptions would be
  // thirty project switches and the ~90 incidental requests that follow each
  // one, all behind an overlay the user is still reading. The one exception:
  // if there was no active project (the empty-state run), the first migrated
  // one has to become active, or the gate never leaves the empty state at all.
  const adoptMany = (list) => {
    setProjects((ps) => [...list, ...ps]);
    setProject((p) => p ?? list[0] ?? null);
  };

  // The PROJECTS panel talks to the server itself and reports back; these two
  // only keep the list (and, when it is the one on screen, the open project) in
  // step with what already happened.
  const renameProject = (p) => {
    setProjects((ps) => ps.map((x) => (x.id === p.id ? { ...x, ...p } : x)));
    // A NEW object, not Object.assign onto the old one: nothing re-reads
    // `project` unless its identity changes, so mutating in place renamed the
    // row in the list and left the masthead <select> showing the old name
    // until the next unrelated re-render.
    setProject((cur) => (cur && cur.id === p.id ? { ...cur, ...p } : cur));
  };
  const forgetProject = (id) => {
    const rest = projects.filter((x) => x.id !== id);
    setProjects(rest);
    // Deleting the project you are looking at drops you into the next one, or
    // back to the empty state if that was the last — the Workspace reads
    // `project` on every render and there is no longer anything behind it.
    setProject((cur) => (cur && cur.id === id ? (rest[0] ?? null) : cur));
  };

  const createProject = async () => {
    const vals = await askFields({
      label: 'NEW PROJECT', title: 'Name this project', confirmLabel: 'Create',
      fields: [
        { name: 'name', label: 'PROJECT NAME', defaultValue: 'New Paper' },
        {
          // The three root formats server/src/docformat.js recognises, by the
          // extension it seeds the new project's root file with. Nothing here
          // is a stored column: the server writes main.tex / main.md / main.typ
          // and derives the toolchain back from that extension forever after.
          name: 'format', label: 'FORMAT', type: 'select', defaultValue: 'latex',
          options: [{ value: 'latex', label: 'LaTeX' }, { value: 'markdown', label: 'Markdown' },
            { value: 'typst', label: 'Typst' }],
        },
      ],
    });
    if (!vals?.name) return;
    try {
      adopt(await api('/api/projects', { method: 'POST', body: { name: vals.name, format: vals.format } }));
    } catch (e) {
      await notify({ label: 'NEW PROJECT', title: 'Could not create project', message: e.message, tone: 'error' });
    }
  };

  const importGit = async () => {
    const vals = await askFields({
      label: 'IMPORT', title: 'Import from git', confirmLabel: 'Import',
      message: 'Clones the repository into a new TexFleet project and points that project back at this URL, so push and pull are ready. A private repository needs a token (GitHub fine-grained PAT or GitLab project token); it is stored encrypted on the new project and used for both. Push MIRRORS — read the note in 06 GIT & HISTORY before the first one.',
      fields: [
        { name: 'url', label: 'REPOSITORY URL', placeholder: 'https://github.com/you/paper.git' },
        { name: 'token', label: 'ACCESS TOKEN (private repos only)', placeholder: 'github_pat_…' },
      ],
    });
    const url = vals?.url?.trim();
    if (!url) return;
    try {
      const p = await api('/api/import/git', { method: 'POST', body: { url, ...(vals.token?.trim() ? { token: vals.token.trim() } : {}) } });
      adopt(p);
      // The import can succeed and still have something to say — a credential
      // that could not be stored, or a remote that could not be recorded
      // because setGitRemote's live DNS check failed after the clone. Both are
      // 200s with a `warning`, and both were invisible until now: nothing
      // rendered the field, so the project simply arrived quietly missing a
      // piece the dialog had just promised.
      if (p?.warning) {
        await notify({ label: 'IMPORT', title: 'Imported, with one thing to fix', message: p.warning, tone: 'error' });
      }
    } catch (e) {
      await notify({ label: 'IMPORT', title: 'Git import failed', message: e.message, tone: 'error' });
    }
  };

  const importZip = () => zipRef.current?.click();
  const onZipPicked = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const fd = new FormData();
    fd.append('name', f.name.replace(/\.zip$/i, ''));
    fd.append('file', f);
    try {
      const r = await fetch('/api/import/zip', { method: 'POST', body: fd });
      const p = await r.json();
      if (!r.ok) {
        await notify({ label: 'IMPORT', title: 'Zip import failed', message: p?.error ?? `HTTP ${r.status}`, tone: 'error' });
      } else adopt(p);
    } catch (err) {
      await notify({ label: 'IMPORT', title: 'Zip import failed', message: err.message, tone: 'error' });
    }
    e.target.value = '';
  };

  const zipInput = (
    <input ref={zipRef} type="file" accept=".zip" style={{ display: 'none' }} onChange={onZipPicked} />
  );

  if (!projects) return <div className="boot">loading…</div>;
  // zipInput and the overlay sit at ONE stable position in the tree,
  // regardless of whether a project exists yet — the boot screen and the
  // Workspace screen used to be two full early returns with different root
  // element types (a plain <div> vs a fragment containing <Workspace>). A
  // migration run from the empty state ends by calling adoptMany(), which
  // sets the first project — flipping which of those two roots rendered.
  // React can't reconcile a <div> against a fragment, so it tore down the old
  // subtree (OverleafMigrate included) and mounted a fresh one in the very
  // same commit as the run's final setRows/setBusy: the persist effect for
  // that final state never got to run before its fiber was discarded, and
  // the freshly mounted instance resumed from a one-step-stale sessionStorage
  // snapshot with `busy` back at its default false — a "done" footer over a
  // row frozen mid-clone. Keeping this ternary inside one return, rather than
  // two early returns, keeps OverleafMigrate's position — and identity —
  // fixed across that transition.
  return (
    <>
      {zipInput}
      {migrating && <OverleafMigrate onDone={adoptMany} onClose={() => setMigrating(false)} />}
      {!project ? (
        <div className="boot">
          <Mark size={40} />
          <h1>TexFleet</h1>
          <p>Welcome, {user.name}. No projects yet.</p>
          <button onClick={createProject}>Create your first project</button>
          <div style={{ display: 'flex', gap: 16 }}>
            <button onClick={importZip}>Import zip</button>
            <button onClick={importGit}>Import from git</button>
            <button onClick={() => setMigrating(true)}>Import from Overleaf</button>
          </div>
        </div>
      ) : (
        <Workspace project={project} projects={projects} onSwitch={setProject}
          onRenamed={renameProject} onDeleted={forgetProject}
          onCreate={createProject} onImportZip={importZip} onImportGit={importGit}
          onImportOverleaf={() => setMigrating(true)}
          user={user} onLogout={onLogout} onDocs={onDocs} onAccount={onAccount} />
      )}
    </>
  );
}

// A name that truncates in the MIDDLE rather than at the end when its row
// runs out of room. `.trunc-head` carries the CSS ellipsis and shrinks;
// `.trunc-tail` is fixed-width and never truncated, so once an overflow
// forces the ellipsis in, it lands right where head meets tail — inside the
// name — leaving the extension and the last several characters (usually the
// part that actually distinguishes one file from its siblings) intact.
// Below splitForMiddleTruncation's threshold this is a no-op: both spans
// render in full and no CSS truncation ever triggers.
function TreeName({ name }) {
  const { head, tail } = splitForMiddleTruncation(name);
  return (<>
    {head && <span className="trunc-head">{head}</span>}
    <span className="trunc-tail">{tail}</span>
  </>);
}

function Workspace({ project, projects, onSwitch, onRenamed, onDeleted, onCreate, onImportZip, onImportGit, onImportOverleaf, user, onLogout, onDocs, onAccount }) {
  const [files, setFiles] = useState([]);
  // mirrors the <html> attribute so the header button's label re-renders
  const [theme, setThemeState] = useState(currentTheme);
  const toggleTheme = useCallback(() => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    setThemeState(next);
  }, []);
  const [openPath, setOpenPath] = useState(null);
  // Folders expanded in the FILES tree, for THIS project — the actual,
  // persisted state, including a folder the user has explicitly collapsed
  // even while it holds the open file. See the reveal effect below for how
  // (and, more importantly, when) the open file's ancestors get added here.
  const [treeExpanded, setTreeExpanded] = useState(() => loadExpandedDirs(project.id));
  const activeRowRef = useRef(null);
  const [compiling, setCompiling] = useState(false);
  const [compile, setCompile] = useState(null);
  const [pdfStamp, setPdfStamp] = useState(0);
  const [panel, setPanel] = useState(null); // null | log | assistant | agents | history
  const mainRef = useRef(null);
  const footerRef = useRef(null);
  const SPINE_W = 48, TABS_H = 40;
  const [layout, setLayout, resetLayout] = useLayout({ rail: 200, split: 0, panel: 168 });
  const [view, setView] = usePersistedState('view', 'both', ['both', 'src', 'pdf']);
  const [rail, setRail] = usePersistedState('rail-open', 'open', ['open', 'closed']);
  const railOpen = rail === 'open';
  const RAIL_FOLDED = 34;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
  // Each handler turns a pointer position into a track size. Clamps keep every
  // pane usable — a zero-width editor is not a layout the user meant to choose.
  const dragRail = (x) => {
    const r = mainRef.current?.getBoundingClientRect(); if (!r) return;
    setLayout('rail', clamp(x - r.left - SPINE_W, 140, Math.min(460, r.width - 360)));
  };
  const dragSplit = (x) => {
    const r = mainRef.current?.getBoundingClientRect(); if (!r) return;
    const left = r.left + SPINE_W + layout.rail;
    setLayout('split', clamp(x - left, 260, Math.max(280, r.right - left - 260)));
  };
  const dragPanel = (y) => {
    const f = footerRef.current?.getBoundingClientRect();
    const r = mainRef.current?.getBoundingClientRect(); if (!f || !r) return;
    setLayout('panel', clamp(f.bottom - TABS_H - y, 96, r.bottom - r.top + f.height - TABS_H - 140));
  };
  const [members, setMembers] = useState([]);
  // Drawn from the member list rather than stored: the same source the server
  // checks, so the control cannot offer an action the server will refuse.
  const isOwner = members.some((m) => m.id === user?.id && m.role === 'owner');
  const [chat, setChat] = useState([]);
  const assistantAbort = useRef(null);
  // The project the UI is actually showing, readable from inside a long-running
  // async call that closed over an older one.
  const projectRef = useRef(project.id);
  useEffect(() => { projectRef.current = project.id; }, [project.id]);
  const [chatInput, setChatInput] = useState('');
  const [assistantBusy, setAssistantBusy] = useState(false);
  const [commands, setCommands] = useState([]);
  const commandsAsked = useRef(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuIdx, setMenuIdx] = useState(0);
  const chatInputRef = useRef(null);
  const menuRef = useRef(null);
  const [tokens, setTokens] = useState([]);
  const [mintedToken, setMintedToken] = useState(null);
  const [auditRows, setAuditRows] = useState([]);
  // Whether older rows remain. The route answers with at most `limit` entries,
  // so a short page IS the end of the log — there is no separate count to ask
  // for, and asking would cost a scan of a table that grows forever.
  const [auditMore, setAuditMore] = useState(false);
  const [snapshots, setSnapshots] = useState([]);
  const [gitCred, setGitCred] = useState(null);
  const [gitState, setGitState] = useState(null); // {kind, username, set_at} | null — never the secret
  const [locate, setLocate] = useState(null); // {page, y, ts} forward-sync target
  // Which side of a Markdown project's source the SOURCE zone is showing, and
  // which line of the generated file to land on.
  const [showGenerated, setShowGenerated] = useState(false);
  const [generatedLine, setGeneratedLine] = useState(null);
  // The root document's format, and the two capabilities that follow from it —
  // all three derived in web/src/docformat.js, which mirrors the server module
  // of the same name and carries the reasoning.
  const docFormat = docFormatOf(project?.root_file);
  const hasGeneratedSource = generatedSource(docFormat);
  const hasSourceMap = sourceMap(docFormat);
  const [proposals, setProposals] = useState([]);
  const [review, setReview] = useState(null); // proposal detail being reviewed
  const [threads, setThreads] = useState([]);
  const [proposalsDefault, setProposalsDefault] = useState(!!project.proposals_default);
  const [rootMenuOpen, setRootMenuOpen] = useState(false);
  const [rootFilter, setRootFilter] = useState('');
  // Default (pre-measurement) placement; overwritten synchronously by the
  // layout effect below before the browser ever paints the open menu, so
  // this value is never actually seen — it only avoids a flash of an
  // undefined style if that effect were ever skipped.
  const [rootMenuStyle, setRootMenuStyle] = useState({ top: 'calc(100% + 6px)', bottom: 'auto', maxHeight: 232 });
  const rootBtnRef = useRef(null);
  // Same menu chrome, same open/close/filter state shape as the ROOT FILE
  // picker just above — a second, additive way to reach the native <select>
  // below (masthead), for the 115-project-no-search case. Positioned with
  // `position: fixed` and viewport pixel coordinates (not the ROOT FILE
  // menu's `position: absolute` + percentage anchor), because THIS trigger's
  // nearest positioned ancestor is <header>, and header has `overflow-x:
  // auto` — which, per the CSS overflow spec, forces its unset overflow-y to
  // a used value of `auto` too (see style.css's own comment on
  // .panel.agents-panel for the same clipping hazard hit before). An
  // absolutely-positioned menu taller than the 56px header would be clipped
  // to invisible; `fixed` escapes that ancestor's clipping box entirely.
  // The PROJECTS panel (Projects.jsx). It replaced a masthead popover that
  // could only switch: switching, renaming and deleting are all "act on a
  // project as a whole", and the popover had room for exactly one of them.
  // A modal also costs no masthead width, which is the constraint that shaped
  // every other control up there.
  const [projPanelOpen, setProjPanelOpen] = useState(false);
  // isFromOverleaf (overleafRun.js) requires BOTH imported_from provenance
  // AND the current git_remote still being that same Overleaf project — a
  // project migrated from Overleaf and LATER repointed at GitHub must not
  // keep showing "push -> overleaf (mirrors)" or stay locked out of "set ssh
  // key" forever.
  const fromOverleaf = isFromOverleaf(project);
  // The untouched notice (AGENTS panel, near ROOT FILE) is worded specifically
  // about Overleaf, unlike the switcher's generic "untouched" marker — a plain
  // zip/git import's updated_at is NULL either way, so there's no decoded date
  // to contrast it with. Historical provenance only (imported_from), not
  // fromOverleaf's current-remote check above: a project repointed to GitHub
  // right after migrating is still exactly the "not edited since the Overleaf
  // import" case this notice is for.
  const overleafOrigin = (project.imported_from ?? '').startsWith('overleaf:');
  // Flips the instant CodeMirror reports a genuine local edit (Editor.jsx's
  // onDocChanged) — see there for why that excludes both a remote/agent edit
  // and the doc's own initial sync-from-Yjs fill. Resetting on project.id
  // means switching to a DIFFERENT untouched project shows the notice again
  // rather than carrying "edited" over from whatever was open before.
  const [editedSinceOpen, setEditedSinceOpen] = useState(false);
  useEffect(() => setEditedSinceOpen(false), [project.id]);
  const showUntouchedNotice = overleafOrigin && project.untouched && !editedSinceOpen;
  const { ask, askFields, notify, confirm } = useDialog();
  const showError = (label, title, e) =>
    notify({ label, title, message: e.message, tone: 'error' });

  useEffect(() => setProposalsDefault(!!project.proposals_default), [project.id]);

  const toggleProposalsDefault = async () => {
    try {
      const p = await api(`/api/projects/${project.id}`, {
        method: 'PATCH', body: { proposals_default: !proposalsDefault },
      });
      setProposalsDefault(!!p.proposals_default);
    } catch (e) {
      await showError('AGENTS & MCP', 'Could not change the write mode', e);
    }
  };
  // root_file is the file handed to the typesetter — PATCH is the one writer
  // (server validates through docformat.js's isSelectableRoot: project-
  // relative, .tex/.md/.typ, no leading '-'). Mirrors the GIT
  // BRIDGE control below: go through onRenamed (ProjectGate's renameProject)
  // rather than mutating `project` in place, so ProjectGate's `projects` array
  // entry — a DISTINCT object from this `project` prop — gets the same fields.
  // Object.assign(project, p) here updated only the copy Workspace holds;
  // switching away and back re-selected the array's stale entry, reinstating
  // the old root_file and, with it, the wrong format capabilities.
  const chooseRootFile = async (path) => {
    setRootMenuOpen(false);
    if (path === project.root_file) return;
    try {
      const p = await api(`/api/projects/${project.id}`, { method: 'PATCH', body: { root_file: path } });
      onRenamed(p);
      setPdfStamp(Date.now());
    } catch (e) {
      await showError('ROOT FILE', 'Could not change the root file', e);
    }
  };
  // The AGENTS panel is a fixed-height bottom drawer, so a settings row near
  // its floor has little to no room below it — a menu that always opens
  // downward (like the slash-command menu, which always has the chat floor
  // beneath it) ran off the bottom of the viewport for any project with more
  // than a couple of .tex files. Measure the real gap on each side of the
  // trigger button and open into whichever side has more of it, capping the
  // menu's height to what that side actually has rather than a fixed value —
  // a useLayoutEffect so this runs (and, on the first open, re-runs) before
  // the browser paints the menu, and again on resize while it stays open.
  useLayoutEffect(() => {
    if (!rootMenuOpen) return;
    setRootFilter('');
    const MARGIN = 12;
    const place = () => {
      const btn = rootBtnRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom - MARGIN;
      const spaceAbove = rect.top - MARGIN;
      const openUp = spaceAbove > spaceBelow;
      const maxHeight = Math.max(120, Math.min(320, openUp ? spaceAbove : spaceBelow));
      // Viewport pixels and `position: fixed`, so the menu escapes the
      // clipping box of whatever contains its trigger — the device the
      // masthead's project popover used against <header> before it became a
      // modal. This menu used to be `position: absolute` against
      // .root-menu, which meant the panel around it had to run
      // `overflow: visible` to avoid clipping it. That cost more than it
      // bought: a panel that cannot clip cannot scroll either, so the panel's
      // OWN content escaped instead. Measured at the DEFAULT 168px height, the
      // TOKENS/ACTIVITY column was 31px tall and `Mint agent token` was painted
      // below the panel, behind the footer tabs; dragged to 120px the column
      // was 0px and the button sat 25px past the tab strip. Fixed positioning
      // lets the panel keep .panel's overflow-y:auto, so the content stays in.
      //
      // Both sides of both axes, `auto` included: React drops an `undefined`
      // style property rather than writing `auto`, which would leave
      // .cmd-menu's own `bottom: calc(100% + 6px)` in force underneath — and
      // under `fixed` that calc resolves against the VIEWPORT, so the box gets
      // a negative height and renders as a 4px sliver. The project menu below
      // hit exactly this; its comment has the full account.
      const top = openUp ? 'auto' : Math.round(rect.bottom + 6);
      const bottom = openUp ? Math.round(window.innerHeight - rect.top + 6) : 'auto';
      setRootMenuStyle({ top, bottom, left: Math.round(rect.left), right: 'auto', maxHeight });
    };
    place();
    window.addEventListener('resize', place);
    // ...and on SCROLL, which the absolute version never needed: a fixed menu
    // is anchored to viewport pixels, so a panel scrolled underneath it would
    // leave the menu floating beside a button that has moved. Capture phase,
    // because a scroll inside .agents-panel does not bubble to window.
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [rootMenuOpen]);
  const viewRef = useRef(null);
  // The Editor's own imperative handle, distinct from viewRef (the raw
  // CodeMirror view it hands over through onViewReady). `suggest` needs what is
  // SELECTED, which is a question about the editor rather than a handle on it.
  const editorRef = useRef(null);
  const pendingJumpRef = useRef(null);

  const loadFiles = useCallback(async () => {
    let fs;
    try {
      fs = await api(`/api/projects/${project.id}/files`);
    } catch (e) {
      console.error('load files failed', e);
      setFiles([]);
      return;
    }
    setFiles(fs);
    // keep the open file if it still exists; otherwise fall back to the root
    setOpenPath((cur) =>
      cur && fs.some((f) => f.path === cur)
        ? cur
        : ((fs.find((f) => f.path === project.root_file) ?? fs.find((f) => f.text))?.path ?? null));
  }, [project.id]);

  useEffect(() => {
    setOpenPath(null);
    setCompile(null);
    setTreeExpanded(loadExpandedDirs(project.id));
    // `review`, `chat` and `mintedToken` are state left over from the
    // previous project too, and were missing from this reset: a proposal
    // overlay from project A stayed mounted over B (Apply then posted to
    // B's proposals route with A's id and 404'd), A's assistant transcript
    // stayed visible under B, and A's freshly minted token secret stayed
    // rendered in B's AGENTS panel.
    setReview(null);
    setChat([]);
    setMintedToken(null);
    // Workspace is not remounted on a project switch (no `key` on
    // <Workspace>), so state left over from the previous project is still
    // live here. The render gate (`hasGeneratedSource && showGenerated`,
    // below) already makes a switch AWAY from Markdown harmless by
    // construction: hasGeneratedSource flips false for the new project (a .tex
    // or .typ root has no generated intermediate) and the ternary falls through
    // to the editor no matter what showGenerated still holds. What it cannot
    // prevent — and what this reset is the only
    // thing covering — is a Markdown-to-Markdown switch: without it,
    // switching from one Markdown project (generated view open) to another
    // would open the new project already pinned to ITS generated view, and
    // possibly scrolled to a line number left over from the previous
    // project's compile log.
    setShowGenerated(false);
    // The forward-search box is coordinates in a SPECIFIC compiled PDF. Left
    // set across a switch it is repainted over the next project's page — and
    // most visibly onto a Typst PDF, which has no source map at all, so a box
    // appears for a document where the whole mechanism is refused. Same reason
    // as showGenerated above: nothing remounts this component.
    setLocate(null);
    setGeneratedLine(null);
    loadFiles();
    api(`/api/projects/${project.id}/members`).then(setMembers)
      .catch((e) => { console.error('load members failed', e); setMembers([]); });
    api(`/api/projects/${project.id}/compile/latest`).then((c) => {
      if (c.status !== 'none') { setCompile(c); setPdfStamp(Date.now()); }
    }).catch((e) => console.error('load latest compile failed', e));
  }, [project.id]);

  // The FILES tree. `hasDirs` false means "render exactly the flat list of
  // today" (38 of 112 real projects have no subdirectory at all, and a
  // single-wrapper import — an old Overleaf zip — collapses down to this
  // too once its one directory is stripped from display); `rows` is the
  // depth-first, pre-order list of what is actually on screen given which
  // folders are expanded — a directory's children appear only when its own
  // path is in `treeExpanded`.
  //
  // "Collapsed by default, except the path to the currently open file" is a
  // reveal-on-change, not a standing invariant. The previous version unioned
  // every ancestor of `openPath` into the expanded set on every render, which
  // meant a folder holding the open file could never be collapsed: `toggleDir`
  // would remove it and the very next render put it straight back — a
  // control that visibly did nothing. The fix (below) instead reveals the
  // open file's ancestors exactly once, in an effect keyed on `openPath`
  // changing (a click, a SyncTeX jump, a proposal or the assistant landing on
  // a new file), by folding them into `treeExpanded` itself. After that,
  // `treeExpanded` is the only source of truth an explicit collapse sticks,
  // because nothing overrides it at render time — until `openPath` changes
  // again.
  const tree = useMemo(() => buildFileTree(files), [files]);
  // `project.id` is deliberately NOT a dependency here, even though the body
  // reads it: this effect must run exactly when `openPath` itself changes,
  // not merely when it *might* be stale. A project switch (the effect above)
  // always routes through `setOpenPath(null)` before the new project's root
  // file is opened, so by the time `openPath` next changes to a real path,
  // `project.id` has already settled on the new project. Keying this effect
  // on `project.id` too would additionally fire it one render early — while
  // `openPath` and `treeExpanded` are still the OLD project's values but
  // `project.id` already reads the NEW one — and persist a stray directory
  // name, from the old project's tree, into the new project's storage entry.
  useEffect(() => {
    setTreeExpanded((prev) => {
      const next = revealAncestors(prev, openPath);
      if (next !== prev) saveExpandedDirs(project.id, next);
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPath]);
  const treeRows = useMemo(() => flattenVisible(tree.top, treeExpanded), [tree, treeExpanded]);
  const toggleDir = (path) => {
    setTreeExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path); else next.add(path);
      saveExpandedDirs(project.id, next);
      return next;
    });
  };
  // The open file's row can land far down a long tree — measured, not
  // assumed: a previous rail component here shipped a row 102px outside the
  // scroll viewport and every test still passed, because Playwright
  // auto-scrolls an element into view before clicking it. Scroll the actual
  // scroll container ourselves so the invariant holds without that crutch.
  //
  // The open file's row is not guaranteed to exist any more: the user may
  // have collapsed the folder holding it, which is now allowed (see the
  // reveal effect above) and unmounts that row. React nulls out `.current`
  // when the ref's element unmounts, so `activeRowRef.current` is `null`
  // here and both `?.` short-circuits make this a no-op — there is nothing
  // to scroll to, and that is correct: a hidden row has no on-screen
  // position to reveal.
  useEffect(() => {
    activeRowRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [openPath, treeRows.length]);

  // a failed list must land as an empty list, never as an error object the
  // render then tries to .map/.filter over
  const fill = (setter, what) => (e) => { console.error(`load ${what} failed`, e); setter([]); };

  useEffect(() => {
    if (panel === 'agents') {
      api(`/api/projects/${project.id}/tokens`).then(setTokens).catch(fill(setTokens, 'tokens'));
      api(`/api/projects/${project.id}/audit?limit=${AUDIT_PAGE}`)
        .then((rows) => { setAuditRows(rows); setAuditMore(rows.length === AUDIT_PAGE); })
        .catch(fill(setAuditRows, 'audit'));
    }
    if (panel === 'history') api(`/api/projects/${project.id}/snapshots`).then(setSnapshots).catch(fill(setSnapshots, 'snapshots'));
    if (panel === 'history') api(`/api/projects/${project.id}/git/credential`).then((r) => setGitCred(r.credential)).catch(() => setGitCred(null));
    // The cheap status only — no `fetch=1` here. Asking the remote holds the
    // per-project bridge lock against push and pull, so polling it on every
    // panel open would serialise the panel against the very operations it
    // describes. The `check remote` button is the deliberate version.
    if (panel === 'history') api(`/api/projects/${project.id}/git/status`).then(setGitState).catch(() => setGitState(null));
    if (panel === 'proposals') api(`/api/projects/${project.id}/proposals`).then(setProposals).catch(fill(setProposals, 'proposals'));
    if (panel === 'comments') api(`/api/projects/${project.id}/comments`).then(setThreads).catch(fill(setThreads, 'comments'));
  }, [panel, project.id, pdfStamp]);

  // The command list is server-global and immutable for the session, so it is
  // fetched the first time the assistant is opened and never again — the ref
  // (not the state) is the guard, so a failed load does not retry on every open.
  useEffect(() => {
    if (panel !== 'assistant' || commandsAsked.current) return;
    commandsAsked.current = true;
    api('/api/commands').then(setCommands).catch(fill(setCommands, 'commands'));
  }, [panel]);

  // keep proposal/comment counts fresh in the tab labels
  useEffect(() => {
    const refresh = () => {
      api(`/api/projects/${project.id}/proposals`).then(setProposals).catch(fill(setProposals, 'proposals'));
      api(`/api/projects/${project.id}/comments`).then(setThreads).catch(fill(setThreads, 'comments'));
    };
    refresh();
    const t = setInterval(refresh, 8000);
    return () => clearInterval(t);
  }, [project.id]);

  // One modifier rule for everything: Alt OR Cmd/Ctrl. The digits follow the
  // numbering already on screen — 0 is both panes, 01/02 are the zones, 03-08 are
  // the footer tabs — and B folds the rail. Bound on BOTH Alt and
  // Cmd/Ctrl because browsers reserve Cmd/Ctrl+digit for switching browser tabs
  // and never let the page see it — Alt+digit is the combination that actually
  // arrives. e.code is used rather than e.key since Alt+digit produces symbols
  // on macOS layouts (⌥3 is '£'), which would otherwise never match.
  const actionsRef = useRef({});
  useEffect(() => {
    const PANES = { 0: 'both', 1: 'src', 2: 'pdf' };
    const TABS = Object.fromEntries(TAB_ORDER.map((t, i) => [i + 3, t.id]));
    const onKey = (e) => {
      // a modal or overlay owns the keyboard while it is up — otherwise
      // Alt+Enter compiles and Alt+F starts an assistant run against
      // whatever is mounted behind it
      if (document.querySelector('.ol-scrim, .dlg-scrim')) return;
      if (e.shiftKey) return;
      const mod = e.altKey || e.metaKey || e.ctrlKey;
      if (!mod) return;
      const digit = /^Digit([0-9])$/.exec(e.code)?.[1];
      if (digit !== undefined) {
        const n = Number(digit);
        if (PANES[n]) { e.preventDefault(); setView(PANES[n]); return; }
        // same key closes the panel again, exactly as clicking its tab does
        if (TABS[n]) { e.preventDefault(); setPanel((cur) => (cur === TABS[n] ? null : TABS[n])); return; }
      }
      if (e.code === 'KeyB') { e.preventDefault(); setRail(railOpen ? 'closed' : 'open'); return; }
      // action shortcuts: Alt alone, so Ctrl/Cmd+letter still reaches the
      // browser and the editor (see ACTIONS)
      if (!e.altKey || e.metaKey || e.ctrlKey) return;
      const action = ACTIONS.find((a) => a.code === e.code);
      if (action) { e.preventDefault(); actionsRef.current[action.id]?.(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [railOpen, setView, setRail]);

  // Opening a panel should put the caret where the work happens — otherwise the
  // shortcut only gets you to the panel and you still reach for the mouse.
  // Typing targets win over buttons; a panel with neither (LOG) takes focus
  // itself so it can still be scrolled from the keyboard.
  const prevPanel = useRef(null);
  useEffect(() => {
    const root = footerRef.current;
    if (panel && root) {
      const target = root.querySelector('.panel [data-autofocus]:not([disabled])')
        ?? root.querySelector('.panel input:not([disabled]):not([type=file]), .panel textarea:not([disabled])')
        ?? root.querySelector('.panel button:not([disabled])')
        ?? root.querySelector('.panel');
      target?.focus?.({ preventScroll: true }); // else the panel scrolls its own headings away
      target?.select?.();
    } else if (prevPanel.current && !panel) {
      viewRef.current?.focus(); // toggled shut: give the document back the caret
    }
    prevPanel.current = panel;
  }, [panel]);

  const addComment = async () => {
    const view = viewRef.current;
    if (!view || !openPath) return;
    const { from, to } = view.state.selection.main;
    const line = view.state.doc.lineAt(from).number;
    const endLine = view.state.doc.lineAt(to).number;
    // a collapsed cursor still comments on its line, exactly as before
    const excerpt = from === to ? null : view.state.sliceDoc(from, to);
    const span = endLine > line ? `${openPath}:${line}-${endLine}` : `${openPath}:${line}`;
    const body = await ask({
      label: excerpt ? 'COMMENT ON SELECTION' : 'COMMENTS',
      title: excerpt ? 'Comment on this passage' : 'Comment on this line',
      message: excerpt ? `${span}\n\n${excerpt.length > 300 ? excerpt.slice(0, 300) + '…' : excerpt}` : span,
      multiline: true, placeholder: 'What should change here?', confirmLabel: 'Post comment',
    });
    if (!body) return;
    try {
      await api(`/api/projects/${project.id}/comments`, {
        method: 'POST',
        body: { file: openPath, line, body, end_line: endLine, excerpt },
      });
    } catch (e) {
      return await showError('COMMENTS', 'Could not post the comment', e);
    }
    setPanel('comments');
    api(`/api/projects/${project.id}/comments`).then(setThreads).catch(fill(setThreads, 'comments'));
  };

  const replyToThread = async (tid) => {
    const body = await ask({
      label: 'COMMENTS', title: 'Reply to this thread',
      multiline: true, placeholder: 'Your reply…', confirmLabel: 'Reply',
    });
    if (!body) return;
    try {
      await api(`/api/projects/${project.id}/comments/${tid}/reply`, { method: 'POST', body: { body } });
    } catch (e) {
      return await showError('COMMENTS', 'Could not post the reply', e);
    }
    api(`/api/projects/${project.id}/comments`).then(setThreads).catch(fill(setThreads, 'comments'));
  };

  const resolveThread = async (tid) => {
    try {
      await api(`/api/projects/${project.id}/comments/${tid}/resolve`, { method: 'POST', body: {} });
    } catch (e) {
      return await showError('COMMENTS', 'Could not resolve the thread', e);
    }
    api(`/api/projects/${project.id}/comments`).then(setThreads).catch(fill(setThreads, 'comments'));
  };

  const openReview = async (pid) => {
    try {
      setReview(await api(`/api/projects/${project.id}/proposals/${pid}`));
    } catch (e) {
      await showError('PROPOSALS', 'Could not open the proposal', e);
    }
  };

  // ---- tracked changes: every OPEN change-set on the file on screen ----
  //
  // Not only the reader's own — this is also how an agent's proposal gets
  // reviewed without the modal, and two people suggesting on one file is
  // expected rather than exceptional, so the hunks of several change-sets are
  // concatenated and each record carries its own author, proposal and version.
  //
  // Nothing here writes: a change-set stays in the database and the decorations
  // are a view over the live text. `text` is the server's copy of the file,
  // which is what locateHunks resolves its offsets against and what the open
  // Y.Doc holds — getTextContent answers from the live doc when there is one.
  const [tracked, setTracked] = useState([]);
  // EDIT or SUGGEST for the file on screen, and whether that file's bytes even
  // allow it. Both reset on every file and project change: the mode is a
  // property of this session with THIS file, and carrying it across would put
  // the reader into suggest mode on a file they never asked to suggest on,
  // with a fork seeded from it and a save armed.
  const [suggesting, setSuggesting] = useState(false);
  const [lossyOpen, setLossyOpen] = useState(false);
  // Whether this file's document has actually synced. SUGGEST is refused until
  // it has: forking a document that has not synced yields an EMPTY fork, and
  // an empty draft is a change-set proposing to delete the whole file.
  const [editorReady, setEditorReady] = useState(false);
  useEffect(() => {
    setSuggesting(false); setLossyOpen(false); setEditorReady(false);
  }, [openPath, project.id]);
  // Generation guard. This runs on every openPath change and again after every
  // suggest or decision, and each call is three round trips deep — so a slow
  // answer for the file that WAS open can land after another has been opened,
  // and offsets from one file drawn onto another are the "shown somewhere other
  // than where it is" failure the whole feature turns on. Only the newest call
  // is allowed to write; the older ones drop their answer on the floor.
  // (Editor.jsx guards the same class a second time, by path, on the way in.)
  const trackedGen = useRef(0);
  const loadTracked = useCallback(async () => {
    const gen = ++trackedGen.current;
    const current = () => gen === trackedGen.current;
    if (!openPath) return setTracked([]);
    try {
      const open = (await api(`/api/projects/${project.id}/proposals?status=open`)) ?? [];
      const here = open.filter((r) => (r.files ?? []).includes(openPath));
      if (!here.length) return current() && setTracked([]);
      const details = await Promise.all(
        here.map((r) => api(`/api/projects/${project.id}/proposals/${r.id}`)));
      const text = (await api(
        `/api/projects/${project.id}/file?path=${encodeURIComponent(openPath)}`)).content ?? '';
      if (!current()) return;
      setTracked(details.flatMap((d) => locateHunks(text, d.files.filter((f) => f.path === openPath), {
        author: d.author, authorKey: d.author_key, proposalId: d.id, version: d.version, since: d.created_at,
      })));
    } catch (e) {
      // A file that has just been deleted, a project switched away from: the
      // editor is the wrong place to raise a dialog about it. Show nothing.
      console.error('load tracked changes failed', e);
      if (current()) setTracked([]);
    }
  }, [project.id, openPath]);
  useEffect(() => { loadTracked(); }, [loadTracked]);

  // Which tracked change is open, and where it was clicked. The record itself
  // is looked up from `tracked` on every render rather than copied in, so a
  // reload cannot leave the card describing a hunk that no longer exists.
  //
  // Keyed on hunkKey(), NOT on the hunk id: ids are minted per proposal from a
  // hash of the hunk's own lines, so two people suggesting the same edit to
  // one path get the same id, and `find` would then return whichever of the
  // two came first — a card naming the wrong author, on the one screen whose
  // whole job is to say whose suggestion this is. The DOM attribute
  // Editor.jsx writes carries the same composite, so the two agree by
  // construction.
  const [cardAt, setCardAt] = useState(null);
  const card = cardAt && tracked.find((h) => hunkKey(h) === cardAt.key);
  useEffect(() => { setCardAt(null); }, [openPath, project.id, suggesting]);
  // Escape dismisses it, like every other overlay in the app: it is fixed to
  // the click point and therefore sits over the text, so "Close" cannot be the
  // only way out.
  useEffect(() => {
    if (!cardAt) return;
    const onKey = (e) => { if (e.key === 'Escape') setCardAt(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cardAt]);

  const decideHunk = async (h, decision) => {
    setCardAt(null);
    try {
      // The incremental route, not /resolve: one hunk is settled and everything
      // else in the change-set stays open and on screen.
      const res = await api(`/api/projects/${project.id}/proposals/${h.proposalId}/resolve-hunks`, {
        method: 'POST', body: { decisions: { [h.hunkId]: decision }, version: h.version },
      });
      // A conflict is a decision that did NOT land — the hunk's surroundings
      // moved further than the search allows. Saying nothing would make accept
      // look like it worked.
      if (res?.outcome?.[h.hunkId] === 'conflict') {
        await notify({
          label: 'SOURCE', tone: 'error', title: 'That change could not be placed',
          message: 'The text around this suggestion has moved too far for it to be applied safely. '
            + 'Nothing was changed. Open it in 04 PROPOSALS to see the whole change-set.',
        });
      }
    } catch (e) {
      await showError('SOURCE', 'Could not record that decision', e);
    }
    await loadTracked();
    api(`/api/projects/${project.id}/proposals`).then(setProposals).catch(() => {});
  };

  // ---- suggest mode: saving the draft ----
  //
  // The draft is the whole proposed content for this path. proposed_json holds
  // a path and its full new text, so a partial send is not something the route
  // can express.
  //
  // `path` and `content` are ARGUMENTS, never read from state or from the
  // editor ref at call time. The first version read both at call time from a
  // cleanup and was wrong three ways at once, all on the same gesture — a file
  // switch while still in SUGGEST. React does not clean effects up across
  // components in the order this component declares them, and `key` on the
  // Editor means a file change REMOUNTS it, so by the time the cleanup ran the
  // ref already pointed at the NEW file's editor: the draft was never sent, and
  // what WAS sent was the new file's empty fork as `content: ''` — a change-set
  // proposing to delete a file the person had never suggested on. Worse when
  // involuntary, since loadFiles falls back to the root file when the open one
  // is deleted under you. So the editor, which owns the fork and knows its own
  // path, hands both up synchronously while they are still in scope.
  const saveTimer = useRef(null);
  const retryTimer = useRef(null);
  const SAVE_MS = 800;
  // A draft that failed to save is HELD here, as text, until it lands. It has
  // to be, because the fork does not survive the gesture that flushes it:
  // leaving the mode destroys the Y.Doc in the same commit, so an error path
  // that merely logged left the person's whole session unrecoverable while the
  // editor snapped back to the shared text with no explanation. The content is
  // an argument all the way down precisely so a retry does not need the fork.
  const pendingRef = useRef(null);
  // Mirrored into state ONLY so the unload guard below can react to it. The
  // ref stays the authority — the retry timer runs outside React's flow.
  const [draftPending, setDraftPending] = useState(false);
  const RETRY_MS = [1500, 5000, 15000];
  // One send at a time, per this tab. Each PUT carries the WHOLE proposed
  // content, so two in flight together are a last-writer-wins race on the
  // person's own change-set: a slow older send landing after a newer one
  // rolls the draft backwards. The debounce and the retry above both make
  // that reachable, so overlapping sends are collapsed rather than raced —
  // a send that arrives while one is in flight records the newer content and
  // is issued once the first settles.
  const inFlightRef = useRef(false);
  const queuedRef = useRef(null);
  // `projectId` is an ARGUMENT, not `project.id` from the closure. A retry
  // fires through sendDraftRef, which always points at the LATEST callback —
  // so after the person switches project, a retry carrying only a path would
  // have PUT one project's draft into another. Losing a draft is bad; filing
  // it against the wrong manuscript is worse.
  const sendDraft = useCallback(async (projectId, path, content, opts = {}) => {
    // An empty string is a legitimate draft ("delete everything in this file")
    // and must not be confused with "there is no draft", which is null. But it
    // is also what a fork that never synced reports, so the editor only calls
    // this when the draft actually DIFFERS from the shared text.
    if (!projectId || typeof path !== 'string' || !path || typeof content !== 'string') return;
    // A beacon send is the page unloading and cannot wait its turn.
    if (inFlightRef.current && !opts.beacon) { queuedRef.current = { projectId, path, content }; return; }
    inFlightRef.current = true;
    try {
      if (opts.beacon) {
        // beforeunload: the page is going away, so an ordinary fetch is
        // cancelled with it. keepalive survives the unload; sendBeacon cannot
        // be used, being POST-only against a route that is a PUT. keepalive
        // has a 64 KiB body ceiling across all in-flight requests, so a draft
        // over that is sent normally instead — the unload may cut it off, but
        // an attempt that might land beats one the browser refuses outright.
        const body = JSON.stringify({ path, content });
        if (new Blob([body]).size <= 60000) {
          await fetch(`/api/projects/${projectId}/suggestion`, {
            method: 'PUT', keepalive: true,
            headers: { 'content-type': 'application/json' }, body,
          });
          return;
        }
      }
      await api(`/api/projects/${projectId}/suggestion`, {
        method: 'PUT', body: { path, content },
      });
    } catch (e) {
      // A quota refusal or a dropped network must not raise a dialog in the
      // middle of typing — but it must not drop the draft either. Hold the
      // text and retry on a backoff; only after the last attempt does the
      // person get told, and by then the text is still here to try again.
      console.error('save draft failed', e);
      const same = pendingRef.current?.path === path && pendingRef.current?.projectId === projectId;
      const attempt = (same ? pendingRef.current.attempt : 0) + 1;
      pendingRef.current = { projectId, path, content, attempt };
      setDraftPending(true);
      // Retrying does not STOP after the backoff table runs out — it slows to
      // the last interval and keeps going for as long as this tab is open.
      // The version that gave up told the person their draft was "still held
      // and will be retried when you next suggest something", and nothing ever
      // read it back: a promise in a dialog that the code did not keep, which
      // is the worst place to make one.
      clearTimeout(retryTimer.current);
      retryTimer.current = setTimeout(() => {
        const q = pendingRef.current;
        if (q) sendDraftRef.current?.(q.projectId, q.path, q.content);
      }, RETRY_MS[Math.min(attempt - 1, RETRY_MS.length - 1)]);
      // Told once, when the quick attempts are done rather than on the first
      // blip, and worded as what is actually true.
      if (attempt === RETRY_MS.length) {
        notify({
          label: 'SOURCE', tone: 'error', title: 'Your suggestion has not been saved yet',
          message: `TexFleet cannot reach the server to record your draft for ${path}. `
            + 'It is held in this tab and is still being retried. Leave this tab open until '
            + 'it saves — closing it now would lose the draft. Nothing has been written to '
            + 'the file, and your coauthors have seen none of it.',
        }).catch(() => {});
      }
      return;
    } finally {
      // Every exit path, the beacon's early return included — a lock released
      // only on the paths someone remembered is a lock that leaks.
      inFlightRef.current = false;
    }
    // Landed. Anything held for this path is now saved.
    if (pendingRef.current?.path === path && pendingRef.current?.projectId === projectId) {
      pendingRef.current = null;
      clearTimeout(retryTimer.current);
      setDraftPending(false);
    }
    const queued = queuedRef.current;
    queuedRef.current = null;
    if (queued) sendDraftRef.current?.(queued.projectId, queued.path, queued.content);
    await loadTracked();
    api(`/api/projects/${project.id}/proposals`).then(setProposals).catch(() => {});
  }, [loadTracked]);

  // The retry timer fires outside React's flow and must reach the CURRENT
  // sendDraft, not the one captured when the failure happened.
  const sendDraftRef = useRef(null);
  sendDraftRef.current = sendDraft;

  // The editor calls this at every point the draft could otherwise be lost:
  // leaving the mode, switching file, unmounting. It passes the path and text
  // it still holds, so none of it depends on what React has already torn down.
  const onDraftFlush = useCallback((path, content, opts) => {
    clearTimeout(saveTimer.current);
    saveTimer.current = null;
    sendDraft(project.id, path, content, opts);
  }, [sendDraft, project.id]);

  // The debounce, which the first version declared and never armed — so a
  // draft was written only when the person clicked EDIT, and a crashed tab or
  // a dropped session lost the whole session while the docs said otherwise.
  const onDraftEdit = useCallback((path, getContent) => {
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => { sendDraft(project.id, path, getContent()); }, SAVE_MS);
  }, [sendDraft, project.id]);

  // The page going away is the one case the editor cannot see coming, and it
  // has two jobs. While the mode is on, flush the live fork. And whenever a
  // draft is HELD after failing to save — which outlives the mode, since the
  // failure usually surfaces on the way out of it — ask the browser to warn,
  // because closing the tab is the one thing that really does destroy it.
  // The previous version registered nothing unless `suggesting` was still
  // true, so the state in which a draft was actually at risk was the one state
  // with no handler at all.
  useEffect(() => {
    if (!suggesting && !draftPending) return;
    const onUnload = (e) => {
      if (suggesting) editorRef.current?.flushDraft?.({ beacon: true });
      if (pendingRef.current) {
        e.preventDefault();
        e.returnValue = '';      // what browsers require to show their own prompt
        return '';
      }
      return undefined;
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [suggesting, draftPending]);

  // A held draft belongs to the project it was typed in. Switching project
  // does not abandon it — the retry carries its own project id — but the
  // timer must survive the switch, so nothing here clears it.
  useEffect(() => () => clearTimeout(retryTimer.current), []);

  const doCompile = async () => {
    setCompiling(true);
    try {
      const res = await api(`/api/projects/${project.id}/compile`, { method: 'POST', body: {} });
      setCompile({ ...res, log_json: null, log: res.log });
      setPdfStamp(Date.now());
    } catch (e) {
      await showError('COMPILE', 'Compile request failed', e);
    } finally {
      setCompiling(false);
    }
  };

  // select=true selects the whole line rather than dropping a caret on it:
  // synctex resolves a PDF point to a LINE (its Column is always -1), so the
  // line is the finest segment the reverse direction can point at.
  const jumpToLine = (view, lineNo, select = false) => {
    const line = view.state.doc.line(Math.max(1, Math.min(lineNo, view.state.doc.lines)));
    view.dispatch({
      selection: select ? EditorSelection.range(line.from, line.to) : EditorSelection.cursor(line.from),
      scrollIntoView: true,
    });
    view.focus();
  };

  const jumpTo = (entry) => {
    // A Markdown project's errors name the generated .tex, which is not a
    // project file — the existing check below looks it up in `files`, does not
    // find it, and silently does nothing, making every compile error a dead
    // end. Route it to the generated view instead.
    //
    // Gated on hasGeneratedSource, because the generated view has the same gate
    // on the render side (`hasGeneratedSource && showGenerated`, below). Without
    // it, a project with no intermediate showing a stale log row that names a
    // `.texfleet` path — one whose root was switched back from .md to .tex or
    // .typ, most plainly — set showGenerated and generatedLine for a view that
    // then refuses to render: a silent no-op leaving hidden state behind, where
    // falling through to the handling below is both harmless and occasionally
    // right. LaTeX and Typst compile the file you are looking at, so their
    // errors name a real project file and take that path.
    if (hasGeneratedSource && entry.file && entry.file.split('/').includes('.texfleet')) {
      setShowGenerated(true);
      // {line, ts}, not a bare number — mirrors `locate`'s {…, ts: Date.now()}
      // below. A bare number bails a re-render (and BuildSource's scroll
      // effect, keyed on this value) when re-clicking the SAME error row
      // after having scrolled away from it, since React sees no change.
      setGeneratedLine({ line: entry.line ?? 1, ts: Date.now() });
      return;
    }
    if (!entry.line) return;
    if (entry.file && entry.file !== openPath && files.some((f) => f.path === entry.file)) {
      pendingJumpRef.current = { line: entry.line, select: !!entry.select };
      setOpenPath(entry.file);
      return;
    }
    if (viewRef.current) jumpToLine(viewRef.current, entry.line, entry.select);
  };

  // PDF -> source. A double-click asks for the line to be SELECTED, not merely
  // reached, so the segment behind the text you clicked shows as a block.
  const jumpToSource = (loc) => jumpTo({ file: loc.file, line: loc.line, select: loc.select });

  // editor cursor -> PDF (SyncTeX forward)
  const locateLine = async (line) => {
    if (!openPath) return;
    try {
      const r = await fetch(
        `/api/projects/${project.id}/synctex/view?file=${encodeURIComponent(openPath)}&line=${line}`
      );
      if (r.ok) {
        const loc = await r.json();
        setLocate({ ...loc, ts: Date.now() });
      }
    } catch (e) {
      console.error('synctex view failed', e);
    }
  };

  const locateInPdf = () => {
    if (!canLocate) return; // also reachable via Alt+L, which a disabled button doesn't stop
    const view = viewRef.current;
    // `view.dom.isConnected` as well as the ref: the ref is cleared on unmount
    // now (Editor.jsx calls onViewReady(null)), and this is the cheap check that
    // does not depend on that contract holding — reading a detached view's
    // selection yields a line number from a document nobody is looking at.
    if (view?.dom?.isConnected && openPath) {
      locateLine(view.state.doc.lineAt(view.state.selection.main.head).number);
    }
  };

  // Both halves have to hold, and they are different questions.
  //
  // hasSourceMap: is there a PDF <-> source mapping at all? A Typst build
  // emits none — typst has no SyncTeX and nothing standing in for one — so
  // every /synctex/* request on a .typ project is a request that cannot be
  // answered, and both the button and Alt+L are dead controls.
  //
  // hasGeneratedSource: does the mapping index a file the author wrote? For a
  // Markdown root the .synctex.gz indexes the .tex pandoc generated, so
  // forward search works from the generated view and nowhere else.
  const canLocate = hasSourceMap && (!hasGeneratedSource || showGenerated);

  // Selecting source highlights the matching box in the PDF. Debounced, and only
  // for real selections: every call spawns the synctex binary, and doing that on
  // each caret move while someone types would be absurd.
  const selectTimer = useRef(null);
  const onEditorSelect = useCallback((sel) => {
    clearTimeout(selectTimer.current);
    if (!canLocate) return;
    if (sel.empty || !compile) return;
    selectTimer.current = setTimeout(() => locateLine(sel.line), 300);
  }, [compile, openPath, project.id, canLocate]);
  useEffect(() => () => clearTimeout(selectTimer.current), []);

  const runAssistant = async (message) => {
    if (assistantBusy) return;
    setAssistantBusy(true);
    setChat((c) => [...c, { type: 'user', text: message }]);
    // Captured now: <Workspace> has no key on the project, so switching projects
    // does not remount it and does not end this call. Without the capture the
    // finally below writes the OLD project's compile status, log and PDF gate
    // into the NEW project's UI.
    const pid = project.id;
    const ac = new AbortController();
    assistantAbort.current = ac;
    try {
      const r = await fetch(`/api/projects/${pid}/assistant`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message }),
        signal: ac.signal,
      });
      if (!r.ok || !r.body) throw new Error(r.statusText || `HTTP ${r.status}`);
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!chunk.startsWith('data: ')) continue;
          const ev = JSON.parse(chunk.slice(6));
          if (ev.type === 'done') continue;
          setChat((c) => [...c, ev]);
        }
      }
    } catch (e) {
      // A deliberate stop is not a failure. Stopping closes the stream the
      // server's own closing message would have travelled on, so the panel has
      // to author that line itself or the user sees a red `error:
      // BodyStreamBuffer was aborted` on a run that may well have written files.
      if (e.name === 'AbortError') {
        setChat((c) => [...c, { type: 'text', text: 'Stopped. Anything already changed is applied and revertible from History.' }]);
      } else {
        // surfaced in the chat log itself — the caller is a form submit handler
        setChat((c) => [...c, { type: 'error', message: e.message }]);
      }
    } finally {
      assistantAbort.current = null;
      setAssistantBusy(false);
      // Only for the project this run belongs to: see the capture above.
      if (pid === projectRef.current) {
        setPdfStamp(Date.now());
        api(`/api/projects/${pid}/compile/latest`).then((c) => {
          if (c.status !== 'none') setCompile(c);
        }).catch((err) => console.error('load latest compile failed', err));
      }
    }
  };

  // Aborting the fetch closes the socket, which is what the server watches.
  const stopAssistant = () => { assistantAbort.current?.abort(); };

  // The action handlers are recreated every render because they close over
  // state, so the key listener reads them through a ref instead of being
  // re-bound each time. This assignment sits BELOW every handler it names —
  // a bare `addComment` here before its const line is a TDZ error at render.
  actionsRef.current = {
    fixBuild: () => { if (!assistantBusy) { setPanel('assistant'); runAssistant('Fix my build.'); } },
    compile: () => { if (!compiling) doCompile(); },
    addComment,   // both guard on an open editor themselves
    locate: locateInPdf,
    theme: toggleTheme,
  };

  // A leading slash with nothing but the name typed yet is a command being
  // named; the first space starts its argument, and there is nothing left to
  // complete. Undefined (not '') distinguishes "not naming a command" from
  // "named nothing yet", which matches every command.
  const slashQuery = /^\/(\S*)$/.exec(chatInput)?.[1];
  const cmdMatches = slashQuery === undefined ? []
    : commands.filter((c) => c.name.toLowerCase().includes(slashQuery.toLowerCase()));
  // No matches means no menu, which is what lets Enter fall through to send.
  const cmdMenuOpen = menuOpen && cmdMatches.length > 0;
  // typing narrows the list under a highlight that may now be past its end
  const cmdIdx = Math.min(menuIdx, cmdMatches.length - 1);

  useEffect(() => {
    if (cmdMenuOpen) menuRef.current?.querySelector('.cmd-row.on')?.scrollIntoView({ block: 'nearest' });
  }, [cmdMenuOpen, cmdIdx]);

  // the trailing space leaves the caret on the argument — and takes the value
  // out of the slash-query shape, so the menu cannot reopen behind it
  const acceptCommand = (cmd) => {
    if (!cmd) return;
    setChatInput(`/${cmd.name} `);
    setMenuOpen(false);
    chatInputRef.current?.focus();
  };

  const onChatKeyDown = (e) => {
    if (e.key === 'Escape' && cmdMenuOpen) { e.preventDefault(); setMenuOpen(false); return; }
    // every other key belongs to the input while the menu is shut or empty —
    // Enter in particular, which must still send the message
    if (!cmdMenuOpen) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setMenuIdx((cmdIdx + 1) % cmdMatches.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setMenuIdx((cmdIdx - 1 + cmdMatches.length) % cmdMatches.length); }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); acceptCommand(cmdMatches[cmdIdx]); }
  };

  const mintToken = async () => {
    // one action, one dialog: name and scopes were two consecutive prompts
    const vals = await askFields({
      label: 'AGENTS & MCP', title: 'Mint an agent token', confirmLabel: 'Mint token',
      message: 'Scopes: read, propose, write, compile, git — propose = edits land as reviewable change-sets; git = may pull and push the git bridge, so grant it only to an agent that should reach the remote. The token is shown once.',
      fields: [
        { name: 'name', label: 'AGENT NAME', defaultValue: 'claude-assistant' },
        { name: 'scopes', label: 'SCOPES', defaultValue: 'read,propose,compile' },
      ],
    });
    if (!vals?.name || !vals.scopes) return;
    try {
      const t = await api(`/api/projects/${project.id}/tokens`, {
        method: 'POST',
        body: { name: vals.name, scopes: vals.scopes.replace(/\s/g, '') },
      });
      setMintedToken(t);
    } catch (e) {
      return await showError('AGENTS & MCP', 'Could not mint the token', e);
    }
    api(`/api/projects/${project.id}/tokens`).then(setTokens).catch(fill(setTokens, 'tokens'));
  };

  const restore = async (id) => {
    let res;
    try {
      res = await api(`/api/projects/${project.id}/restore`, { method: 'POST', body: { snapshot: id } });
    } catch (e) {
      return await showError('HISTORY', 'Could not revert', e);
    }
    setPdfStamp(Date.now());
    // A revert that could not put everything back must say so: the server
    // reports the paths it skipped (a stored asset whose bytes are missing, a
    // path the store no longer accepts), and silently dropping that here would
    // leave "reverted" meaning less than it says.
    if (res?.skipped?.length) {
      await showError('HISTORY', `Reverted ${res.restored} file(s); ${res.skipped.length} could not be restored`,
        new Error(res.skipped.join(', ')));
    }
  };

  // Deleting a file. The server has always allowed this and MCP has always
  // exposed it, so the browser was the only surface of the three that could
  // not — and MCP's own refusal on a proposals-by-default project tells the
  // agent that "a project member can delete the file in the browser", which
  // was a promise nothing kept.
  //
  // The lighter confirm, not the projects panel's typed-name gate: the route
  // snapshots first, so this is revertible, and style.css reserves the danger
  // fill for the one irreversible action in the app.
  const removeFile = async (path) => {
    const isRoot = path === project.root_file;
    const ok = await confirm({
      label: 'FILES',
      title: 'Delete this file?',
      message: `${path}\n\nIt is snapshotted before it goes, so this stays revertible from 06 GIT & HISTORY.`
        + (isRoot
          ? `\n\nThis is the project's ROOT FILE. Compiles will fail with "root file not found" until you pick a new root in 07 AGENTS & MCP.`
          : ''),
      confirmLabel: 'Delete file',
    });
    if (!ok) return;
    try {
      await api(`/api/projects/${project.id}/file?path=${encodeURIComponent(path)}`, { method: 'DELETE' });
    } catch (e) {
      return await showError('FILES', 'Could not delete the file', e);
    }
    // loadFiles already moves openPath off a file that is gone, so a delete of
    // the file on screen lands you on the root rather than on a dead path.
    await loadFiles();
  };

  // Renaming, which is also moving: the new value is a whole path, so
  // `intro.tex` -> `sections/intro.tex` files it into a folder. The server
  // does all of it (rename.js) — snapshot, comment threads, the root pointer —
  // and deliberately does NOT rewrite \input{…} lines that name the old path;
  // the dialog says so rather than letting the next compile be the messenger.
  const renameFile = async (path) => {
    const isRoot = path === project.root_file;
    const to = await ask({
      label: 'FILES', title: 'Rename or move this file', fieldLabel: 'NEW PATH',
      defaultValue: path,
      message: 'Type a new name, or a path with folders to move it. It is snapshotted first, and comments follow the file. '
        + 'References to the old name in your sources (\\input, \\includegraphics, …) are not rewritten.'
        + (isRoot ? '\n\nThis is the ROOT FILE: the project will compile from the new name.' : ''),
      confirmLabel: 'Rename',
    });
    if (!to || to.trim() === path) return;
    let res;
    try {
      res = await api(`/api/projects/${project.id}/file/rename`, { method: 'POST', body: { from: path, to: to.trim() } });
    } catch (e) {
      return await showError('FILES', 'Could not rename the file', e);
    }
    if (res.root_file) onRenamed({ id: project.id, root_file: res.root_file });
    await loadFiles();
    // Follow the file if it was the one on screen. loadFiles alone would land
    // on the root, because the old path is gone from the listing.
    if (openPath === path && res.text) setOpenPath(res.to);
  };

  const addFile = async () => {
    const path = await ask({
      label: 'FILES', title: 'New file', fieldLabel: 'PATH',
      placeholder: 'sections/intro.tex — or code/build.R, Makefile',
      confirmLabel: 'Create file',
    });
    if (!path) return;
    try {
      await api(`/api/projects/${project.id}/file`, { method: 'PUT', body: { path, content: seedFor(path) } });
    } catch (e) {
      return await showError('FILES', 'Could not create the file', e);
    }
    await loadFiles();
    setOpenPath(path);
  };

  // ---- upload ----
  //
  // Files and whole folders, by picker or by drop onto the rail. Everything
  // goes through PUT /api/projects/:id/file with `encoding: 'base64'`, which
  // is why this can send every file the same way: the server decides from the
  // path whether the bytes land in a Y.Doc as text (attributed and revertible
  // like any other write) or on disk as a binary asset. Reimplementing
  // store.js's isTextPath here to make that call in the browser is exactly
  // the drift the encoding flag exists to avoid.
  const [uploading, setUploading] = useState(null); // {done, total} while a batch runs
  const [dropping, setDropping] = useState(false);
  const [uploadMenuOpen, setUploadMenuOpen] = useState(false);
  const filePickRef = useRef(null);
  const dirPickRef = useRef(null);

  // A data URL's payload is base64 with no commas in it, so the first comma is
  // the whole parse. FileReader rather than btoa(String.fromCharCode(...)):
  // the spread form blows the call stack somewhere around a megabyte, which is
  // a small figure.
  const toBase64 = (file) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',', 2)[1] ?? '');
    r.onerror = () => reject(r.error ?? new Error('could not be read'));
    r.readAsDataURL(file);
  });

  // Noise every desktop adds to a folder and nobody wants in a paper. The
  // reserved names (.git, .latexmkrc, .texfleet) are deliberately NOT filtered
  // here: store.js refuses them with a reason, and the report below shows it —
  // a client-side copy of that list would be a second place for it to be wrong.
  const isJunk = (path) => path.split('/').some((seg) => seg === '.DS_Store' || seg === '__MACOSX' || seg === 'Thumbs.db');

  const MAX_UPLOAD_FILES = 2000;

  const uploadAll = async (picked) => {
    const items = picked
      .map(({ path, file }) => ({ path: path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''), file }))
      .filter((it) => it.path && !isJunk(it.path));
    if (!items.length) return;
    if (items.length > MAX_UPLOAD_FILES) {
      return await showError('FILES', 'Too many files at once',
        new Error(`${items.length} files — upload at most ${MAX_UPLOAD_FILES} in one go, or import a zip instead.`));
    }
    // Overwrites are the one thing worth a question. `files` is the display
    // listing, which is all this needs: it hides a build .pdf beside its .tex,
    // and a rebuild would overwrite that anyway.
    const existing = new Set(files.map((f) => f.path));
    const clashes = items.filter((it) => existing.has(it.path));
    if (clashes.length) {
      const ok = await confirm({
        label: 'FILES', title: `Overwrite ${clashes.length} existing file${clashes.length > 1 ? 's' : ''}?`,
        message: `${clashes.slice(0, 8).map((c) => c.path).join('\n')}${clashes.length > 8 ? `\n…and ${clashes.length - 8} more` : ''}\n\nThe current contents are snapshotted before the next compile, so this stays revertible from 06 GIT & HISTORY.`,
        confirmLabel: 'Overwrite',
      });
      if (!ok) return;
    }

    const failed = [];
    setUploading({ done: 0, total: items.length });
    // Sequential on purpose: a folder of figures fired off in parallel is a
    // few dozen simultaneous multi-megabyte bodies into a single-process
    // server that is also serving every live editor session.
    for (let i = 0; i < items.length; i++) {
      const { path, file } = items[i];
      try {
        const content = await toBase64(file);
        await api(`/api/projects/${project.id}/file`, {
          method: 'PUT', body: { path, content, encoding: 'base64' },
        });
      } catch (e) {
        failed.push(`${path} — ${e.message}`);
      }
      setUploading({ done: i + 1, total: items.length });
    }
    setUploading(null);
    await loadFiles();
    const landed = items.length - failed.length;
    if (failed.length) {
      // One report, not one dialog per file: a folder with a .git directory in
      // it produces a refusal for every object inside it.
      await showError('FILES', `${landed} of ${items.length} file${items.length > 1 ? 's' : ''} uploaded`,
        new Error(failed.slice(0, 12).join('\n') + (failed.length > 12 ? `\n…and ${failed.length - 12} more` : '')));
    } else {
      await notify({
        label: 'FILES', title: `Uploaded ${landed} file${landed > 1 ? 's' : ''}`,
        message: items.slice(0, 8).map((it) => it.path).join('\n') + (items.length > 8 ? `\n…and ${items.length - 8} more` : ''),
        tone: 'success',
      });
    }
    // Open a single uploaded text file — the same courtesy addFile does, and
    // the confirmation that it really landed. Never for a batch, which would
    // pick an arbitrary one.
    if (items.length === 1 && !failed.length) {
      const one = items[0].path;
      if ((await api(`/api/projects/${project.id}/files`)).find((f) => f.path === one)?.text) setOpenPath(one);
    }
  };

  const onPicked = async (e) => {
    const list = Array.from(e.target.files ?? []);
    // webkitRelativePath is set by the directory picker and empty for the file
    // one, so a folder keeps its shape and a loose file lands at the root.
    const picked = list.map((file) => ({ path: file.webkitRelativePath || file.name, file }));
    e.target.value = ''; // so picking the same file twice in a row still fires
    await uploadAll(picked);
  };

  // A drop is the only way to get a FOLDER's contents in the browser without
  // the directory picker, and it needs the non-standard-but-universal
  // webkitGetAsEntry walk: DataTransfer.files holds directories as zero-byte
  // entries with no way to read inside them.
  const onDrop = async (e) => {
    e.preventDefault();
    setDropping(false);
    const items = Array.from(e.dataTransfer?.items ?? []);
    const entries = items.map((it) => it.webkitGetAsEntry?.()).filter(Boolean);
    const out = [];
    if (entries.length) {
      const readBatch = (reader) => new Promise((res, rej) => reader.readEntries(res, rej));
      const walk = async (entry, prefix) => {
        if (out.length > MAX_UPLOAD_FILES) return;
        if (entry.isFile) {
          const file = await new Promise((res, rej) => entry.file(res, rej));
          out.push({ path: prefix + entry.name, file });
        } else if (entry.isDirectory) {
          const reader = entry.createReader();
          // readEntries hands back at most ~100 per call and signals the end
          // with an empty batch — a single call silently truncates a folder of
          // 200 figures to the first hundred.
          for (;;) {
            const batch = await readBatch(reader);
            if (!batch.length) break;
            for (const child of batch) await walk(child, `${prefix + entry.name}/`);
          }
        }
      };
      for (const entry of entries) await walk(entry, '');
    } else {
      for (const file of Array.from(e.dataTransfer?.files ?? [])) out.push({ path: file.name, file });
    }
    await uploadAll(out);
  };

  const log = compile?.log ?? (compile?.log_json ? JSON.parse(compile.log_json) : null);
  const errors = log?.entries?.filter((e) => e.severity === 'error') ?? [];
  const warnings = log?.entries?.filter((e) => e.severity !== 'error') ?? [];

  const today = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).toUpperCase();
  // Every status the server can produce has a case here. A new status string
  // otherwise falls straight through and prints raw — which is what `queued` and
  // `abandoned` would have done, and `abandoned` in particular needs to read as
  // "this build is gone", not as a state you might be waiting on.
  const STATUS_TEXT = {
    queued: 'queued — waiting for a free compile slot',
    running: 'compiling…',
    abandoned: 'abandoned — the server restarted while this build was running',
    rate_limited: 'compile quota reached',
  };
  const statusText = compile
    ? (errors.length ? `${errors.length} error${errors.length > 1 ? 's' : ''}`
       : compile.status?.startsWith('success')
         ? `ok · ${compile.duration_ms ?? compile.durationMs} ms`
           + (compile.queue_wait_ms > 250 ? ` (waited ${Math.round(compile.queue_wait_ms / 100) / 10}s)` : '')
         : STATUS_TEXT[compile.status] ?? compile.status)
    : null;
  const toggle = (t) => setPanel(panel === t ? null : t);

  return (
    <div className="app">
      <header>
        <Mark size={20} /><span className="logo">TEXFLEET</span>
        <span className="tagline">AGENT-NATIVE LATEX</span>
        <select name="project" value={project.id} onChange={(e) => onSwitch(projects.find((p) => p.id === e.target.value))}>
          {/* untouched (server-derived: auth.js's isUntouched) marks an import
              never edited inside TexFleet since — a bare " ·" suffix here, not
              the full word: on a 115-project Overleaf migration EVERY entry
              starts out untouched, so a marker that reads on 100% of rows
              distinguishes nothing and just doubles the length of an already-
              long list. Enough to see at a glance; the full "untouched" word
              lives in the finder below, where there's room for it. A
              project's first write clears it (store.js's touchProject), so
              "Shared Paper" — created with a demo file by the e2e suites,
              which touches immediately — never carries it by the time
              anything selects it by label. */}
          {projects.map((p) => <option key={p.id} value={p.id}>{p.untouched ? `${p.name} ·` : p.name}</option>)}
        </select>
        {/* The PROJECTS panel: switch, rename or delete, over the same
            `projects` array in the same order. The native <select> above is
            untouched (still the thing e2e-proposals.mjs / e2e-comments.mjs
            selectOption by label, and e2e-assistant.mjs by value, actually
            drive), so this is purely the surface where a corpus that has run
            past what a plain dropdown can be scanned or typed into becomes
            manageable. Label kept to one word: this sits in an already-tight
            masthead (see the capped select width above, same reason) and the
            longer spelling was 65px of the ~90px that tipped `share` off a
            1400px viewport's right edge. */}
        <button type="button" className="ghost" onClick={() => setProjPanelOpen(true)}
          title="All projects — switch, rename or delete">projects</button>
        <button className="ghost" onClick={onCreate}>+ project</button>
        {/* "import " dropped from all three: repeated on every one of three
            adjacent buttons it said nothing the tooltip doesn't already say,
            and it was part of what pushed `share` off a 1400px masthead once
            the project-finder button (above) joined the row. No e2e suite
            selects these by text (checked), so the label is free to shrink;
            title carries what the shorter label no longer spells out. */}
        <button className="ghost" onClick={onImportZip} title="Import a zip archive">zip</button>
        <button className="ghost" onClick={onImportGit} title="Import from a git URL">git</button>
        <button className="ghost" onClick={onImportOverleaf} title="Import from Overleaf">overleaf</button>
        <button className="ghost" onClick={async () => {
          const email = await ask({
            label: 'SHARE', title: 'Share this project', fieldLabel: 'EMAIL',
            message: 'The email of a registered TexFleet user.',
            placeholder: 'name@example.org', confirmLabel: 'Share',
          });
          if (!email) return;
          try {
            const j = await api(`/api/projects/${project.id}/share`, { method: 'POST', body: { email } });
            await notify({ label: 'SHARE', title: 'Shared', message: `${project.name} is now shared with ${j.user.name}.`, tone: 'success' });
          } catch (e) {
            return await showError('SHARE', 'Could not share the project', e);
          }
          api(`/api/projects/${project.id}/members`).then(setMembers).catch(fill(setMembers, 'members'));
        }}>share</button>
        <div className="spacer" />
        {/* which panes are shown. Numbered to match the zone headings, so the
            control names the thing it acts on rather than describing it. */}
        <div className="segmented viewswitch" role="group" aria-label="Visible panes">
          {[['both', '01·02', 'Source and PDF (Alt+0)'],
            ['src', '01', 'Source only (Alt+1)'],
            ['pdf', '02', 'PDF only (Alt+2)']].map(([id, glyph, tip]) => (
            <button key={id} className={view === id ? 'on' : ''} onClick={() => setView(id)}
              title={tip} aria-pressed={view === id}>{glyph}</button>
          ))}
        </div>
        {statusText && <span className={`status ${errors.length ? 'bad' : ''}`}>{statusText}</span>}
        <button className="primary" onClick={doCompile} disabled={compiling} title={hint('compile')}>
          {compiling ? 'Compiling…' : 'Compile'}
        </button>
        <button className="ghost" onClick={() => onDocs()} title="Documentation (Alt+/)">docs</button>
        <button className="ghost" onClick={toggleTheme}
          title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode (${hint('theme')})`}>
          {theme === 'dark' ? 'light' : 'dark'}</button>
        <div className="user-box">
          <button className="ghost" title={`${user.email} — account settings`}
            onClick={onAccount}><b>{user.name}</b></button>
          <button className="ghost" onClick={async () => {
            await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
            onLogout();
          }}>log out</button>
        </div>
      </header>

      <div className="main" ref={mainRef} data-view={view} data-rail={rail} style={{
        '--rail-w': railOpen ? `${layout.rail}px` : `${RAIL_FOLDED}px`,
        '--split': layout.split ? `${layout.split}px` : '1fr',
      }}>
        <div className="spine">
          <div className="spine-text">{project.name.toUpperCase()} — {today}</div>
          <div className="spine-dot" />
        </div>

        <aside className={`files ${dropping ? 'dropping' : ''}`}
          onDragOver={(e) => {
            // Only a drag carrying FILES — dragging a text selection out of the
            // editor must not arm the rail. dropEffect has to be set on every
            // dragover or the browser reverts to 'none' and the drop is refused.
            if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            if (!dropping) setDropping(true);
          }}
          onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDropping(false); }}
          onDrop={onDrop}>
          {railOpen ? (<>
          <div className="aside-head">
            <span className="mono-label">00 / FILES</span>
            {/* + and ↑ act on the list, so they sit with the label; the fold
                acts on the column, so it goes to the column's own edge */}
            <button onClick={addFile} title="New file" aria-label="New file">+</button>
            <button onClick={() => setUploadMenuOpen((o) => !o)} disabled={!!uploading}
              title="Upload files or a folder — or drop them on this rail"
              aria-label="Upload files or a folder" aria-expanded={uploadMenuOpen}>↑</button>
            <div className="spacer" />
            <button className="rail-fold" onClick={() => setRail('closed')}
              title="Fold the file rail (Alt+B, or ⌘/Ctrl+B)" aria-label="Fold the file rail">«</button>
          </div>
          {/* Two pickers, because the browser has no single control that offers
              both: `webkitdirectory` REPLACES multi-file selection rather than
              adding to it, so the choice has to be made before the OS dialog
              opens. Hidden inputs driven by the two rows below — an <input
              type=file> cannot be styled into this design system. */}
          <input ref={filePickRef} type="file" multiple style={{ display: 'none' }} onChange={onPicked} />
          <input ref={dirPickRef} type="file" webkitdirectory="" directory="" style={{ display: 'none' }} onChange={onPicked} />
          {uploadMenuOpen && (
            <div className="upload-menu">
              <button onClick={() => { setUploadMenuOpen(false); filePickRef.current?.click(); }}>files…</button>
              <button onClick={() => { setUploadMenuOpen(false); dirPickRef.current?.click(); }}>folder…</button>
            </div>
          )}
          {uploading && (
            <div className="upload-status mono-label" role="status">
              UPLOADING {uploading.done}/{uploading.total}
            </div>
          )}
          {treeRows.map(({ node, depth }) => {
            // Every row shows only its OWN path segment — the indentation
            // already says which directory it's in — and, wherever it can
            // overflow, splits into a growing head (CSS-ellipsized) and a
            // fixed tail so a long name truncates in the MIDDLE, keeping the
            // extension and the usually-distinguishing end characters
            // legible instead of the ambiguous common prefix every sibling
            // shares. `tree.hasDirs` false (no subdirectory anywhere in this
            // project, 38 of 112 on the corpus this was measured against)
            // means no row here is ever a 'dir' node and depth is always 0,
            // so this reduces exactly to the flat list of before — no
            // disclosure gutter, no indentation, no folder rows.
            const indent = { paddingLeft: `${20 + depth * 14}px` };
            if (node.type === 'dir') {
              const open = treeExpanded.has(node.path);
              return (
                <div key={node.path} className="file dir" style={indent} title={node.path}
                  role="button" aria-expanded={open}
                  onClick={() => toggleDir(node.path)}>
                  <span className="tree-gutter">{open ? '▾' : '▸'}</span>
                  <span className="file-path"><TreeName name={node.name} /></span>
                  <span className="tree-count">({node.fileCount})</span>
                </div>
              );
            }
            const tag = node.file.text ? fileTag(node.path) : null;
            return (
              <div key={node.path} title={node.path}
                ref={node.path === openPath ? activeRowRef : null}
                className={`file ${node.path === openPath ? 'active' : ''} ${node.file.text ? '' : 'binary'}`}
                style={indent}
                onClick={() => node.file.text && setOpenPath(node.path)}>
                {tree.hasDirs && <span className="tree-gutter" />}
                <span className="file-path"><TreeName name={node.name} /></span>
                {tag && <span className="file-tag">{tag}</span>}
                <button type="button" className="file-rename" title="Rename or move"
                  aria-label={`Rename ${node.path}`}
                  onClick={(e) => { e.stopPropagation(); renameFile(node.path); }}>✎</button>
                <button type="button" className="file-del" title="Delete"
                  aria-label={`Delete ${node.path}`}
                  onClick={(e) => { e.stopPropagation(); removeFile(node.path); }}>×</button>
              </div>
            );
          })}
          <div style={{ flex: 1 }} />
          <div className="members">
            <div className="mono-label">ON THIS DOC</div>
            {members.map((m) => (
              <div key={m.id} className={`member ${m.id === user.id ? '' : 'remote'}`}>
                <b>{m.name}</b>
                {/* Ownership was permanent: `share` adds editors and nothing
                    could promote one, so a project whose owner left could never
                    again be shared, have a member removed, or be deleted.
                    Owner-only, and the server refuses to demote the last one. */}
                {isOwner && m.role !== 'owner' ? (
                  <button className="member-role" title={`Make ${m.name} an owner of this project`}
                    onClick={async () => {
                      if (!await confirm({
                        label: 'FILES', title: `Make ${m.name} an owner?`,
                        message: 'Owners can share this project, remove members, and delete it.',
                        confirmLabel: 'Make owner',
                      })) return;
                      try {
                        await api(`/api/projects/${project.id}/members/${m.id}`, { method: 'PATCH', body: { role: 'owner' } });
                        setMembers(await api(`/api/projects/${project.id}/members`));
                      } catch (e) { await showError('FILES', 'Could not change the role', e); }
                    }}>{m.role}</button>
                ) : <span>{m.role}</span>}
              </div>
            ))}
            <div className="member"><b>assistant</b><span>agent</span></div>
          </div>
          </>) : (
            // Folded, the rail becomes a second vertical strip — the same device
            // the meta spine already uses, so it still reads as part of the grid.
            <button className="rail-folded" onClick={() => setRail('open')}
              title="Show the file rail (Alt+B, or ⌘/Ctrl+B)" aria-label="Show the file rail">
              <span className="rail-folded-text">00 / FILES · {files.length}</span>
            </button>
          )}
        </aside>
        {/* sits on the grid, not inside the rail: the rail scrolls and would clip it */}
        {railOpen && (
          <Splitter axis="x" label="Files rail width"
            onMove={dragRail} onReset={() => resetLayout('rail')} />
        )}

        <section className="zone src">
          <div className="zone-head">
            <span className="zone-num">01</span>
            <span className="zone-name">SOURCE</span>
            <span className="zone-meta">{openPath ?? '—'}</span>
            <div className="spacer" />
            {threads.filter((t) => t.status === 'open' && t.file === openPath).length > 0 && (
              <button className="zone-act comment-count" onClick={() => setPanel('comments')}>
                ● {threads.filter((t) => t.status === 'open' && t.file === openPath).length}
              </button>
            )}
            <button className="zone-act" onClick={addComment} title={`Comment on the selection or current line (${hint('addComment')})`}>+ comment</button>
            {/* A MODE, so the pick-one control the conventions require — the
                same shape the masthead's pane switch and the agents panel's
                write mode use. It replaces the one-shot "suggest a
                replacement" button that proved this route: two controls whose
                names differ by a capital letter, driving one route, is the
                opposite of the small control vocabulary this UI keeps. */}
            <div className="segmented" role="group" aria-label="Editing mode">
              <button className={suggesting ? '' : 'on'} aria-pressed={!suggesting}
                onClick={() => suggesting && setSuggesting(false)}
                title="Type into the file itself — every keystroke reaches your coauthors">Edit</button>
              <button className={suggesting ? 'on' : ''} aria-pressed={suggesting}
                disabled={!openPath || lossyOpen || !editorReady}
                onClick={() => !suggesting && setSuggesting(true)}
                title={lossyOpen
                  ? 'This file is not valid UTF-8, so a suggestion against it cannot be recorded'
                  : !editorReady
                    ? 'Waiting for this file to load'
                    : 'Type into a private draft — it lands in your change-set for a coauthor to review. '
                      + 'Other people\u2019s pending suggestions are hidden while you draft.'}>Suggest</button>
            </div>
            {hasGeneratedSource && (
              <button className="zone-act" onClick={() => setShowGenerated((v) => !v)}
                title="The LaTeX pandoc generates from your Markdown — where compile errors point">
                {showGenerated ? '← markdown' : 'generated .tex →'}
              </button>
            )}
            <button className="zone-act" onClick={locateInPdf} disabled={!canLocate}
              title={canLocate ? `SyncTeX: show the current line in the PDF (${hint('locate')})`
                : hasSourceMap
                  ? 'SyncTeX maps the generated .tex, not the Markdown — switch to the generated view first'
                  : 'A Typst build carries no PDF ↔ source map — there is no SyncTeX to follow'}>
              locate in PDF ↗
            </button>
          </div>
          <div className="editor-pane">
            {hasGeneratedSource && showGenerated
              ? <BuildSource projectId={project.id} stamp={pdfStamp} line={generatedLine}
                  onClose={() => setShowGenerated(false)} />
              : (openPath
              ? <Editor key={project.id + '/' + openPath} projectId={project.id} path={openPath}
                  ref={editorRef}
                  userName={user.name}
                  comments={threads.filter((t) => t.status === 'open' && t.file === openPath)}
                  onCommentClick={() => setPanel('comments')}
                  // every open change-set's hunks on this file, located in the
                  // text as it is now — decoration only, never document content
                  // While drafting, the document CodeMirror shows is the FORK
                  // — shared text plus unsent draft — while these offsets were
                  // resolved against the server's copy, so every hunk is stale
                  // by the length of the draft, this reader's and everyone
                  // else's alike. Re-locating against the fork would put the
                  // renderer/applier position contract behind a document the
                  // applier never sees, which is the one failure this feature
                  // cannot have. So they are hidden: leave suggest mode to
                  // review what others have suggested.
                  tracked={suggesting ? NO_TRACKED : tracked}
                  suggest={suggesting}
                  // Only this reader's OWN change-set seeds the fork. Seeding
                  // it with someone else's suggestions would put their text
                  // into the draft that gets saved under this reader's name.
                  // Matched on the ACCOUNT ID, never the display name. Two
                  // accounts may share a name — that is the hole `author_key`
                  // exists to close, and #TC3 pins it server-side — and on the
                  // name a namesake's suggestions were seeded into this
                  // reader's fork and then filed back under their name. Rows
                  // predating the column carry a null key and are simply not
                  // this reader's for seeding purposes, which fails safe.
                  draftHunks={tracked.filter((h) => h.authorKey === `user:${user.id}`)}
                  // ...and END the mode if it is already on. Disabling the
                  // button only stops it being ENTERED; a 4415 that lands
                  // mid-draft (a git pull writing latin-1 bytes, a refused
                  // reconnect) otherwise left the person typing into a fork
                  // whose every save the route refuses.
                  onEncodingRefused={() => { setLossyOpen(true); setSuggesting(false); }}
                  onSynced={() => setEditorReady(true)}
                  // The editor hands the draft up with its own path and text,
                  // because a file change REMOUNTS it and App's own cleanup
                  // would read the next file's editor.
                  onDraftFlush={onDraftFlush}
                  onDraftEdit={onDraftEdit}
                  onTrackedClick={(key, at) => setCardAt({ key, ...at })}
                  onSelect={onEditorSelect}
                  // flips the untouched notice off (AGENTS panel) the instant
                  // a genuine local edit happens — see Editor.jsx and
                  // showUntouchedNotice above for why this fires only for a
                  // real keystroke, not the file's own initial sync-in.
                  onDocChanged={() => setEditedSinceOpen(true)}
                  // the server tombstoned this file (deleted here, or by a git
                  // pull): re-list so the tab closes instead of hanging on a doc
                  // nothing will ever flush again
                  onGone={() => loadFiles()}
                  onViewReady={(v) => {
                    // null arrives when the Editor unmounts. Without it App kept
                    // the destroyed view — Editor.jsx clears its OWN ref, not
                    // this one — and read a frozen selection off it: toggling to
                    // the Markdown generated view then sent `locate in PDF` a
                    // line from a document that is no longer on screen, which
                    // SyncTeX can only 404 on.
                    viewRef.current = v;
                    if (pendingJumpRef.current) {
                      const l = pendingJumpRef.current;
                      pendingJumpRef.current = null;
                      setTimeout(() => jumpToLine(v, l.line, l.select), 300);
                    }
                  }} />
              : <div className="empty">no file open</div>)}
          </div>
          {/* The tracked-change card: who suggested this, how old their
              change-set is, what it would replace, and the two decisions.
              Fixed to the click point rather than laid out in the zone — it
              belongs beside the change, and the editor pane scrolls.

              RECORDED DEVIATION from the track-changes design ("Inline
              rendering"): it put author identity in a GUTTER MARKER as well
              as in this card, and only the card shipped. Deliberate, and the
              reason is the design's own rule — one accent, not a per-author
              palette. A gutter marker that cannot use colour to say who has
              to say it in glyphs, and the gutter already carries the comment
              anchor's marker, so a second one competes with it for the same
              few pixels on every line of a file under review. The card is
              one click away and can name the person in words. Reopen it if
              readers report they cannot see WHERE a change-set's hunks are
              without hunting for underlines. */}
          {card && (
            /* Clamped into the viewport rather than placed at the click and
               hoped for: a change at the right-hand end of a long line, or on
               the last visible row, would otherwise open a card half off the
               screen with its own actions unreachable. CARD_W/CARD_H match the
               max-width and max-height style.css gives it, so the clamp is
               against a real bound and not a guess. */
            <div className="tc-card" role="dialog" aria-label="Suggested change"
              style={{
                top: Math.round(Math.max(8, Math.min(cardAt.y + 10, window.innerHeight - CARD_H - 8))),
                left: Math.round(Math.max(8, Math.min(cardAt.x, window.innerWidth - CARD_W - 8))),
              }}>
              <div className="tc-who">{card.author ?? 'someone'} · {ageOf(card.since)}</div>
              {card.removed && <div className="tc-quote del">{card.removed.trimEnd()}</div>}
              {card.inserted && <div className="tc-quote ins">{card.inserted.trimEnd()}</div>}
              <div className="tc-actions">
                <button onClick={() => decideHunk(card, 'accept')}>Accept</button>
                <button onClick={() => decideHunk(card, 'reject')}>Reject</button>
                <button onClick={() => setCardAt(null)}>Close</button>
              </div>
            </div>
          )}
        </section>

        <section className="zone">
          {view === 'both' && (
            <Splitter axis="x" label="Source / output split"
              onMove={dragSplit} onReset={() => resetLayout('split')} />
          )}
          <div className="zone-head">
            <span className="zone-num">02</span>
            <span className="zone-name">OUTPUT</span>
            <span className="zone-meta">{statusText ?? 'not compiled'}</span>
            <div className="spacer" />
            {/* The pane shows page IMAGES, so without this the compiled PDF
                could be looked at and never taken away. Same positive test as
                the viewer below: latest.pdf after a failed build is a PREVIOUS
                build, and a download beside "compile failed" would hand that
                over as if it were this one. A plain same-origin link — the
                route is the one the server has always had — with `download`
                supplying the name, so no bytes pass through script. */}
            {compile?.status?.startsWith('success') && (
              <a className="zone-act pdf-download" href={`/api/projects/${project.id}/pdf?t=${pdfStamp}`}
                download={pdfFileName(project.name)} title="Download the compiled PDF">↓ pdf</a>
            )}
          </div>
          <div className="pdf-body">
            {/* A POSITIVE test, not `!== 'failed'`. Anything that is not a
                success — queued, running, abandoned, rate_limited — would
                otherwise render latest.pdf, which is a PREVIOUS build, beside a
                status line saying this one has not finished. */}
            {compile?.status?.startsWith('success') ? (
              <PdfView projectId={project.id} stamp={pdfStamp}
                onJumpToSource={jumpToSource} locate={locate} sourceMap={hasSourceMap} />
            ) : (
              <div className="empty">
                {compile?.status === 'failed' ? 'compile failed — see log'
                  : compile?.status === 'abandoned' ? 'that build was abandoned when the server restarted — compile again'
                    : compile ? (STATUS_TEXT[compile.status] ?? 'compile to see the PDF')
                      : 'compile to see the PDF'}
              </div>
            )}
          </div>
        </section>

        {review && (
          // keyed: switching proposals must remount, or the decisions map from
          // the previous one is POSTed and mass-rejects this one's hunks
          <ProposalReview key={review.id} projectId={project.id} proposal={review}
            onClose={() => setReview(null)}
            onReload={() => openReview(review.id)}
            onResolved={() => {
              api(`/api/projects/${project.id}/proposals`).then(setProposals).catch(fill(setProposals, 'proposals'));
              loadFiles();
            }} />
        )}
      </div>

      <footer ref={footerRef} style={{ '--panel-h': `${layout.panel}px` }}>
        {panel && (
          <Splitter axis="y" label="Panel height"
            onMove={dragPanel} onReset={() => resetLayout('panel')} />
        )}
        {panel === 'log' && (
          <div className="panel" tabIndex={-1}>
            <div className="log">
              {!log && <span className="dim">no compile yet</span>}
              {errors.map((e, i) => (
                <div key={i} className="entry error" onClick={() => jumpTo(e)}>
                  <span className="loc">{e.file ?? '?'}:{e.line ?? '?'}</span> {e.message}
                </div>
              ))}
              {warnings.map((e, i) => (
                <div key={i} className={`entry ${e.severity}`} onClick={() => jumpTo(e)}>
                  <span className="loc">{e.file ?? ''}{e.line ? ':' + e.line : ''}</span> {e.message}
                </div>
              ))}
              {log && !log.entries.length && <span className="dim">clean compile — no issues</span>}
            </div>
          </div>
        )}
        {panel === 'assistant' && (
          // chat-panel: the command menu opens upward out of this box, so the
          // panel may not clip — .chat-log does its own scrolling anyway
          <div className="panel chat-panel" tabIndex={-1}>
            <div className="chat">
              <div className="chat-log">
                {!chat.length && <span className="dim">Ask the assistant to edit, review, or fix this project — or hit FIX MY BUILD. Its edits appear live in the editor, attributed and revertible in History.{commands.length ? ' Type / for a defined procedure.' : ''}</span>}
                {chat.map((ev, i) =>
                  ev.type === 'user' ? <div key={i} className="msg user"><b>you</b> {ev.text}</div>
                  : ev.type === 'text' ? <div key={i} className="msg agent"><b>assistant</b> {ev.text}</div>
                  : ev.type === 'tool' ? <div key={i} className="msg tool">→ {ev.name} {JSON.stringify(ev.input)}</div>
                  : ev.type === 'tool_result' ? <div key={i} className="msg tool">← {ev.name}: {ev.brief}</div>
                  : ev.type === 'error' ? <div key={i} className="msg error">error: {ev.message}</div>
                  // the cause of the tool calls that follow: without it a
                  // procedure reads as the assistant acting unprompted
                  : ev.type === 'command' ? <div key={i} className="msg command"><b>ran</b><code>/{ev.name}</code></div>
                  : null
                )}
                {assistantBusy && (
                  <div className="msg tool">
                    working…
                    {/* A row-level secondary action, so underlined text rather
                        than a hairline box — a box in this system means an
                        ACTION button, and this sits inside the transcript.
                        Until now there was no way to stop a run at all: the
                        panel's only control was disabled for its whole
                        duration, and closing the panel did not stop it either
                        (measured — the run continued for six more paid model
                        turns with nobody listening). */}
                    <button type="button" className="chat-stop" onClick={stopAssistant}>stop</button>
                  </div>
                )}
              </div>
              <form className="chat-input" onSubmit={(e) => { e.preventDefault(); if (chatInput.trim()) { runAssistant(chatInput.trim()); setChatInput(''); setMenuOpen(false); } }}>
                {cmdMenuOpen && (
                  <div className="cmd-menu" ref={menuRef} id="cmd-menu" role="listbox" aria-label="Commands">
                    <div className="cmd-menu-head mono-label">COMMANDS</div>
                    {cmdMatches.map((c, i) => (
                      // mousedown, not click: click fires after the input has
                      // already lost focus, and the caret must stay in the field
                      <div key={c.name} id={`cmd-opt-${i}`} role="option" aria-selected={i === cmdIdx}
                        className={`cmd-row ${i === cmdIdx ? 'on' : ''}`}
                        onMouseDown={(e) => { e.preventDefault(); acceptCommand(c); }}
                        onMouseEnter={() => setMenuIdx(i)}>
                        <span className="cmd-name">/{c.name}</span>
                        <span className="cmd-summary">{c.summary}</span>
                        <span className="cmd-usage">{c.usage}</span>
                      </div>
                    ))}
                  </div>
                )}
                <input ref={chatInputRef} value={chatInput}
                  onChange={(e) => { setChatInput(e.target.value); setMenuOpen(true); setMenuIdx(0); }}
                  onKeyDown={onChatKeyDown}
                  role="combobox" aria-expanded={cmdMenuOpen} aria-controls={cmdMenuOpen ? 'cmd-menu' : undefined}
                  aria-autocomplete="list" aria-activedescendant={cmdMenuOpen ? `cmd-opt-${cmdIdx}` : undefined}
                  placeholder="e.g. tighten section 2 · /check_grammar · fix my build" disabled={assistantBusy} />
                <button type="submit" disabled={assistantBusy}>Send</button>
              </form>
            </div>
          </div>
        )}
        {panel === 'agents' && (
          // agents-panel keeps .panel's own overflow-y:auto, unlike chat-panel
          // above: the ROOT FILE menu escapes this box with `position: fixed`
          // (see rootMenuStyle) rather than by asking the panel not to clip.
          // The panel therefore scrolls when its content does not fit, which
          // is what stops `Mint agent token` being painted under the tabs.
          <div className="panel agents-panel" tabIndex={-1}>
            {/* Four labelled groups, each control sitting with the thing it acts
                on. Mint used to head the panel while the tokens it creates were
                listed in a column at the foot — same subject, opposite ends —
                and that first row was the only group without a heading. */}
            <div className="agents">
              {/* one-line groups label inline, list groups label above: both are
                  labelled, and inline keeps two lines out of a short panel */}
              <div className="row">
                <span className="subhead" style={{ marginBottom: 0 }}>MCP ENDPOINT</span>
                <span className="dim"><code>{location.origin}/mcp</code> · Authorization: Bearer &lt;token&gt;</span>
              </div>
              <div className="row root-menu">
                <span className="subhead" style={{ marginBottom: 0 }}>ROOT FILE</span>
                <button ref={rootBtnRef} onClick={() => setRootMenuOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={rootMenuOpen}>
                  {project.root_file}
                </button>
                {/* The full rule — which extensions compile, and that a .md is
                    converted first — is one keystroke away in docs (Alt+/), and
                    it does not change. What belongs on the row is what the
                    control does. */}
                <span className="dim">what Compile builds</span>
                {rootMenuOpen && (
                  <div className="cmd-menu" role="listbox" aria-label="Root file" style={rootMenuStyle}>
                    <div className="cmd-menu-head mono-label">ROOT FILE</div>
                    <input className="cmd-filter" value={rootFilter} onChange={(e) => setRootFilter(e.target.value)}
                      placeholder="filter files…" autoFocus />
                    <div className="cmd-menu-list">
                      {/* .tex, .md and .typ are the three compilable roots (and only names a
                          shell does not act on — isRootName) — this list must
                          stay in step with isSelectableRoot in server/src/docformat.js, which
                          is what actually accepts or refuses the PATCH this menu sends; an
                          extension offered here and refused there is a control that only fails
                          after you use it. .rmd/.qmd are deliberately absent: they are editable
                          here, but knitting them means running the project's R, which nothing
                          in TexFleet does — the server refuses them too. */}
                      {(() => {
                        const rootCandidates = files.filter((f) =>
                          hasRootExtension(f.path) && f.path.toLowerCase().includes(rootFilter.toLowerCase()));
                        return (
                          <>
                            {rootCandidates.length === 0 && (
                              <div className="cmd-row"><span className="cmd-summary">no matching .tex, .md or .typ files</span></div>
                            )}
                            {rootCandidates.map((f) => (isRootName(f.path) ? (
                              // mousedown, not click: same reason as the slash-command
                              // menu — keep the toggle button focused through the pick
                              <div key={f.path} role="option" aria-selected={f.path === project.root_file}
                                className={`cmd-row ${f.path === project.root_file ? 'on' : ''}`}
                                onMouseDown={(e) => { e.preventDefault(); chooseRootFile(f.path); }}>
                                <span className="cmd-name">{f.path}</span>
                              </div>
                            ) : (
                              <div key={f.path} role="option" aria-selected={false} aria-disabled="true" className="cmd-row"
                                onMouseDown={(e) => e.preventDefault()}>
                                <span className="cmd-name">{f.path}</span>
                                <span className="cmd-summary">rename first — a root may use only letters, digits, spaces and . _ - +, with no space at the start or end of a name or before its extension</span>
                              </div>
                            )))}
                          </>
                        );
                      })()}
                    </div>
                  </div>
                )}
              </div>
              {project.root_file_candidates != null && project.root_file_candidates !== 1 && (
                <p className="root-guess">
                  {project.root_file_candidates === 0
                    ? 'no root document was identified automatically at import — check this is the file you compile'
                    : `picked from ${project.root_file_candidates} possible root files — check this is the one you compile`}
                </p>
              )}
              {/* showUntouchedNotice: imported_from is an Overleaf id AND the
                  server-derived untouched (updated_at NULL or predating
                  created_at — auth.js's isUntouched) is still true AND this
                  browser hasn't itself made a real edit yet (editedSinceOpen).
                  Quiet on purpose — this is provenance, not a warning like
                  root-guess above, so no red rule or fill. */}
              {showUntouchedNotice && (
                <p className="dim" style={{ margin: '0 0 10px' }}>
                  imported from Overleaf, not edited here yet
                </p>
              )}
              <div className="row">
                <span className="subhead" style={{ marginBottom: 0 }}>AGENT WRITES</span>
                {/* One setting with two values, so one box with two segments —
                    the same control the masthead uses to pick panes. As two
                    separate action buttons it read as two things you could do,
                    and at .row > button's weight it was the heaviest element in
                    a panel where it is not the primary action. */}
                <div className="segmented" role="group" aria-label="Agent write mode">
                  <button className={proposalsDefault ? '' : 'on'} aria-pressed={!proposalsDefault}
                    onClick={() => proposalsDefault && toggleProposalsDefault()}>Direct</button>
                  <button className={proposalsDefault ? 'on' : ''} aria-pressed={proposalsDefault}
                    onClick={() => !proposalsDefault && toggleProposalsDefault()}>Proposals</button>
                </div>
                {/* Kept, unlike the ROOT FILE tail above: this is not static
                    help but a readout of which of the two buttons is live, and
                    the consequence differs enough between them to be worth a
                    line. Trimmed to that difference. */}
                <span className="dim">{proposalsDefault
                  ? 'every agent write lands as a reviewable proposal'
                  : 'agent writes land directly — attributed, revertible'}</span>
              </div>
              <div className="cols">
                <div>
                  <div className="subhead">TOKENS</div>
                  <div className="row">
                    <button onClick={mintToken} data-autofocus>Mint agent token</button>
                  </div>
                  {mintedToken && (
                    <div className="minted">
                      token for <b>{mintedToken.name}</b> (copy now, shown once): <code>{mintedToken.token}</code>
                    </div>
                  )}
                  {tokens.length === 0
                    ? <div className="empty-col">none yet — mint one to connect an MCP client</div>
                    : tokens.map((t) => (
                      <div key={t.id} className="dim tok-row">
                        <span>
                          {t.name} · [{t.scopes}] · last used {t.last_used_at ?? 'never'}
                          {' · minted by '}{t.minted_by ?? 'unknown'}
                          {t.expires_at ? ` · expires ${t.expires_at.split(' ')[0]}` : ' · no expiry'}
                          {t.suspended && <span className="tok-suspended"> · SUSPENDED</span>}
                          {t.expired && <span className="tok-suspended"> · EXPIRED</span>}
                        </span>
                        {/* A token could be minted here and never revoked here:
                            the route existed, the control did not, so the only
                            way to withdraw an agent's access was curl. Row-level
                            secondary action, so underlined text. */}
                        {/* Rotation, not re-minting: a new secret on the SAME
                            row, so the name, the rate-limit bucket and any
                            proposal this agent has open all survive. It is what
                            makes an expiry something you can live with. */}
                        <button className="tok-revoke" title={`Give ${t.name} a new secret, keeping its name and any open proposal`}
                          onClick={async () => {
                            if (!await confirm({
                              label: 'AGENTS & MCP', title: `Rotate "${t.name}"?`,
                              message: "The current secret stops working immediately and you will need to paste the new one into the agent's config.",
                              confirmLabel: 'Rotate',
                            })) return;
                            try {
                              const r = await api(`/api/tokens/${t.id}/rotate`, { method: 'POST', body: {} });
                              setMintedToken(r);
                              setTokens(await api(`/api/projects/${project.id}/tokens`));
                            } catch (e) { await showError('AGENTS & MCP', 'Could not rotate the token', e); }
                          }}>rotate</button>
                        <button className="tok-revoke" title={`Revoke ${t.name} — it stops working immediately`}
                          onClick={async () => {
                            if (!await confirm({
                              label: 'AGENTS & MCP', title: `Revoke "${t.name}"?`,
                              message: 'Any agent using it stops working immediately, and the token cannot be restored.',
                              confirmLabel: 'Revoke',
                            })) return;
                            try {
                              await api(`/api/tokens/${t.id}`, { method: 'DELETE' });
                              setTokens(await api(`/api/projects/${project.id}/tokens`));
                            } catch (e) { await showError('AGENTS & MCP', 'Could not revoke the token', e); }
                          }}>revoke</button>
                      </div>
                    ))}
                </div>
                <div>
                  <div className="subhead">ACTIVITY — ALL PRINCIPALS</div>
                  {/* Printed only where it CHANGES. Every row used to carry its
                      principal in a bordered chip and its full date, so one
                      agent doing nine things in a minute produced nine
                      identical red boxes and nine copies of the same date —
                      the loudest thing in the panel, saying nothing. A streak
                      is one heading now, and the rows beneath it carry the
                      part that actually differs: what happened, and at what
                      time. */}
                  {(() => {
                    let lastWho = null, lastDay = null;
                    return auditRows.map((r, i) => {
                      // ts is 'YYYY-MM-DD HH:MM:SS' from the server; splitting
                      // rather than parsing keeps it in the instance's own
                      // clock, which is what every other timestamp here shows.
                      const [day, time] = String(r.ts ?? '').split(' ');
                      const newDay = day !== lastDay;
                      const newWho = r.principal !== lastWho || newDay;
                      lastDay = day; lastWho = r.principal;
                      return (
                        <Fragment key={i}>
                          {newDay && day && <div className="act-day mono-label">{day}</div>}
                          {newWho && (
                            <div className={`act-who${r.principal.startsWith('agent') ? ' agent' : ''}`}>
                              {r.principal}
                            </div>
                          )}
                          <div className="act-row dim">
                            {r.action} {r.detail}{time && <span className="ts">{time}</span>}
                          </div>
                        </Fragment>
                      );
                    });
                  })()}
                  {auditMore && (
                    <button className="act-more" onClick={async () => {
                      // Cursor, not offset: rows are only ever appended, so
                      // "older than the oldest I hold" cannot skip or repeat a
                      // row the way an offset does when the log grows mid-read.
                      const before = auditRows[auditRows.length - 1]?.id;
                      if (before === undefined) return setAuditMore(false);
                      try {
                        const older = await api(`/api/projects/${project.id}/audit?limit=${AUDIT_PAGE}&before=${before}`);
                        setAuditRows((rows) => [...rows, ...older]);
                        setAuditMore(older.length === AUDIT_PAGE);
                      } catch { setAuditMore(false); }
                    }}>load older</button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
        {panel === 'proposals' && (
          <div className="panel" tabIndex={-1}>
            {!proposals.length && <span className="dim">no proposals yet — agents with the `propose` scope (or the assistant, when asked to propose) submit change-sets here for hunk-by-hunk review</span>}
            {proposals.map((p) => (
              <div key={p.id} className="prop-row">
                <span className={`prop-status ${p.status}`}>{p.status.toUpperCase()}</span>
                <b>{p.title}</b>
                <span className="dim">{p.author} · {p.files.join(', ')}</span>
                <span className="ts">{p.created_at}</span>
                <button className="open-btn" onClick={() => openReview(p.id)}>
                  {p.status === 'open' ? 'Review' : 'View'}
                </button>
              </div>
            ))}
          </div>
        )}
        {panel === 'comments' && (
          <div className="panel" tabIndex={-1}>
            {!threads.length && <span className="dim">no comments yet — put the cursor on a line and hit “+ comment”; agents leave review remarks here too (add_comment over MCP or via the assistant)</span>}
            {threads.map((t) => (
              <div key={t.id} className={`thread ${t.status}`}>
                <div className="thread-bar">
                  <span className={`prop-status ${t.status === 'open' ? 'open' : 'applied'}`}>{t.status.toUpperCase()}</span>
                  {t.hunk_id ? (
                    <span className="loc" onClick={() => openReview(t.proposal_id)}>
                      <span className="prop-chip">PROPOSAL</span> {t.hunk_id}
                    </span>
                  ) : (
                    <span className="loc" onClick={() => jumpTo({ file: t.file, line: t.line })}>
                      {t.file}:{t.line}{t.drifted ? ' (moved)' : ''}{t.quote_missing ? ' (line gone)' : ''}
                    </span>
                  )}
                  {t.resolved_by && <span className="dim">resolved by {t.resolved_by}</span>}
                </div>
                {/* The stored quote is a faithful record of an UNfaithful
                    decoding: this file's bytes are not valid UTF-8, so the
                    line was read as replacement characters and rendering it
                    here claimed the file said something it does not. The
                    quote is still what re-anchors the thread server-side —
                    both sides decode the same way — so it is kept and only
                    the display is replaced. */}
                <div className={`thread-quote${t.lossy ? ' dim' : ''}`}>
                  {t.lossy ? 'line not shown — this file is not valid UTF-8' : (t.quote || ' ')}
                </div>
                <div className="thread-msgs">
                  {t.messages.map((m, i) => (
                    <div key={i} className={`msg ${m.author.startsWith('agent') ? 'ai' : 'human'}`}>
                      {/* The `user:`/`agent:` prefix stays. Token names are
                          chosen by whoever mints them and were never validated,
                          so a stripped byline let an agent called after a
                          colleague sign a comment in their name. */}
                      <b>{m.author}</b>{m.body}
                      <span className="ts">{m.created_at}</span>
                    </div>
                  ))}
                </div>
                <div className="thread-actions">
                  <button onClick={() => replyToThread(t.id)}>reply</button>
                  {t.status === 'open' && <button onClick={() => resolveThread(t.id)}>resolve</button>}
                </div>
              </div>
            ))}
          </div>
        )}
        {panel === 'history' && (
          <div className="panel" tabIndex={-1}>
            <div className="row">
              <span className="subhead" style={{ marginBottom: 0 }}>GIT BRIDGE</span>
              <button onClick={async () => {
                // '' still means "clear the remote" — only a cancel (null) aborts
                const url = await ask({
                  label: 'GIT BRIDGE', title: project.git_remote ? 'Change the remote' : 'Set a remote',
                  fieldLabel: 'REMOTE URL', message: 'Leave empty to clear the remote.',
                  defaultValue: project.git_remote ?? '',
                  placeholder: 'https://…, git@…, file://…', confirmLabel: 'Save remote',
                });
                if (url === null) return;
                try {
                  const p = await api(`/api/projects/${project.id}`, { method: 'PATCH', body: { git_remote: url } });
                  onRenamed(p);
                } catch (e) {
                  return await showError('GIT BRIDGE', 'Could not save the remote', e);
                }
                setPdfStamp(Date.now());
              }}>{project.git_remote ? 'change remote' : 'set remote'}</button>
              {project.git_remote && (
                <>
                  <button onClick={async () => {
                    if (fromOverleaf && !(await confirm({
                      label: 'GIT BRIDGE',
                      title: 'Push back to Overleaf?',
                      message: 'This mirrors the project as it is here, deleting anything on Overleaf that is not in TexFleet — including changes a coauthor made there since you migrated. TexFleet cannot snapshot Overleaf, so this is not revertible from here.',
                      confirmLabel: 'Push anyway',
                    }))) return;
                    const msg = await ask({
                      label: 'GIT BRIDGE', title: 'Push to the remote', fieldLabel: 'COMMIT MESSAGE',
                      defaultValue: 'Sync from TexFleet', confirmLabel: 'Push',
                    });
                    if (msg === null) return;
                    try {
                      // the git routes answer 200 with {error} for git-level failures
                      let r = await api(`/api/projects/${project.id}/git/push`, { method: 'POST', body: { message: msg } });
                      // An overwrite refusal is not a failure, it is a QUESTION —
                      // the server has stopped short of destroying work on the
                      // remote and is naming it. Answering it is the only way a
                      // member reaches `force`; agents have no such door.
                      if (r.overwrites?.length) {
                        const ok = await confirm({
                          label: 'GIT BRIDGE', title: `Overwrite ${r.overwrites.length} file(s) on the remote?`,
                          message: `${r.overwrites.slice(0, 10).join('\n')}${r.overwrites.length > 10 ? `\n…and ${r.overwrites.length - 10} more` : ''}\n\nThese changed on the remote since this project last synced. Pushing replaces them with this project's versions. TexFleet snapshots only the local copy, never the remote — on that side only git's own history can undo it.`,
                          confirmLabel: 'Overwrite them',
                        });
                        if (!ok) return;
                        r = await api(`/api/projects/${project.id}/git/push`, { method: 'POST', body: { message: msg, force: true } });
                      }
                      await notify({
                        label: 'GIT BRIDGE',
                        title: r.error ? 'Push failed' : r.pushed ? 'Pushed' : 'Nothing to push',
                        // a successful push can still carry a note (files on the
                        // remote this project does not have, left untouched) —
                        // show it, or the one case worth knowing about is silent
                        message: r.error ?? [
                          r.pushed ? `pushed ${r.commit} → ${r.branch}` : null,
                          r.created_branch ? `created the branch ${r.created_branch}` : null,
                          r.overwritten?.length ? `overwrote ${r.overwritten.length} file(s) on the remote` : null,
                          r.too_large?.length ? `left alone on the remote (over the per-file limit, never brought in): ${r.too_large.join(', ')}` : null,
                          r.note,
                        ].filter(Boolean).join(' — '),
                        tone: r.error ? 'error' : 'success',
                      });
                    } catch (e) {
                      await showError('GIT BRIDGE', 'Push failed', e);
                    }
                    // the push moves the sync point, which the readout below shows
                    setPdfStamp(Date.now());
                  }}>{fromOverleaf ? 'push → overleaf (mirrors)' : 'push'}</button>
                  <button onClick={async () => {
                    try {
                      const r = await api(`/api/projects/${project.id}/git/pull`, { method: 'POST', body: {} });
                      // A pull that left files unapplied reported smaller numbers
                      // and the word "Pulled", which reads as complete. It is not:
                      // a conflict is waiting in 04 PROPOSALS and a held file is
                      // waiting for a person.
                      const partial = (r.conflicts ?? 0) + (r.held?.length ?? 0) + (r.refused ?? 0) + (r.too_large?.length ?? 0);
                      await notify({
                        label: 'GIT BRIDGE',
                        title: r.error ? 'Pull failed' : partial ? 'Pulled — some files need you' : 'Pulled',
                        message: r.error ?? [
                          `pulled ${r.commit}: +${r.added} new, ~${r.updated} updated, -${r.removed} removed`,
                          r.conflicts ? `${r.conflicts} file(s) changed on both sides and are waiting in 04 PROPOSALS` : null,
                          r.held?.length ? `held back: ${r.held.map((h) => `${h.path} (${h.reason})`).join('; ')}` : null,
                          r.refused ? `${r.refused} path(s) on the remote were refused by this server (a reserved name, or a symlink)` : null,
                          r.too_large?.length ? `too large to bring in (over the per-file limit), left on the remote: ${r.too_large.join(', ')}` : null,
                        ].filter(Boolean).join('\n'),
                        tone: r.error ? 'error' : partial ? 'info' : 'success',
                      });
                      if (r.conflicts) api(`/api/projects/${project.id}/proposals`).then(setProposals).catch(() => {});
                    } catch (e) {
                      return await showError('GIT BRIDGE', 'Pull failed', e);
                    }
                    // a pull can delete files: re-list, or the editor stays
                    // mounted on a file the server has tombstoned
                    loadFiles();
                    setPdfStamp(Date.now());
                  }}>pull</button>
                </>
              )}
              {/* Deliberately labelled as a NEW project: sitting beside push/pull
                  it would otherwise read as "merge that repo into this one". */}
              <button onClick={onImportGit}
                title="Clone a repository into a NEW project — it does not merge into this one">
                import repo as new project
              </button>
              {project.git_remote && <span className="dim">{project.git_remote}</span>}
            </div>
            {project.git_remote && (
              <div className="row">
                {/* Where this project stands. The cheap form is read whenever the
                    panel opens; asking the REMOTE costs a credentialed round trip
                    and the bridge lock, so it is a button, not a poll. */}
                <span className="dim">
                  {`branch: ${gitState?.branch || project.git_branch || '(the remote default)'}`}
                  {/* base_sha FIRST: it is the sync point. last_synced_commit is
                      the bridge clone's head, which `check remote` moves to the
                      REMOTE's head — so preferring it reported "synced" to a
                      commit this project has never taken. It is still worth
                      showing when there is no sync point at all. */}
                  {gitState?.base_sha
                    ? ` · synced ${gitState.base_sha.slice(0, 7)}`
                    : gitState?.last_synced_commit ? ` · bridge at ${gitState.last_synced_commit}` : ' · never synced'}
                </span>
                {gitState?.unresolved?.length > 0 && (
                  <span className="dim alert">
                    {`${gitState.unresolved.length} file(s) not reconciled: ${gitState.unresolved.slice(0, 3).join(', ')}${gitState.unresolved.length > 3 ? '…' : ''}`}
                  </span>
                )}
                {gitState?.remote_changed?.length > 0 && (
                  <span className="dim alert">
                    {`the remote has moved: ${gitState.remote_changed.slice(0, 3).join(', ')}${gitState.remote_changed.length > 3 ? '…' : ''} — pull first`}
                  </span>
                )}
                {/* null means "cannot tell" — there is no sync point to compare
                    against — which is not the same answer as "nothing changed",
                    and printing the reassurance for it is the worst of the three. */}
                {gitState?.checked && gitState.remote_changed === null && (
                  <span className="dim">the remote was reached, but there is no sync point yet to compare it against</span>
                )}
                {gitState?.checked && gitState.remote_changed?.length === 0 && (
                  <span className="dim">the remote has not moved since this project last synced</span>
                )}
                <button onClick={async () => {
                  try {
                    // the git routes answer 200 with {error}; keeping the old
                    // state on failure matters, because replacing it with a
                    // half-filled object erases a warning that is still true
                    const r = await api(`/api/projects/${project.id}/git/status?fetch=1`);
                    if (r.error) return await showError('GIT BRIDGE', 'Could not check the remote', new Error(r.error));
                    setGitState(r);
                  } catch (e) {
                    await showError('GIT BRIDGE', 'Could not check the remote', e);
                  }
                }}>check remote</button>
                <button onClick={async () => {
                  // '' is a real answer here — it means "use whatever the remote
                  // calls its default" — so only a cancel (null) aborts.
                  const br = await ask({
                    label: 'GIT BRIDGE', title: 'Push to which branch?', fieldLabel: 'BRANCH',
                    message: 'Leave empty to use the remote\'s default branch. A branch the remote does not have yet is created by the next push — which is how you work against a repository whose default branch is protected.',
                    defaultValue: project.git_branch ?? '', placeholder: 'texfleet/draft',
                    confirmLabel: 'Save branch',
                  });
                  if (br === null) return;
                  try {
                    const p = await api(`/api/projects/${project.id}`, { method: 'PATCH', body: { git_branch: br } });
                    onRenamed(p);
                    setGitState(await api(`/api/projects/${project.id}/git/status`));
                    setPdfStamp(Date.now());
                  } catch (e) {
                    await showError('GIT BRIDGE', 'Could not set the branch', e);
                  }
                }}>{project.git_branch ? 'change branch' : 'set branch'}</button>
              </div>
            )}
            {project.git_remote && (
              <div className="row">
                <span className="dim">
                  {gitCred
                    ? `auth: ${gitCred.kind === 'token' ? `token as ${gitCred.username}` : 'ssh deploy key'}`
                    : fromOverleaf
                      ? 'auth: none — your Overleaf token was used for the import and not stored; set one to pull again'
                      : 'auth: none — fine for a public repository; a private one needs a token or ssh key'}
                </span>
                <button onClick={async () => {
                  const vals = await askFields({
                    label: 'GIT BRIDGE', title: 'Set an access token', confirmLabel: 'Save token',
                    message: fromOverleaf
                      ? 'An Overleaf git token from Account Settings → Git integration. The username is always "git". Stored encrypted; used only for this project; never shown again.'
                      : 'A GitHub fine-grained personal access token (Contents: read & write, this repository only) or a GitLab project token. Stored encrypted; used only for this project; never shown again.',
                    fields: [
                      { name: 'secret', label: 'TOKEN', placeholder: fromOverleaf ? 'olp_…' : 'github_pat_…' },
                      { name: 'username', label: 'USERNAME (optional)', placeholder: fromOverleaf ? 'git' : 'x-access-token' },
                    ],
                  });
                  if (!vals?.secret) return;
                  try {
                    const r = await api(`/api/projects/${project.id}/git/credential`, { method: 'PUT', body: { kind: 'token', secret: vals.secret, username: vals.username } });
                    setGitCred(r.credential);
                  } catch (e) { return await showError('GIT BRIDGE', 'Could not save the token', e); }
                }}>set token</button>
                {!fromOverleaf && (
                  <button onClick={async () => {
                    const vals = await askFields({
                      label: 'GIT BRIDGE', title: 'Set an SSH deploy key', confirmLabel: 'Save key',
                      message: 'The PRIVATE half of a key pair whose public half is a deploy key on the repository (with write access if you push). Generate one with: ssh-keygen -t ed25519 -f texfleet-deploy -N "". Stored encrypted; used only for this project.',
                      fields: [{ name: 'secret', label: 'PRIVATE KEY', placeholder: '-----BEGIN OPENSSH PRIVATE KEY-----', multiline: true }],
                    });
                    if (!vals?.secret) return;
                    try {
                      const r = await api(`/api/projects/${project.id}/git/credential`, { method: 'PUT', body: { kind: 'ssh', secret: vals.secret } });
                      setGitCred(r.credential);
                    } catch (e) { return await showError('GIT BRIDGE', 'Could not save the key', e); }
                  }}>set ssh key</button>
                )}
                {gitCred && (
                  <button onClick={async () => {
                    if (!(await confirm({ label: 'GIT BRIDGE', title: 'Remove the credential?', message: 'Push and pull will fail on a private repository until a new one is set.', confirmLabel: 'Remove' }))) return;
                    await api(`/api/projects/${project.id}/git/credential`, { method: 'DELETE' });
                    setGitCred(null);
                  }}>clear</button>
                )}
              </div>
            )}
            <div className="row">
              <span className="dim">
                {project.git_remote
                  ? 'push MIRRORS this project onto the remote, but it will not overwrite work done there: if any file changed on the remote since this project last synced, the push is refused and names them, and overwriting is a separate, deliberate answer. pull applies only what the remote actually changed — a file you edited here and nobody touched there is left alone, and a file changed on BOTH sides becomes a proposal in 04 rather than overwriting anything. It snapshots first, and its edits land live in open editors.'
                  : 'No remote yet — set one and push/pull appear here. Note push MIRRORS: point it at an empty repo, or import the existing one first, or its files will be removed on the first push.'}
              </span>
            </div>
            <div className="subhead">HISTORY</div>
            <div className="history">
              {snapshots.map((s) => (
                <div key={s.id} className="entry">
                  <span className="loc">{s.created_at}</span> {s.label ?? s.id} · {s.principal}
                  <button onClick={() => restore(s.id)}>revert to this</button>
                </div>
              ))}
              {!snapshots.length && <span className="dim">no snapshots yet — snapshots are taken before each compile and by agents</span>}
            </div>
          </div>
        )}
        <div className="tabs">
          <button className={`tab ${panel === 'assistant' ? 'active' : ''}`} onClick={() => toggle('assistant')} title="Alt+3 (or ⌘/Ctrl+3)">
            <span className="t-num">03</span>ASSISTANT{assistantBusy ? ' ⋯' : ''}
          </button>
          <button className={`tab ${panel === 'proposals' ? 'active' : ''}`} onClick={() => toggle('proposals')} title="Alt+4 (or ⌘/Ctrl+4)">
            <span className="t-num">04</span>PROPOSALS{proposals.filter((p) => p.status === 'open').length ? ` — ${proposals.filter((p) => p.status === 'open').length} OPEN` : ''}
          </button>
          <button className={`tab ${panel === 'comments' ? 'active' : ''}`} onClick={() => toggle('comments')} title="Alt+5 (or ⌘/Ctrl+5)">
            <span className="t-num">05</span>COMMENTS{threads.filter((t) => t.status === 'open').length ? ` — ${threads.filter((t) => t.status === 'open').length} OPEN` : ''}
          </button>
          <button className={`tab ${panel === 'history' ? 'active' : ''}`} onClick={() => toggle('history')} title="Alt+6 (or ⌘/Ctrl+6)">
            <span className="t-num">06</span>GIT &amp; HISTORY
          </button>
          <button className={`tab ${panel === 'agents' ? 'active' : ''}`} onClick={() => toggle('agents')} title="Alt+7 (or ⌘/Ctrl+7)">
            <span className="t-num">07</span>AGENTS &amp; MCP
          </button>
          <button className={`tab ${panel === 'log' ? 'active' : ''}`} onClick={() => toggle('log')} title="Alt+8 (or ⌘/Ctrl+8)">
            {/* CLEAN counted ERRORS only, so the ordinary state of a paper
                mid-draft — an undefined citation, an undefined reference, both
                of them warnings — read as clean. That is the most consequential
                thing this label can get wrong: those two are exactly what an
                author needs to see before submitting. */}
            <span className="t-num">08</span>LOG{log ? (
              errors.length ? ` — ${errors.length} ERROR${errors.length > 1 ? 'S' : ''}`
                : warnings.length ? ` — ${warnings.length} WARNING${warnings.length > 1 ? 'S' : ''}`
                  : ' — CLEAN') : ''}
          </button>
          <div className="spacer" />
          <button className="fixbuild" disabled={assistantBusy} title={hint('fixBuild')}
            onClick={() => { setPanel('assistant'); runAssistant('Fix my build.'); }}>
            * Fix my build
          </button>
        </div>
      </footer>

      {projPanelOpen && (
        <Projects projects={projects} current={project.id}
          onOpen={(p) => { setProjPanelOpen(false); if (p.id !== project.id) onSwitch(p); }}
          onRenamed={onRenamed} onDeleted={onDeleted}
          onClose={() => setProjPanelOpen(false)} />
      )}
    </div>
  );
}
