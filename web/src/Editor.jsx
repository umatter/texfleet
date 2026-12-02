import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import {
  EditorView, keymap, lineNumbers, highlightActiveLine,
  gutter, GutterMarker, Decoration, WidgetType,
} from '@codemirror/view';
import {
  EditorState, Compartment, RangeSetBuilder, StateEffect, StateField, Transaction,
} from '@codemirror/state';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { syntaxHighlighting, HighlightStyle, bracketMatching } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { searchKeymap } from '@codemirror/search';
import { latex } from 'codemirror-lang-latex';
import { isTexPath, loadLanguage } from './languages.js';
import { hunkKey } from './trackedChanges.js';
import { seedEdits } from './suggestFork.js';
import { localRanges, localDeletions, buildSharedIndex } from './draftMarks.js';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { yCollab, yUndoManagerKeymap, ySyncAnnotation, ySyncFacet } from 'y-codemirror.next';

// Editorial syntax palette: commands recede to grey ink, content stays ink,
// red is reserved for the caret, presence, errors — and comment anchors.
// var() rather than hex so the palette follows the theme: HighlightStyle
// emits real CSS classes, where custom properties resolve like anywhere else.
const editorialHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.macroName, tags.function(tags.variableName)], color: 'var(--dim)' },
  { tag: [tags.typeName, tags.className, tags.labelName], color: 'var(--ink-2)' },
  { tag: [tags.comment], color: 'var(--faint)', fontStyle: 'italic' },
  { tag: [tags.string, tags.content], color: 'var(--ink)' },
  { tag: [tags.brace, tags.bracket, tags.paren, tags.punctuation], color: 'var(--syn-punct)' },
  { tag: [tags.number, tags.literal], color: 'var(--ink-2)' },
  { tag: [tags.invalid], color: 'var(--red)' },
]);

// Editorial system: collaborators get the red accent and inks — no rainbow.
// Literals, not var(): the color travels through Yjs awareness into another
// client's inline styles, and y-codemirror paints the caret's name flag in
// hardcoded white — so each value must read on BOTH grounds and under white
// text. Mid-tones only; pure ink would vanish on its own theme's paper.
const AGENT_COLORS = ['#E0311A', '#6F6F6A', '#8B8B84'];

// ---- comment anchor marking (gutter ● + line tint) ----

class CommentMarker extends GutterMarker {
  constructor(count, onClick) {
    super();
    this.count = count;
    this.onClick = onClick;
  }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-comment-dot';
    el.textContent = '●';
    el.title = `${this.count} open comment${this.count > 1 ? 's' : ''} — click to open`;
    el.onmousedown = (e) => { e.preventDefault(); this.onClick?.(); };
    return el;
  }
}

// comments: [{ line, end_line }] of OPEN threads for this file. A thread may
// cover a range (someone selected a passage), so the tint spans line..end_line
// while the gutter dot stays on the anchor line.
function buildCommentExtensions(state, comments, onClick) {
  const docLines = state.doc.lines;
  const threads = (comments ?? []).filter((t) => t.line >= 1 && t.line <= docLines);
  if (!threads.length) return [];

  // count per anchor line for the gutter
  const lineSet = new Map();
  for (const t of threads) lineSet.set(t.line, (lineSet.get(t.line) ?? 0) + 1);

  // every line covered by any thread gets the tint, deduped and in order —
  // RangeSetBuilder requires strictly ascending positions
  const tinted = new Set();
  for (const t of threads) {
    const last = Math.min(Math.max(t.end_line ?? t.line, t.line), docLines);
    for (let n = t.line; n <= last; n++) tinted.add(n);
  }
  const builder = new RangeSetBuilder();
  for (const n of [...tinted].sort((a, b) => a - b)) {
    const line = state.doc.line(n);
    builder.add(line.from, line.from, Decoration.line({ class: 'cm-commented-line' }));
  }
  const deco = builder.finish();
  return [
    EditorView.decorations.of(deco),
    gutter({
      class: 'cm-comment-gutter',
      lineMarker(view, blockLine) {
        const n = view.state.doc.lineAt(blockLine.from).number;
        const count = lineSet.get(n);
        return count ? new CommentMarker(count, onClick) : null;
      },
    }),
  ];
}

// ---- tracked changes (open change-sets, rendered inline) ----

// Tracked changes, unlike the comment tints above, must survive editing: a
// decoration placed at an offset is wrong the moment a character is typed
// before it, and the comment layer is a static EditorView.decorations.of()
// recomputed only on sync and on an anchor-signature change. A StateField maps
// its range set through every transaction instead, so a hunk's underline
// follows the text it is attached to — through your own keystrokes and through
// a coauthor's arriving over the CRDT.
const setTracked = StateEffect.define();

// Your own unsent text while drafting. A separate field from trackedField
// because the two are never on at once — suggest mode hides every change-set's
// decorations — and because this one is a plain mark over real document text
// while that one has to render text the document does not contain.
const setDraftMarks = StateEffect.define();

const draftField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) if (e.is(setDraftMarks)) return e.value;
    return deco.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

const draftMark = Decoration.mark({ class: 'cm-draft-ins' });

// Text the reader has removed from their draft. A widget, like a change-set's
// proposed text and for the mirror-image reason: it is NOT in the document
// being shown — that is the whole point of having deleted it — so there is
// nothing to mark and it can only be drawn in. Inert: no click handler,
// because unlike a change-set there is nothing to accept or reject. It is your
// own draft, and you undo it by undoing.
class DraftDeletion extends WidgetType {
  constructor(text) { super(); this.text = text; }
  eq(other) { return other.text === this.text; }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-draft-del';
    span.textContent = this.text;
    span.title = 'You removed this. Your coauthor sees it struck through when they review.';
    return span;
  }
  ignoreEvent() { return true; }
}

const trackedField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) if (e.is(setTracked)) return e.value;
    return deco.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

// The proposed text does not exist in the document — that is the whole design:
// a change-set lives in the database and never enters the Y.Doc — so it cannot
// be marked, only rendered in place as a widget. `eq` keeps CodeMirror from
// rebuilding the DOM node on every transaction: without it, typing anywhere in
// the file re-creates every widget and the caret jumps.
// `key` is hunkKey()'s composite, never the bare hunk id — see that function:
// two authors proposing the same edit to one path mint the SAME id, and this
// attribute is what the click handler reads back to decide whose change-set
// was pressed.
class InsertedWidget extends WidgetType {
  constructor(key, text) { super(); this.key = key; this.text = text; }
  eq(other) { return other.key === this.key && other.text === this.text; }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-tc-ins';
    span.dataset.hunk = this.key;
    span.textContent = this.text;
    return span;
  }
  // false = do NOT ignore events here, so the mousedown handler below sees a
  // click on the widget and can open its card.
  ignoreEvent() { return false; }
}

// `located` is locateHunks()'s output: one record per hunk of every open
// change-set on this file, with `from`/`to` spanning the lines the hunk
// replaces in the CURRENT text.
//
// Decoration.set(..., /* sort */ true) rather than the RangeSetBuilder the
// comment layer uses. A builder demands strictly ascending positions, and the
// case this feature is explicitly for — two people suggesting on one file —
// interleaves two change-sets' ranges; sorting is the difference between
// rendering them and throwing.
function trackedDecorations(state, located, path) {
  const ranges = [];
  const len = state.doc.length;
  for (const h of located ?? []) {
    // A change-set may touch several files; only this one's hunks belong here.
    // locateHunks supplies `path` and App filters by it too, but a response for
    // the file that WAS open can still land after another has been opened, and
    // an offset from one file drawn onto another is precisely the "shown
    // somewhere other than where it is" failure this feature cannot have.
    if (path && h.path && h.path !== path) continue;
    // A conflicted hunk has no location at all (locateHunks reports from=to=0),
    // so there is nothing to underline. It is still a real, pending hunk — the
    // PROPOSALS overlay is where it can be seen and settled.
    if (h.conflict) continue;
    // Offsets were computed against the server's copy of the file. Before the
    // first sync this document is empty, and after a whole-file rewrite it may
    // briefly disagree — decorate nothing rather than somewhere wrong.
    //
    // `len + 1`, not `len`: locateHunks' offset table assumes every line ends
    // in a newline, so a hunk covering the last line of a file that does NOT
    // reports `to` exactly one past the end (see that module's header). That
    // single character is the phantom newline and is clamped away below;
    // anything further past the end means this document is not the text the
    // offsets were computed against, and must not be decorated. Refusing the
    // whole hunk at `> len` made every edit near the end of a newline-less
    // file — which is every file typed in this editor — render as nothing.
    if (h.from < 0 || h.to > len + 1 || h.to < h.from) continue;
    const end = Math.min(h.to, len);
    // The hunk's span ends at the start of the line AFTER the change, so it
    // carries the trailing newline. Marking that newline draws an empty
    // strike-through fragment onto the following line, and putting the widget
    // after it renders the proposed text on that line rather than beside what
    // it replaces. Both fixed by stopping one character short.
    const to = end > h.from && state.doc.sliceString(end - 1, end) === '\n' ? end - 1 : end;
    // A mark decoration may not be empty, and a pure insertion has nothing
    // removed — so that hunk gets the widget alone.
    if (to > h.from) {
      ranges.push(Decoration.mark({
        class: 'cm-tc-del', attributes: { 'data-hunk': hunkKey(h) },
      }).range(h.from, to));
    }
    const inserted = h.inserted.endsWith('\n') ? h.inserted.slice(0, -1) : h.inserted;
    // A pure deletion proposes no text; the strike-through is the whole story.
    if (inserted) {
      ranges.push(Decoration.widget({
        widget: new InsertedWidget(hunkKey(h), inserted), side: 1,
      }).range(to));
    }
  }
  return Decoration.set(ranges, true);
}

const Editor = forwardRef(function Editor({ projectId, path, userName = 'anonymous', comments, tracked, suggest = false, draftHunks, onCommentClick, onTrackedClick, onViewReady, onGone, onSelect, onDocChanged, onEncodingRefused, onDraftFlush, onDraftEdit, onSynced }, ref) {
  const hostRef = useRef(null);
  const viewRef = useRef(null);
  const compartmentRef = useRef(null);
  // Rebuild the EditorView against a different Y.Text without touching the
  // provider — set by the effect below once the socket exists, cleared on
  // unmount. Callable only after mount.
  //
  // TRAP for whoever adds the next rebuild trigger: a rebuilt view starts from
  // the compartments' INITIAL values, so any reconfigure applied to the old one
  // is lost. The one that matters today is showUndecodable(), which puts the
  // view into read-only through readOnlyCompartment when the sync socket
  // refuses a non-UTF-8 file with 4415; a rebuild would hand that file back an
  // editable view over a lossy decoding. That is safe only because the sole
  // rebuild trigger is the EDIT/SUGGEST switch and suggest mode is refused for
  // exactly those files. Any other trigger must re-apply the read-only state.
  const rebuildRef = useRef(null);
  // The suggest-mode fork's controls — {enter, leave, text} — set by the same
  // effect that owns the provider, so the fork can never outlive the socket it
  // was forked from. Null until mount and after unmount.
  const suggestRef = useRef(null);
  // Set by the effect that owns the fork; hands the draft up before teardown.
  const flushRef = useRef(null);
  // The language mode actually in force, so a view REBUILD keeps it. Reset per
  // file by the effect below, since it is a property of the open path.
  const langRef = useRef(null);
  // Which sync refusal, if any, is in force for this file — read by buildView
  // so a REBUILT view keeps the read-only state the refusal imposed. Reset per
  // file with the rest.
  const refusedRef = useRef(null);
  // Set when the server refuses this file's sync room. THREE different refusals
  // land here and each needs different advice, so this holds which one it was:
  // 'size' is the character ceiling (the editor is still readable and deletions
  // are still accepted), 'encoding' is a file whose bytes are not valid UTF-8
  // (shortening it changes nothing — it has to be replaced with a UTF-8
  // version), and 'auth' is the connection no longer authorizing (the session
  // ended, or this account was removed from the project). Telling the second
  // one to "replace the file with a shorter version" was advice for a problem
  // it does not have; the third had no handler at all.
  const [syncRefusal, setSyncRefusal] = useState(null);
  const latestRef = useRef({ comments, tracked, draftHunks, onCommentClick, onTrackedClick, onGone, onSelect, onDocChanged, onEncodingRefused, onDraftFlush, onDraftEdit, onSynced });
  latestRef.current = { comments, tracked, draftHunks, onCommentClick, onTrackedClick, onGone, onSelect, onDocChanged, onEncodingRefused, onDraftFlush, onDraftEdit, onSynced };

  // The one thing the caller needs OUT of the editor: what is selected right
  // now. `suggest` turns a selection into a change-set, and the selection lives
  // in CodeMirror's state and nowhere else — reading it off the DOM would give
  // rendered text, not document offsets. An empty selection is `null`, not a
  // zero-width range: "suggest a replacement for nothing" is not an operation.
  useImperativeHandle(ref, () => ({
    selectedText() {
      const view = viewRef.current;
      if (!view) return null;
      const r = view.state.selection.main;
      if (r.empty) return null;
      return { from: r.from, to: r.to, text: view.state.sliceDoc(r.from, r.to) };
    },
    // The fork's current text, or null when this editor is not in suggest
    // mode. App saves it on a debounce, and sends it whole: proposed_json
    // holds a path and its full new text, so a partial send is not something
    // the route can express.
    draftText() {
      return suggestRef.current?.text() ?? null;
    },
    // Used by App's beforeunload listener, the one teardown the editor cannot
    // see coming for itself.
    flushDraft(opts) {
      flushRef.current?.(opts);
    },
  }), []);

  const applyTracked = () => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: setTracked.of(trackedDecorations(view.state, latestRef.current.tracked, path)),
    });
  };

  const applyMarkers = () => {
    const view = viewRef.current;
    const compartment = compartmentRef.current;
    if (!view || !compartment) return;
    const { comments: cl, onCommentClick: cb } = latestRef.current;
    view.dispatch({
      effects: compartment.reconfigure(buildCommentExtensions(view.state, cl, cb)),
    });
  };

  useEffect(() => {
    if (!projectId || !path) return;
    langRef.current = null;          // a new file, so a new mode
    refusedRef.current = null;       // ...and no refusal carried into it
    const ydoc = new Y.Doc();
    const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/sync`;
    // encode the path: a raw '%' in it makes the server's decodeURIComponent throw
    const provider = new WebsocketProvider(wsUrl, `${projectId}/${encodeURIComponent(path)}`, ydoc);
    const ytext = ydoc.getText('content');
    // stable color per user name so cursors keep their identity across sessions
    const hash = [...userName].reduce((a, c) => a + c.charCodeAt(0), 0);
    provider.awareness.setLocalStateField('user', {
      name: userName,
      color: AGENT_COLORS[hash % AGENT_COLORS.length],
      colorLight: 'var(--red-tint)', // inline styles resolve var(), so it follows each viewer's theme
    });

    const compartment = new Compartment();
    compartmentRef.current = compartment;
    const langCompartment = new Compartment();
    // Empty unless the file turns out not to be valid UTF-8 (see showUndecodable).
    const readOnlyCompartment = new Compartment();

    // 4415 refuses the room BEFORE any sync frame, and this view is created
    // with doc: '' — content arrives only through yCollab. So without this the
    // user gets an EMPTY editor with a banner telling them to replace a file
    // they cannot look at anywhere in the app: there is no download and no raw
    // view. GET /file answers with the server's own UTF-8 decoding of the
    // bytes, flagged `lossy`, which is legible (a latin-1 .bib reads fine but
    // for a U+FFFD where each accented byte was) and is NOT the file — so it
    // goes in read-only.
    //
    // Three separate things keep those replacement characters off the server,
    // and it is worth naming all three rather than trusting one:
    //   1. the transaction is annotated ySyncAnnotation.of(the ySyncFacet
    //      config), which is exactly what y-codemirror.next's own sync plugin
    //      tags the changes it applies FROM the Y.Text — so it ignores this one
    //      and the string never enters the local Y.Text at all. Without it the
    //      plugin copies every character in, and the doc this component holds
    //      becomes a full replica of the U+FFFD rendering;
    //   2. the refusal path below sets shouldConnect = false and disconnects
    //      before calling this, so no update leaves the browser; and
    //   3. even a reconnect is refused with 4415 before any sync frame, since
    //      ydocs.js marks the file and syncws.js checks the mark at the room.
    // The dispatch also carries no userEvent annotation, so it does not mark
    // the document dirty. `dropped` because switching files destroys this view
    // and builds a new one on the same ref — a fetch still in flight would
    // otherwise paste one file's bytes into another file's editor.
    let dropped = false;
    const showUndecodable = () => {
      fetch(`/api/projects/${projectId}/file?path=${encodeURIComponent(path)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((body) => {
          const v = viewRef.current;
          if (dropped || !v || typeof body?.content !== 'string') return;
          v.dispatch({
            changes: { from: 0, to: v.state.doc.length, insert: body.content },
            annotations: [ySyncAnnotation.of(v.state.facet(ySyncFacet))],
            effects: readOnlyCompartment.reconfigure([
              EditorView.editable.of(false), EditorState.readOnly.of(true),
            ]),
          });
        })
        .catch(() => { /* the banner already says the file is not editable here */ });
    };

    // The three private close codes that are TERMINAL for this document. 4400
    // is an update that would take it over its character ceiling; 4415 is the
    // room refused outright because the file's bytes are not valid UTF-8, so no
    // Y.Doc can be authoritative for them; 4401 is the connection no longer
    // authorizing — syncws.js sends it both at connect ('unauthorized') and
    // from the 60 s re-check ('authorization revoked'), which is a member
    // removed from the project, or a session that expired, was revoked, or was
    // dropped by a password change.
    //
    // All three must stop the client, and 4401 is the one that had no handler:
    // y-websocket has no notion of a terminal close — it reconnects with
    // min(2^n x 100, 2500) ms of backoff and RESETS that counter once a
    // connection has been established, which here it has, since the socket
    // opens before the server closes it. So a removed member sat with an editor
    // open reconnecting roughly every 100 ms, for ever, with nothing on screen
    // to say why. (The reconnect after that is refused earlier still, at the
    // upgrade, with a plain HTTP 401 that carries no close code at all — so the
    // client is the only place this can be stopped.)
    provider.on('connection-close', (event) => {
      const code = event?.code;
      if (code !== 4400 && code !== 4415 && code !== 4401) return;
      provider.shouldConnect = false;
      try { provider.disconnect(); } catch { /* already down */ }
      const kind = code === 4415 ? 'encoding' : code === 4401 ? 'auth' : 'size';
      refusedRef.current = kind;
      setSyncRefusal({
        kind,
        // 4401's reasons are diagnostic strings for the log ('unauthorized',
        // 'authorization revoked'), not sentences for a reader, and the server
        // cannot tell the two causes apart anyway — index.js's authorizer is
        // one boolean over `session && membership`. So that case is worded
        // below instead of echoed.
        reason: kind === 'auth' ? null : (event.reason || (kind === 'encoding'
          ? 'this file is not valid UTF-8'
          : 'this document has reached its size limit')),
      });
      // App needs this too, and cannot see syncRefusal: it is local state here.
      // It gates the EDIT/SUGGEST control — a change-set against a file whose
      // bytes are not valid UTF-8 is refused by proposeEdit at both ends, so
      // offering the mode would arm a save refused on every call.
      if (kind === 'encoding') { latestRef.current.onEncodingRefused?.(); showUndecodable(); }
    });

    // The view is built by a function rather than inline because it is built
    // more than once: entering and leaving suggest mode REBUILDS it. The spike
    // measured why a rebuild is required rather than a reconfigure —
    // reconfiguring the Compartment holding yCollab does nothing at all, and
    // does nothing silently, leaving every keystroke bound to the shared
    // document and broadcasting. See the design's "Fork spike results".
    //
    // `text` is whichever Y.Text this view is to be bound to: the shared one in
    // EDIT mode, the fork's in SUGGEST mode. The awareness is the PROVIDER's
    // either way — yCollab's second argument is already an Awareness, not a
    // provider, so the text and the presence are independent parameters and
    // nothing has to be prised apart.
    // Declared BEFORE buildView, which closes over `fork` in its update
    // listener. `let` is in the temporal dead zone until its declaration
    // executes, and buildView is CALLED further down — so declaring these
    // after it would make any listener that fired in between throw.
    const REMOTE = 'texfleet-remote';
    let fork = null;
    let unforward = null;
    let unobserveDraft = null;
    let sharedIdx = null;
    let synced = false;

    // `keep` carries the caret, the scroll offset and whether the editor had
    // focus across a rebuild. Without it the EDIT / SUGGEST switch dropped the
    // reader at offset 0 of the file with the editor unfocused — on a gesture
    // they make in the middle of a sentence — and the fresh view then reported
    // a line-1 selection through onSelect, moving the PDF highlight with it.
    const buildView = (text, keep) => new EditorView({
      parent: hostRef.current,
      state: EditorState.create({
        // NOT doc: '' any more. The sync plugin only OBSERVES future changes —
        // it never initialises — so a view built after the document has synced
        // must seed itself or it renders an empty file over a full one. The
        // original spelling got away with '' only because the first view exists
        // before the provider syncs, which is still true of the first call here
        // and false of every rebuild.
        doc: text.toString(),
        // Clamped, because the two documents are NOT the same length: the fork
        // holds the shared text plus this reader's unsent draft, so a caret
        // near the end of one can be past the end of the other. CodeMirror
        // throws on a selection outside the document.
        selection: keep ? {
          anchor: Math.min(keep.anchor, text.toString().length),
          head: Math.min(keep.head, text.toString().length),
        } : undefined,
        extensions: [
          lineNumbers(),
          highlightActiveLine(),
          // Prose wraps rather than scrolling off to the right. A paragraph in
          // a .tex or .md source is one logical line however long it runs, and
          // the alternative — a horizontal scrollbar under the sentence you are
          // reading — is the wrong default for a document editor. Line NUMBERS
          // still count document lines, not visual rows, so everything keyed on
          // a line (comment anchors, the log's file:line jumps, SyncTeX) is
          // unaffected.
          EditorView.lineWrapping,
          // NO history() here, and no historyKeymap below. CodeMirror's own
          // history is per-EDITOR: it undoes the last change this view saw,
          // which in a shared document includes changes yCollab applied from
          // the Y.Text — a coauthor's edit, and the very first transaction that
          // fills this empty doc from the synced text when you open a file.
          // Measured before this line existed: opening a file and pressing
          // Ctrl+Z once, having typed nothing, emptied the editor and flushed
          // the deletion to disk (131 bytes -> 0). yCollab already installs a
          // Y.UndoManager and calls addTrackedOrigin(syncConf) on it, so undo
          // is per-AUTHOR — it undoes your own last edit and nobody else's —
          // and it only ever needed the keymap to reach it.
          bracketMatching(),
          syntaxHighlighting(editorialHighlight, { fallback: true }),
          // .tex gets its real grammar up front; a code file's mode arrives by
          // dynamic import a tick later (see the effect below), and anything
          // with no mode simply stays plain text.
          // langRef, not a fresh default: a rebuilt view starts from the
          // compartment's INITIAL value, so a code file whose mode arrived by
          // dynamic import lost its highlighting the first time the EDIT /
          // SUGGEST switch rebuilt the view, and never got it back — the
          // import had already resolved, so nothing re-ran.
          langCompartment.of(langRef.current ?? (isTexPath(path) ? latex() : [])),
          // refusedRef, not a bare []: a rebuild starts from the compartment's
          // INITIAL value, so a view rebuilt after a 4415 came back EDITABLE
          // over the server's lossy decoding — which is not the file. The
          // TRAP comment above rebuildRef used to argue this could not happen
          // because suggest mode is refused for such files; that gate is set
          // when the refusal ARRIVES and does not cover a refusal that lands
          // while the mode is already on.
          readOnlyCompartment.of(refusedRef.current === 'encoding'
            ? [EditorView.editable.of(false), EditorState.readOnly.of(true)]
            : []),
          // Before yCollab, so a remote edit MAPS the tracked decorations
          // rather than arriving under a layer that was reconfigured wholesale.
          trackedField,
          draftField,
          // A click on a tracked change opens its card. The two halves are NOT
          // treated alike: the widget is not document text, so a press on it is
          // swallowed (the caret has nowhere to go inside it), while the
          // struck-through mark is over real bytes the author may well want to
          // put the caret into — that press opens the card AND falls through to
          // CodeMirror, or a suggestion would make the line it covers
          // unclickable.
          EditorView.domEventHandlers({
            mousedown(event) {
              const el = event.target?.closest?.('[data-hunk]');
              if (!el) return false;
              const onWidget = !!event.target?.closest?.('.cm-tc-ins');
              if (onWidget) event.preventDefault();
              latestRef.current.onTrackedClick?.(el.dataset.hunk,
                { x: event.clientX, y: event.clientY });
              return onWidget;
            },
          }),
          // yUndoManagerKeymap in place of historyKeymap: Mod-z / Mod-y /
          // Mod-Shift-z, routed to the Y.UndoManager rather than to
          // CodeMirror's per-view history. It goes before defaultKeymap so the
          // precedence is explicit rather than incidental.
          keymap.of([...yUndoManagerKeymap, ...defaultKeymap, ...searchKeymap, indentWithTab]),
          yCollab(text, provider.awareness),
          compartment.of([]),
          // report the selection so the PDF can highlight the matching box, and
          // separately flag a genuine LOCAL content change. y-sync.js applies
          // every Yjs-sourced change (a remote peer's edit, and — the case that
          // matters here — the very first transaction that fills this empty
          // CodeMirror doc from the synced Y.Text right after opening the
          // file) via view.dispatch({changes, annotations:[ySyncAnnotation...]}),
          // with no userEvent annotation. Only a transaction CodeMirror itself
          // attributes to user input (typing, paste, cut, drop, undo/redo)
          // carries one, so gating on it is what stops "untouched" flipping
          // to false the instant a file is merely OPENED, before anyone
          // types a key.
          EditorView.updateListener.of((u) => {
            if (u.docChanged && u.transactions.some((tr) => tr.annotation(Transaction.userEvent) !== undefined)) {
              latestRef.current.onDocChanged?.();
              // In suggest mode the same signal arms the draft's debounce. The
              // getter is deferred so the send reads the fork as it is when the
              // timer fires, not as it was when the key was pressed.
              if (fork) latestRef.current.onDraftEdit?.(path, () => fork.getText('content').toString());
            }
            if (!u.selectionSet && !u.docChanged) return;
            const r = u.state.selection.main;
            latestRef.current.onSelect?.({
              from: r.from, to: r.to, empty: r.empty,
              line: u.state.doc.lineAt(r.head).number,
            });
          }),
          EditorView.theme({
            '&': { height: '100%', fontSize: '13px' },
            '.cm-scroller': { fontFamily: "'IBM Plex Mono','SF Mono',Menlo,monospace", overflow: 'auto', lineHeight: '1.7' },
            '.cm-gutters': { paddingLeft: '8px' },
          }),
        ],
      }),
    });

    // No local `view` binding survives this point on purpose: after the first
    // rebuild it would name a destroyed view, and everything that reaches the
    // editor from here on is asynchronous. viewRef.current is the one answer to
    // "which view is current".
    viewRef.current = buildView(ytext);
    onViewReady?.(viewRef.current);

    // Rebuild against a different Y.Text, reusing the live provider. The two
    // halves must happen in ONE synchronous step: between destroying the old
    // view and the new one existing there is no observer on the text, so an
    // update landing in that window would be in the Y.Doc and not in
    // CodeMirror. Nothing here awaits.
    rebuildRef.current = (text) => {
      const old = viewRef.current;
      // Read off the OUTGOING view before it is destroyed.
      const keep = old ? { anchor: old.state.selection.main.anchor, head: old.state.selection.main.head } : null;
      const scrollTop = old ? old.scrollDOM.scrollTop : 0;
      const hadFocus = !!old?.hasFocus;
      const next = buildView(text, keep);
      viewRef.current = next;
      if (old) old.destroy();
      // Scroll is a DOM property rather than editor state, so it is restored
      // after the new view is in the document. Focus is only taken back if the
      // editor had it — stealing it from, say, the file rail would be worse
      // than losing it.
      next.scrollDOM.scrollTop = scrollTop;
      if (hadFocus) next.focus();
      onViewReady?.(next);
      // The decorations and gutter markers live in a compartment and a state
      // field the new view starts empty, so re-apply both against it.
      applyMarkers();
      applyTracked();
      return next;
    };

    // ---- the suggest-mode fork ----
    //
    // A second Y.Doc in the browser, seeded as a TRUE fork of the shared one
    // (applyUpdate of the shared state), so it holds every struct the shared
    // document has. That is what makes a coauthor's arriving edit merge into
    // the draft instead of conflicting with it, and what makes peers' carets
    // render in a fork-bound view.
    //
    // Measured before this was written, against the real socket with two
    // browser contexts, and each point is load-bearing:
    //   - local keystrokes are NOT broadcast, because the provider is bound to
    //     the SHARED doc and nothing subscribes the fork to it. The counter on
    //     shared.on('update') — the very event the provider sends from — stayed
    //     at zero for a whole typing session;
    //   - the forward carries an EXPLICIT origin. Y.UndoManager's default
    //     trackedOrigins is [null], so an unoriginated applyUpdate would put a
    //     coauthor's paragraph on YOUR undo stack;
    //   - seeding the fork and binding the view to it happen in ONE synchronous
    //     step. Between the applyUpdate and the new view existing there is no
    //     observer on the fork's text, so an update landing in that window
    //     would be in the fork and not in CodeMirror. Nothing below awaits.
    //
    // The fork gets its own clientID while the awareness keeps the shared
    // document's, which is what leaves the self-skip in the remote-selections
    // plugin correct. The known gap that follows from the same fact: a caret
    // sitting INSIDE your own unsent text names an item no peer has, so
    // createAbsolutePositionFromRelativePosition returns null there and the
    // peer draws no caret at all. Accepted and documented rather than closed —
    // see the design's "Fork spike results".

    // Redraw the marks over the reader's own unsent text.
    //
    // Deferred by a microtask rather than dispatched from the Y.Text observer
    // or from inside an update: the offsets come from Yjs while the decoration
    // is applied to CodeMirror, and the two are only guaranteed to agree once
    // the current update has finished — ySync writes one into the other, and
    // which way round depends on whether the change was local or remote. A
    // decoration built against the wrong one is out of range and throws.
    // Ranges are clamped for the same reason, cheaply, rather than trusted.
    let draftQueued = false;
    const drawDraftMarks = () => {
      if (draftQueued) return;
      draftQueued = true;
      queueMicrotask(() => {
        draftQueued = false;
        const view = viewRef.current;
        if (!view) return;
        const len = view.state.doc.length;
        if (!fork) {
          view.dispatch({ effects: setDraftMarks.of(Decoration.none) });
          return;
        }
        const forkText = fork.getText('content');
        const deco = [];
        for (const r of localRanges(forkText, fork.clientID)) {
          const from = Math.min(r.from, len);
          const to = Math.min(r.to, len);
          if (to > from) deco.push(draftMark.range(from, to));
        }
        // What the reader removed, drawn back in where the gap is. sharedIdx is
        // rebuilt on remote updates only — see buildSharedIndex on why.
        if (sharedIdx) {
          for (const d of localDeletions(forkText, sharedIdx)) {
            const at = Math.min(d.at, len);
            deco.push(Decoration.widget({ widget: new DraftDeletion(d.text), side: -1 }).range(at));
          }
        }
        // sort: true, not a RangeSetBuilder — a widget at the same offset as a
        // mark's edge is exactly the interleaving a builder refuses.
        view.dispatch({ effects: setDraftMarks.of(Decoration.set(deco, true)) });
      });
    };

    const enterSuggest = () => {
      if (fork) return;
      // Never fork a document that has not synced. Before the first sync frame
      // `ydoc` is EMPTY, so the fork would be empty too and `draftText()` would
      // report '' — indistinguishable from a draft in which the person had
      // deliberately emptied the file, and on a slow link that '' was filed as
      // a change-set proposing to delete the whole thing. App keeps the SUGGEST
      // half of the switch disabled until `onSynced`, so this is the second
      // line of defence rather than the only one.
      if (!synced) return;
      fork = new Y.Doc();
      Y.applyUpdate(fork, Y.encodeStateAsUpdate(ydoc));
      const forkText = fork.getText('content');
      // Restore the draft this person already has on this path, if any.
      // Without it the fork holds the shared text, and the first debounced save
      // would send that as their proposed content — erasing every suggestion
      // they had already made on this file. See suggestFork.js.
      const edits = seedEdits(forkText.toString(), latestRef.current.draftHunks ?? []);
      if (edits.length) {
        fork.transact(() => {
          for (const e of edits) {              // already bottom-up
            if (e.to > e.from) forkText.delete(e.from, e.to - e.from);
            if (e.insert) forkText.insert(e.from, e.insert);
          }
        }, REMOTE);                             // not the user's own undo history
      }
      // No origin filter, and that is not an oversight: while suggest mode is
      // on, the view is bound to the FORK, so nothing local writes to the
      // shared doc and every update arriving here is a peer's. The `fork`
      // null-check is the real guard — leaveSuggest clears it before the
      // unsubscribe returns, and an update delivered in that window would
      // otherwise be applied to a doc that is about to be destroyed.
      const onShared = (u) => {
        if (!fork) return;
        Y.applyUpdate(fork, u, REMOTE);
        // The shared side moved, so the index built from it is stale. This is
        // the ONLY thing that invalidates it, which is why it is cached: a
        // coauthor's edit is orders of magnitude rarer than a keystroke, and
        // building it costs ~5.8 ms against 0.7 ms for the per-keystroke half.
        sharedIdx = buildSharedIndex(ydoc.getText('content'));
        drawDraftMarks();
      };
      ydoc.on('update', onShared);
      unforward = () => ydoc.off('update', onShared);
      rebuildRef.current?.(forkText);
      // Once for the seeded draft, then on every change to the fork —
      // the reader's keystrokes AND a coauthor's edit merging in, which moves
      // the reader's ranges even though it adds none.
      sharedIdx = buildSharedIndex(ytext);
      forkText.observe(drawDraftMarks);
      unobserveDraft = () => forkText.unobserve(drawDraftMarks);
      drawDraftMarks();
    };

    const leaveSuggest = () => {
      if (!fork) return;
      flushRef.current?.();          // before anything is torn down
      unobserveDraft?.();
      unobserveDraft = null;
      sharedIdx = null;
      unforward?.();
      unforward = null;
      // Cleared BEFORE the rebuild, so the forward's null-check is already
      // false for anything still in flight, and destroyed AFTER it, so the
      // view is never bound to a destroyed doc even for one statement.
      const dead = fork;
      fork = null;
      rebuildRef.current?.(ytext);
      dead.destroy();
    };

    // Hand the draft UP while `path` and the fork are still in scope. Every
    // point that can lose a draft calls this — leaving the mode, switching
    // file, unmounting — and each of those tears something down, so nothing
    // here may depend on React state, on a ref the remount has repointed, or
    // on cleanup ordering across components. `path` is this effect's own.
    //
    // Only when the draft actually DIFFERS from the shared text. Entering and
    // leaving SUGGEST without typing would otherwise PUT the file back at
    // itself and open an empty change-set on it, and a fork built before the
    // provider synced reports '' — which the route would faithfully record as
    // "delete everything in this file".
    const flushFork = (opts) => {
      if (!fork) return;
      const text = fork.getText('content').toString();
      if (text === ytext.toString()) return;
      latestRef.current.onDraftFlush?.(path, text, opts);
    };
    flushRef.current = flushFork;

    suggestRef.current = {
      enter: enterSuggest,
      leave: leaveSuggest,
      text: () => fork?.getText('content').toString() ?? null,
    };

    // Non-TeX files: fetch the stream mode, then reconfigure. `alive` guards the
    // case where the user clicks away before the chunk lands — dispatching into
    // a destroyed view throws.
    let alive = true;
    if (!isTexPath(path)) {
      loadLanguage(path)?.then((lang) => {
        langRef.current = lang;      // so a later rebuild starts with it
        if (alive && viewRef.current) viewRef.current.dispatch({ effects: langCompartment.reconfigure(lang) });
      }).catch(() => { /* no highlighting is a fine outcome; plain text still edits */ });
    }
    // markers can only bind once the initial Yjs sync fills the doc — and the
    // same is true of tracked changes, whose offsets are into that same text
    provider.on('synced', () => {
      synced = true;
      latestRef.current.onSynced?.();
      setTimeout(() => { applyMarkers(); applyTracked(); }, 50);
    });

    // 4404 = the server dropped this file's doc because the file is gone. The
    // provider reconnects on every other close code, and a reconnect would push
    // this replica back into a fresh server doc and resurrect the file on disk.
    let gone = false;
    provider.on('connection-close', (event) => {
      if (event?.code !== 4404 || gone) return;
      gone = true;
      provider.disconnect();   // clears shouldConnect, so no reconnect is scheduled
      latestRef.current.onGone?.(path);
    });

    return () => {
      // FIRST, before anything is torn down: this is the file-switch and the
      // unmount, and after this statement the fork is gone. App cannot do it
      // from its own cleanup — `key` remounts this component on a file change,
      // so its editor ref already points at the next file.
      flushRef.current?.();
      flushRef.current = null;
      alive = false;
      dropped = true;
      rebuildRef.current = null;
      // Before the provider goes: the forward is a subscription ON the shared
      // doc, and the fork is only meaningful while that doc is alive.
      unobserveDraft?.();
      unforward?.();
      fork?.destroy();
      suggestRef.current = null;
      // Whichever view is CURRENT, not the one built first: a rebuild replaces
      // it, and destroying the original would leave the live one attached to a
      // provider this cleanup is about to destroy.
      viewRef.current?.destroy();
      viewRef.current = null;
      // Tell the caller too. It holds its own reference (onViewReady above) and
      // clearing this one does not clear that one, so App went on reading a
      // destroyed view's frozen selection after this component unmounted.
      onViewReady?.(null);
      provider.destroy();
      ydoc.destroy();
    };
  }, [projectId, path]);

  // Entering and leaving suggest mode rebuild the view; the socket stays up.
  //
  // Declared AFTER the main effect on purpose. React runs effects in source
  // order, so suggestRef is populated by the time this one first fires, and on
  // unmount the main effect's cleanup — which tears the fork down — runs
  // first. It also re-fires when the file changes, which is what returns a
  // newly mounted editor to EDIT even if the caller has not reset its flag
  // yet: `fork` is null in the fresh effect, so `leave` is a no-op and the
  // view stays bound to the shared text.
  useEffect(() => {
    if (!suggestRef.current) return;
    if (suggest) suggestRef.current.enter();
    else suggestRef.current.leave();
  }, [suggest, projectId, path]);

  // Refresh markers when the anchors actually change. The caller rebuilds this
  // array every render, so depending on its identity would dispatch a CM6
  // reconfigure on every keystroke; the signature only moves on real changes.
  const sig = (comments ?? []).map((t) => `${t.line}:${t.end_line ?? ''}`).join(',');
  useEffect(() => { applyMarkers(); }, [sig]);

  // Same shape for the tracked changes, and the same reason: the caller
  // rebuilds this array on every render, so depending on its identity would
  // dispatch a new range set on every keystroke — throwing away the mapped
  // positions the StateField exists to keep.
  // The proposed TEXT is part of the signature, not only the span: a hunk id is
  // deliberately stable across a revision (proposals.js anchors it), so an agent
  // reworking what it proposes at the same base lines would otherwise leave the
  // old wording underlined for ever.
  const tsig = (tracked ?? [])
    .map((h) => `${hunkKey(h)}:${h.from}-${h.to}:${h.conflict ? 'x' : ''}:${h.inserted}`).join('\0');
  useEffect(() => { applyTracked(); }, [tsig]);

  return (
    <>
      {syncRefusal && (
        <div className="sync-refusal" role="status">
          {/* The refusal path above sets shouldConnect = false and disconnects,
              so nothing typed here — including a deletion — reaches the server
              from this point on; reopening the file would only mount a fresh
              Y.Doc from the server's still-oversized copy and discard whatever
              was typed after the refusal. setTextContent (FILES upload, an
              agent's write_file, a proposal apply) writes straight to the
              server's copy and carries no character ceiling, so it is the
              recovery that actually reaches the document from here — and it is
              the recovery for the encoding case too, which is why both
              sentences name the same two routes. */}
          {syncRefusal.kind === 'auth' ? (
            /* The server cannot say which of the two it was, so neither do we.
               "Signed out" is the word the rest of the app uses for a session
               that ended (ACCOUNT panel), and reloading lands on the login
               screen, since /api/auth/me fails the same way this socket did. */
            <><b>Not saving.</b> You no longer have access to this file — you were signed out,
            or your account was removed from this project. Anything typed here since is not
            saved. Reload the page to sign in again.</>
          ) : (
            <><b>Not saving.</b> {syncRefusal.reason} {syncRefusal.kind === 'encoding' ? (
              <>This is a read-only view of those bytes decoded as UTF-8, so each byte that is
              not valid UTF-8 shows as “�” — the file itself is unchanged. Replace it with a
              UTF-8 version (FILES panel upload, or an agent) to edit it here.</>
            ) : (
              <>This editor is disconnected, so further edits here — including deletions — will
              not reach the server. Replace the file with a shorter version (FILES panel upload,
              or an agent) instead of editing here.</>
            )}</>
          )}
        </div>
      )}
      <div className="editor-host" ref={hostRef} />
    </>
  );
});

export default Editor;
