// Minimal y-websocket-compatible sync server (sync + awareness protocol),
// implemented directly on y-protocols so we control rooms and persistence.
import { WebSocketServer } from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { existsSync } from 'node:fs';
import { getDoc } from './ydocs.js';
import { safePath, NOT_UTF8 } from './store.js';
import { event } from './events.js';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

// y-protocols/sync's own message types. Named here because this module now
// dispatches them itself rather than handing the decoder to readSyncMessage —
// see acceptUpdate below for why.
const SYNC_STEP1 = 0;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;

// The ceiling on one document, in characters. This is the bound the sync socket
// can actually enforce, and it is a CEILING rather than a rate: a document can
// never exceed it, however many updates arrive.
//
// It is not the project byte budget (TEXFLEET_PROJECT_MAX_BYTES). That one is
// enforced at the three surfaces that can refuse a write before it happens, and
// it cannot reach this path: measuring a project's bytes means walking its tree,
// and converting this document to UTF-8 to weigh it is O(n) per keystroke.
// Characters are what a Y.Text can report in O(1), so characters are what this
// counts. 5,000,000 is far above any real manuscript — a 36-page paper is
// ~150,000 — and far below the 1,250,000 characters one connection added in two
// seconds when nothing bounded it at all.
const DOC_MAX_CHARS = Number(process.env.TEXFLEET_DOC_MAX_CHARS ?? 5_000_000);

// What an update would add to the document, without integrating it. Every
// struct an update carries costs at least one unit, whatever it holds: the
// unit is a character of text for a live run, and ONE for a deleted run however
// many characters it once held. Y.decodeUpdate parses the structs without
// touching the document — measured at 0.005 ms for a keystroke update and
// 0.235 ms for a 200 KB one, so it is affordable on the message path where
// re-applying to a scratch document would not be.
//
// The floor is the point. This weighed characters alone, and a deleted run was
// worth zero — rightly for its characters, since an offline replica that pasted
// 500 characters and undid sends one ContentDeleted:500 struct and crediting the
// 500 refused it 4400 and lost its edits. But a struct is ~200 bytes of heap
// however few characters it stands for, and a client that picks where to insert
// can make every character its own struct. Measured: insert(0,'x') 20,000 times
// and delete them, and the frame is 20,000 ContentDeleted structs, ~170 KB on the
// wire, weighing 0 — accepted, broadcast, written to the ydoc/ sidecar, and
// repeatable for ever. So a deleted run weighs 1 and a live one max(1, chars),
// and the document can never hold more structs than the ceiling has units.
//
// SPLIT_ALLOWANCE is the rest of what an insert can cost. Integrating an Item
// cuts the struct its origin points into and the one its right origin points
// into, and cutting a deleted run in two turns one unit into two. Cutting a live
// run costs nothing (its characters are shared out), so two per Item is the
// most an insert can add beyond its own weight.
//
// Deletions are deliberately not credited. They live in the update's delete
// set, they may refer to items this document has already removed or has never
// seen, and counting them would let a crafted update claim a refund it is not
// owed. Ignoring them can only ever OVER-estimate the growth, and it leaves a
// pure deletion at exactly zero — which is what keeps the rule grow-only, and
// soundly so: deleting from a live run of L characters leaves at most
// a + 1 + b <= L units, so no deletion ever raises the weight. The struct's own
// `deleted` flag is NOT the test for a deleted run here: decodeUpdate parses
// without integrating, so it reads false on exactly these structs.
const SPLIT_ALLOWANCE = 2;
export function updateWeight(update) {
  let n = 0;
  for (const st of structsOf(update)) {
    if (st instanceof Y.GC) { n += 1; continue; }
    if (!(st instanceof Y.Item)) continue;      // Skip: a gap, it holds nothing
    n += runWeight(st.content) + SPLIT_ALLOWANCE;
  }
  return n;
}

// One unit for a deleted run, max(1, characters) for a live one. Shared by
// updateWeight and docWeight, so the two cannot price a struct differently.
function runWeight(content) {
  if (content instanceof Y.ContentDeleted) return 1;
  const len = content?.getLength?.();
  return typeof len === 'number' && len > 1 ? len : 1;
}

// One decode per inbound update, shared by unsupportedContent and
// updateWeight: both run on the message path, and an 8 MiB frame is worth
// parsing once. Keyed on the update's own Uint8Array, so nothing outlives it.
const decoded = new WeakMap();
function structsOf(update) {
  let structs = decoded.get(update);
  if (!structs) {
    structs = Y.decodeUpdate(update).structs;
    decoded.set(update, structs);
  }
  return structs;
}

// The one shared type this product edits; ydocs.js and Editor.jsx both name it.
const TEXT_ROOT = 'content';

// Why an update carries something a text document never holds, or null.
//
// getLength() is a CHARACTER count only for ContentString. Every other content
// kind reports 1 however much it carries — measured with this repo's yjs, a
// 1,000,000-character map value, a 1 MB embed and a 1 MB Uint8Array each
// weighed 1 — and a struct's POSITION carries bytes too: a map key (parentSub)
// and a root-type name (a string parent) each weigh nothing at all. So the
// ceiling above could be walked past 8 MiB a frame, for ever: broadcast to
// every peer, written to the ydoc/ sidecar, held in memory. Weighing each kind
// by its real size was the alternative, and it would have to be mirrored in
// docWeight for every kind yjs has or adds; a positive list cannot fall behind.
//
// What the editor actually sends — y-codemirror over getText('content'),
// typing, pasting, deleting, undo and redo — decodes as ContentString and
// ContentDeleted Items whose parent is either null (inherited from an origin,
// the ordinary case) or the root name 'content' (no origin at all), with no
// parentSub, plus GC and Skip structs that hold no content. Anything else is
// refused. Passing this list is not the same as being free: a ContentDeleted
// run or a GC struct is still a struct the server keeps, and updateWeight
// charges each one at least a unit — the list decides WHAT may come in, the
// ceiling how much. The parent test is enough to keep every OTHER shared type out, even
// though decodeUpdate shows a parent only for a struct with no origin: a
// struct with an origin lands in its origin's parent, so the first struct of
// any other type is necessarily one with no origin, and that is the one
// refused.
export function unsupportedContent(update) {
  for (const st of structsOf(update)) {
    if (st instanceof Y.GC || st instanceof Y.Skip) continue;
    if (!(st instanceof Y.Item)) return 'an unknown struct';
    const c = st.content;
    if (!(c instanceof Y.ContentString) && !(c instanceof Y.ContentDeleted)) {
      return `${c?.constructor?.name ?? 'unknown'} content`;
    }
    if (st.parent !== null && st.parent !== TEXT_ROOT) {
      return typeof st.parent === 'string' ? 'a shared type other than the document text' : 'a nested shared type';
    }
    if (st.parentSub !== null) return 'a map entry';
  }
  return null;
}

// The WHOLE document, not just getText('content'), priced exactly as
// updateWeight prices an update: every struct in the store, a deleted one at 1.
// The ceiling used to be projected against the content text alone — so an
// insert into any other shared type weighed its full length while `current`
// stayed at the manuscript's length and never moved: unbounded growth through
// the guard that exists to stop it. Other shared types are now also refused at
// the door (unsupportedContent), but the walk still covers the whole store
// because a document rebuilt from a ydoc/ sidecar written before that refusal
// existed can hold anything.
//
// Deleted items used to be skipped here, which made tombstones free twice over:
// the update was weighed at 0 and the walk agreed. They count 1 now, so the
// figure falls by a deletion's characters less one per deleted run — it still
// falls, which keeps an over-budget document fixable from inside the app, but
// it never falls below the number of structs the document holds.
//
// Walking the struct store is O(structs), on the one event loop that serves
// every editor, every compile and every MCP call. Measured: 1.89 ms at 50,000
// structs and 4.31 ms at 250,000, against 0.004 ms for decodeUpdate on a
// keystroke. Every struct weighs at least 1, so the walk is bounded by the
// ceiling itself; it is still too slow to run per inbound message, so it does
// not — see updateRefusal.
function docWeight(doc) {
  let n = 0;
  for (const structs of doc.store.clients.values()) {
    for (const st of structs) {
      if (st instanceof Y.GC || st.deleted) n += 1;
      else if (st instanceof Y.Item) n += runWeight(st.content);
    }
  }
  return n;
}

// Per-document accounting, so the walk above is not on the message path.
//
// `weight` is an UPPER bound on docWeight(doc), and `exact` says it was measured
// rather than estimated and nothing has changed since. It is charged from the
// document's own transactions (afterTransaction), not from the socket, so a
// write_file, a git pull or an accepted proposal is counted the same as a
// keystroke: each transaction adds what its new structs weigh plus
// SPLIT_ALLOWANCE per Item, and is credited nothing — a deletion never raises
// the true figure (see updateWeight), and crediting the content text's lost
// characters, as this once did, credited the characters while the deleted runs
// they left behind went uncharged. That is the insert-then-delete refund: 20,000
// one-character inserts weighed going in, refunded by the next frame's delete,
// and the 20,000 structs kept. Over-estimating is safe: an estimate refuses
// early, never late, and the exact walk below replaces it before anyone is
// refused on it.
//
// afterTransaction runs before yjs merges adjacent structs, so the new structs
// are still the ones the transaction made; a merge only ever lowers the weight.
// A WeakMap keyed on the Y.Doc, because dropDoc destroys the doc and this table
// must not hold it alive; the listener goes with the doc.
const budget = new WeakMap(); // Y.Doc -> { weight, exact }

function budgetFor(doc) {
  let st = budget.get(doc);
  if (st) return st;
  // Once per document, not per message. A doc rebuilt from its ydoc/ sidecar
  // arrives with whatever structure it was left with, so the starting figure
  // has to be measured rather than assumed.
  st = { weight: docWeight(doc), exact: true };
  budget.set(doc, st);
  doc.on('afterTransaction', (tr) => {
    let added = 0;
    tr.afterState.forEach((clock, client) => {
      const from = tr.beforeState.get(client) ?? 0;
      if (clock === from) return;
      const structs = doc.store.clients.get(client) ?? [];
      let i = 0;
      try { i = Y.findIndexSS(structs, from); } catch { /* charge the whole client: an over-estimate */ }
      for (; i < structs.length; i++) {
        const s = structs[i];
        added += s instanceof Y.Item ? (s.deleted ? 1 : runWeight(s.content)) + SPLIT_ALLOWANCE : 1;
      }
    });
    if (added > 0 || tr.deleteSet.clients.size > 0) st.exact = false;
    st.weight += added;
  });
  return st;
}

// yjs does not integrate a struct whose predecessor or origin it has not seen,
// nor apply a deletion of items it does not have: it parks them in
// store.pendingStructs / store.pendingDs, re-merges them on every later apply,
// and writes them into encodeStateAsUpdate — so into the ydoc/ sidecar and into
// the sync step 2 every newly connecting peer receives — while docWeight never
// sees them, because it walks integrated structs. So a clock gap, or a delete
// set naming a client nobody has, was unbounded growth past the ceiling by a
// second door: measured, 1,000,000 characters parked behind a four-character
// gap, and a 190 KB delete set of unknown items, each kept and served back in
// full.
//
// Some parking is legitimate and must not cost anything, though. y-websocket
// relays updates between tabs of one browser over a BroadcastChannel, so tab B
// can type against tab A's edit before A's own socket has delivered it here;
// yjs parks B's keystroke for the few milliseconds until A's arrives and then
// integrates both. That is a few keystrokes, so the bound is a size, not zero.
const PENDING_MAX_BYTES = 64 * 1024;

// Over the bound: discard what is parked and report it. Discarding is safe
// because none of it was ever integrated, broadcast or counted; the caller
// then sends the client away to resync, which is what recovers a legitimate
// replica's edits.
function dropExcessPending(doc) {
  const store = doc.store;
  const size = (store.pendingStructs?.update?.length ?? 0) + (store.pendingDs?.length ?? 0);
  if (size <= PENDING_MAX_BYTES) return 0;
  store.pendingStructs = null;
  store.pendingDs = null;
  return size;
}

// The same shape as store.js's projectOverBudget, and for the same reason: the
// first test is what makes it GROW-ONLY. An update that adds no struct — a pure
// deletion — is always allowed, so deleting text out of an over-budget document
// still works; otherwise a document that crossed the line would be frozen at
// the size that broke it, with no way back.
function updateRefusal(doc, update) {
  if (!DOC_MAX_CHARS || DOC_MAX_CHARS <= 0) return null;
  const inserted = updateWeight(update);
  if (inserted === 0) return null;
  const st = budgetFor(doc);
  let current = st.weight;
  let projected = current + inserted;
  if (projected <= DOC_MAX_CHARS) return null;
  // The cheap figure says this would breach — and it is an over-estimate, so it
  // may be wrong in the client's favour. Nobody is turned away on a guess: pay
  // for the exact answer, and keep it. `exact` means nothing has changed since
  // the last walk, so a client retrying the same refusal costs no second one.
  if (!st.exact) {
    current = st.weight = docWeight(doc);
    st.exact = true;
    projected = current + inserted;
    if (projected <= DOC_MAX_CHARS) return null;
  }
  return `this document weighs ${current} (its characters, plus one for each deleted run it keeps) and that change would take it to ${projected}, over the ${DOC_MAX_CHARS} limit (TEXFLEET_DOC_MAX_CHARS). Delete something first — a change that adds nothing is always allowed.`;
}

// How much may sit unsent for one peer before that peer is dropped. Every
// broadcast used to be a bare send, so a member who opened a socket and stopped
// reading made the server queue every update to that file for them, in memory,
// without limit. The test is made BEFORE a send rather than after it, so a
// single large frame — the initial state of a document at the character ceiling
// is ~15 MB of UTF-8 at worst — always goes out; what is bounded is a backlog
// that keeps growing because nothing drains it.
// Bytes a client may send before its connection is set up (sync step 1 and an
// awareness frame are a few hundred bytes; see holdEarly in the connection handler).
const EARLY_MAX_BYTES = 1024 * 1024;
const SEND_BACKLOG_MAX = 32 * 1024 * 1024;

function send(conn, buf) {
  if (conn.readyState !== 1) return;
  if (conn.bufferedAmount > SEND_BACKLOG_MAX) {
    // terminate, not close: a close frame would queue behind the same backlog.
    // The code the client sees is 1006, which y-websocket reconnects on, and a
    // reconnect resyncs from both sides' state vectors, so a peer that was
    // merely slow loses nothing.
    const room = conn.tfRoom ?? {};
    console.warn(`[sync] dropped a peer on ${room.projectId}/${room.filePath} that stopped reading (${conn.bufferedAmount} bytes unsent)`);
    event('sync_peer_dropped', { project_id: room.projectId, path: room.filePath, buffered: conn.bufferedAmount });
    try { conn.terminate(); } catch { /* already gone */ }
    return;
  }
  conn.send(buf, { binary: true });
}

// Awareness is presence — each editor's name, colour and cursor — and it rides
// the same socket as the document with none of the document's bounds. It went
// straight to applyAwarenessUpdate: up to maxPayload (8 MiB) of client JSON a
// frame, parsed synchronously, kept, re-encoded for every peer and handed to
// every joiner, under any client ids the sender chose. Measured with this
// repo's y-protocols: one 6.66 MiB frame of a million `{}` states held 171 MB
// and blocked the event loop for 1.5 s, and nothing left when its socket did,
// because the close cleanup filtered on a `.conn` property no state ever has
// (states are the client's own JSON), so presence lingered for y-protocols'
// 30 s outdated timer and any socket could overwrite or remove any other's.
//
// What an editor actually sends: its own state (well under 1 KB — a name, two
// colours, a cursor as two relative positions) under its own client id, and,
// because y-websocket's client relays EVERY awareness change it sees, an echo
// of each peer's state back. Those echoes are why nothing below closes the
// socket: a refusal any legitimate editor can trigger would put it in
// y-websocket's ~100 ms reconnect loop. Refused entries are dropped instead,
// and the sender gains nothing by repeating them.
//
// - A frame over AWARENESS_MAX_BYTES is dropped unparsed.
// - An update applied or broadcast carries each client id once (the latest
//   entry), so a frame costs at most AWARENESS_MAX_CLIENTS states to re-send,
//   however often it repeats an id.
// - A state over AWARENESS_STATE_MAX_BYTES, or one that is not a JSON object
//   or null, is dropped.
// - Each client id is OWNED by the socket that introduced it, and only that
//   socket's entries for it are applied. An entry for an id another socket
//   owns (an echo, or an attempt to overwrite or remove its presence) is
//   dropped, as is an entry for the server's own id.
// - A socket introduces at most AWARENESS_MAX_CLIENTS ids for its lifetime
//   (an editor introduces one), and removing an id nobody owns does nothing —
//   y-protocols would otherwise keep a clock for it for ever.
// - On close, the socket's ids are removed (and broadcast as removed), and a
//   little later their clocks are forgotten. Not at once: until the removal
//   has reached every peer, one of them may still echo the old state, and the
//   retained clock is what makes that echo a no-op instead of a ghost cursor
//   claimed by the echoer.
export const AWARENESS_MAX_BYTES = 64 * 1024;
export const AWARENESS_STATE_MAX_BYTES = 8 * 1024;
export const AWARENESS_MAX_CLIENTS = 4;
const AWARENESS_FORGET_MS = 60_000;

// Apply one awareness frame from `conn`, keeping only what it may change.
// Returns why something was dropped, or null. Malformed bytes or JSON throw,
// which the message handler answers with 1003 as it does any corrupt frame.
function applyAwareness(entry, conn, update) {
  if (update.length > AWARENESS_MAX_BYTES) return `a ${update.length}-byte frame (at most ${AWARENESS_MAX_BYTES})`;
  const { awareness } = entry;
  const owners = (entry.awarenessOwners ??= new Map());
  const mine = (conn.tfAwarenessIds ??= new Set());
  const dec = decoding.createDecoder(update);
  const kept = new Map(); // id -> [clock, json]: each id ONCE, see below
  const claims = new Set();
  let dropped = null;
  const n = decoding.readVarUint(dec);
  for (let i = 0; i < n; i++) {
    const id = decoding.readVarUint(dec);
    const clock = decoding.readVarUint(dec);
    const at = dec.pos;
    const json = decoding.readVarString(dec);
    const owner = owners.get(id);
    if ((owner && owner !== conn) || id === awareness.clientID) continue; // not this socket's
    if (dec.pos - at > AWARENESS_STATE_MAX_BYTES) { dropped ??= `a state over ${AWARENESS_STATE_MAX_BYTES} bytes`; continue; }
    const state = JSON.parse(json);
    if (state !== null && (typeof state !== 'object' || Array.isArray(state))) { dropped ??= 'a state that is not an object'; continue; }
    if (!owner) {
      if (state === null) continue;
      if (!claims.has(id) && mine.size + claims.size >= AWARENESS_MAX_CLIENTS) {
        dropped ??= `more than ${AWARENESS_MAX_CLIENTS} client ids on one socket`;
        continue;
      }
      claims.add(id);
    }
    // The entry y-protocols would leave standing, applied in order, stands for
    // all of them: the highest clock, or at an equal clock a removal (which it
    // lets through). Listed once per entry instead, an id came back from
    // y-protocols once per entry in `updated`, and the broadcast wrote its
    // current state that many times: ~7,600 rising clocks and one 8 KiB state
    // in a 53 KB frame sent 61 MB to every peer (measured).
    const prev = kept.get(id);
    if (!prev || clock > prev[0] || (clock === prev[0] && state === null)) kept.set(id, [clock, json]);
  }
  if (kept.size === 0) return dropped;
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, kept.size);
  for (const [id, [clock, json]] of kept) {
    encoding.writeVarUint(enc, id);
    encoding.writeVarUint(enc, clock);
    encoding.writeVarString(enc, json);
  }
  awarenessProtocol.applyAwarenessUpdate(awareness, encoding.toUint8Array(enc), conn);
  // Owned only if it actually landed: y-protocols ignores an entry whose clock
  // is not newer than the one it holds, which is what a late echo of a departed
  // peer's state is.
  for (const id of claims) {
    if (awareness.states.has(id)) { owners.set(id, conn); mine.add(id); }
  }
  return dropped;
}

// The close half: remove what `conn` introduced, then forget the clocks.
function releaseAwareness(entry, conn) {
  const ids = [...(conn.tfAwarenessIds ?? [])];
  if (ids.length === 0) return;
  const { awareness } = entry;
  const owners = entry.awarenessOwners;
  for (const id of ids) if (owners?.get(id) === conn) owners.delete(id);
  conn.tfAwarenessIds.clear();
  awarenessProtocol.removeAwarenessStates(awareness, ids, null);
  const t = setTimeout(() => {
    for (const id of ids) {
      if (!owners?.has(id) && !awareness.states.has(id)) awareness.meta.delete(id);
    }
  }, AWARENESS_FORGET_MS);
  t.unref?.();
}

// A filename may legitimately contain a bare '%' (e.g. "results-50%.tex").
// decodeURIComponent throws URIError on those, so fall back to the raw string.
function safeDecodeURIComponent(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// One broadcast handler pair per doc entry, not per connection: with N editors
// on a file, per-connection handlers turned every keystroke into N x N sends.
function ensureBroadcast(entry) {
  if (entry.bcast) return;
  const { doc, awareness } = entry;
  const onDocUpdate = (update, origin) => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeUpdate(enc, update);
    const buf = encoding.toUint8Array(enc);
    for (const c of entry.conns) if (c !== origin) send(c, buf);
  };
  const onAwarenessUpdate = ({ added, updated, removed }) => {
    // Each id once: encodeAwarenessUpdate writes an id's whole current state
    // per listing (applyAwareness already collapses a frame; this is the floor).
    const changed = [...new Set(added.concat(updated, removed))];
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_AWARENESS);
    encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(awareness, changed));
    const buf = encoding.toUint8Array(enc);
    for (const c of entry.conns) send(c, buf);
  };
  doc.on('update', onDocUpdate);
  awareness.on('update', onAwarenessUpdate);
  entry.bcast = { onDocUpdate, onAwarenessUpdate };
}

function releaseBroadcast(entry) {
  if (!entry.bcast || entry.conns.size > 0) return;
  entry.doc.off('update', entry.bcast.onDocUpdate);
  entry.awareness.off('update', entry.bcast.onAwarenessUpdate);
  entry.bcast = null;
}

// Split the room once, so the upgrade handler and the connection handler agree.
function splitRoom(reqUrl, pathPrefix) {
  const url = new URL(reqUrl, 'http://x');
  if (!url.pathname.startsWith(pathPrefix)) return null;
  const room = safeDecodeURIComponent(url.pathname.slice(pathPrefix.length));
  const slash = room.indexOf('/');
  if (slash < 0) return null;
  return { projectId: room.slice(0, slash), filePath: room.slice(slash + 1) };
}

// L13: a cross-origin WebSocket. WebSockets are not subject to CORS, and the
// only thing standing between a hostile page and this socket was the session
// cookie's SameSite=Lax — which separates SITES, not ORIGINS: a page on another
// port of the same host, or on a sibling subdomain of the same registrable
// domain, is same-site and its cookies are sent. That is full read/write on
// every project the victim can reach.
//
// A browser always sends Origin on a WebSocket handshake and cannot forge it; a
// non-browser client (a script, a test) sends none. So: no Origin, allow —
// nothing was riding on ambient credentials. Origin present, it must be this
// host or one the operator listed in TEXFLEET_ORIGIN.
// Exported, because the REST surface needs the SAME rule and two definitions of
// "an allowed origin" is exactly the drift this codebase refuses elsewhere for
// redactSecrets, setGitRemote and isTextPath. It lives here because this is
// where the reasoning above is written down.
export function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const allowed = (process.env.TEXFLEET_ORIGIN ?? '').split(',').map((o) => o.trim()).filter(Boolean);
  if (allowed.includes(origin)) return true;
  // Host, not origin-with-scheme: a Host-rewriting proxy would otherwise refuse
  // everything, and the shipped nginx example sets `proxy_set_header Host $host`
  // precisely so this comparison works. The scheme is deliberately not compared
  // — behind TLS termination the server sees plain http for itself and could
  // never match an https Origin without trusting a forwarded header.
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

// Decline an upgrade with a real HTTP response, then destroy. `close()` on an
// established socket starts a CLOSING HANDSHAKE and waits for the peer's reply
// (ws's closeTimeout is 30 s), so a peer that never answers kept reading for
// half a minute after being refused.
function refuseUpgrade(socket, code, reason) {
  try {
    socket.write(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch { /* peer already gone */ }
  socket.destroy();
}

const RECHECK_MS = 60_000;

// How many CONSECUTIVE recheck errors a socket may survive before it is
// dropped. Three, so a hiccup is absorbed and a sustained failure still ends
// the session inside about three minutes.
const AUTH_ERROR_TOLERANCE = 3;

// `authorize` returning false and `authorize` THROWING are not the same answer,
// and once 4401 became terminal in the client (Editor.jsx stops reconnecting on
// it and shows "your session ended") conflating them turned a transient
// database error into a permanent one.
//
// index.js's authorizer is two queries — userFromSession then isMember — and on
// Postgres they go through a pool that is deliberately max=1, so a hiccup there
// is a live shape rather than a hypothetical. Before 4401 was terminal, a throw
// cost a reconnect loop that healed itself; after it, the same throw closes
// every open editor on the instance with a banner nothing but a page reload
// clears, and anything typed after the close never reaches the server.
//
// So the three outcomes are named, and the callers below choose a close code
// per outcome: 'denied' is terminal (4401), 'error' is retryable (1011, which
// Editor.jsx does not treat as terminal, so y-websocket reconnects and the
// upgrade handler re-asks the question properly).
//
// Exported so the regression suite can pin the three-way answer directly: the
// distinction is one `catch` away from collapsing back into a boolean, and a
// test that only reads the source cannot tell a rewritten one from this.
export async function authorizeOutcome(authorize, req, projectId) {
  try {
    return (await authorize(req, projectId)) ? 'ok' : 'denied';
  } catch {
    return 'error';
  }
}

export function attachSyncServer(httpServer, pathPrefix = '/sync/', authorize = () => true) {
  const live = new Set();   // every established connection, for re-authorization
  // An explicit maxPayload. ws defaults to 104_857_600 (100 MiB) and buffers
  // fragments toward that ceiling whether or not a 'message' listener has been
  // attached yet — so before this, an UNAUTHENTICATED peer could hold ~100 MiB
  // per connection, with no connection cap, against the single process that
  // hosts every live editing session. A Yjs update for a text file is orders of
  // magnitude below this; 8 MiB is generous for the initial state of a very
  // large document.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

  httpServer.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return socket.destroy(); }
    if (!url.pathname.startsWith(pathPrefix)) {
      // Destroy, do not just return. Node closes an upgrade connection itself
      // only while NO 'upgrade' listener is registered; once one exists,
      // disposing of sockets it declines is that listener's job. Returning left
      // the socket open with its HTTP parser detached — so headersTimeout and
      // requestTimeout no longer applied — and a loop of `Upgrade: websocket`
      // requests to any path leaked one fd apiece, unauthenticated, against the
      // single process that hosts every live editing session.
      return socket.destroy();
    }
    // Authorize BEFORE completing the handshake. Fastify's preHandler never
    // sees an upgrade request, so this listener was the only gate — and it used
    // to hand the socket to handleUpgrade first and check membership afterwards,
    // inside the 'connection' handler, behind two awaited database queries. For
    // that window an unauthenticated peer had a fully established WebSocket.
    // Nothing reads from the socket until handleUpgrade runs, so an unauthorized
    // peer now never gets to send a frame at all.
    const room = splitRoom(req.url, pathPrefix);
    if (!room) return refuseUpgrade(socket, 400, 'Bad Request');
    if (!originAllowed(req)) {
      event('origin_refused', { surface: 'sync', origin: req.headers.origin, host: req.headers.host });
      return refuseUpgrade(socket, 403, 'Forbidden');
    }
    Promise.resolve()
      .then(() => authorize(req, room.projectId))
      .then((ok) => {
        if (!ok) return refuseUpgrade(socket, 401, 'Unauthorized');
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      })
      .catch(() => refuseUpgrade(socket, 500, 'Internal Server Error'));
  });

  // Nothing awaits this handler's promise, so a rejection escaping it would be
  // an unhandled rejection — every guard below keeps the process up.
  wss.on('connection', async (conn, req) => {
    let projectId = '';
    let filePath = '';
    // Frames that arrive while this handler is still awaiting authorization.
    // The real 'message' listener is attached only after that await, and ws
    // drops a frame nobody is listening for — y-websocket sends sync step 1 the
    // moment the socket opens, so on Postgres (a network round trip, pool of
    // one) the server never answered it and the client never synced — the
    // Postgres leg's #OSY1/#OSY2 caught it; SQLite answers too fast to see.
    // Held here, bounded, and replayed through the real listener below. The
    // 'error' listener has the same window, and an 'error' with no listener
    // throws out of the emitter.
    const early = [];
    let earlyBytes = 0;
    const holdEarly = (data) => {
      earlyBytes += data?.byteLength ?? data?.length ?? 0;
      if (earlyBytes > EARLY_MAX_BYTES) {
        early.length = 0;
        try { conn.close(1009, 'too much sent before the document was ready'); } catch { /* gone */ }
        return;
      }
      early.push(data);
    };
    const earlyError = (err) => console.error('[sync] socket error before setup:', err);
    conn.on('message', holdEarly);
    conn.on('error', earlyError);
    try {
      const url = new URL(req.url, 'http://x');
      // room = <projectId>/<file path>; the path segment may or may not be
      // percent-encoded (older clients send it raw), so decode the whole room
      // once and only then split on the FIRST '/'.
      const room = safeDecodeURIComponent(url.pathname.slice(pathPrefix.length));
      const slash = room.indexOf('/');
      if (slash < 0) return conn.close();
      projectId = room.slice(0, slash);
      filePath = room.slice(slash + 1);
      // Still checked here, though the upgrade handler above has already
      // refused an unauthorized peer: this module's own rule is that refusing
      // in one place is how a second entry point ends up unguarded. Two indexed
      // lookups on an already-accepted socket cost nothing.
      //
      // 4401 only for a real denial. A throw used to fall through to the outer
      // catch and close 1011, which was right by accident — it is spelled out
      // here so that a later edit to that catch cannot silently make a database
      // error terminal for the editor.
      const auth = await authorizeOutcome(authorize, req, projectId);
      if (auth === 'denied') return conn.close(4401, 'unauthorized');
      if (auth === 'error') return conn.close(1011, 'authorization check failed');
      // Gone during the await (or closed by holdEarly): nothing to set up.
      if (conn.readyState !== conn.OPEN) return;

      // No file on disk, no room. dropDoc closes the editors of a deleted file,
      // but y-websocket reconnects on any close code; without this guard the
      // reconnect builds a fresh empty doc, the client seeds its full replica
      // into it and the debounced flush writes the deleted file back.
      let onDisk = false;
      try { onDisk = existsSync(safePath(projectId, filePath)); } catch { /* traversal */ }
      if (!onDisk) return conn.close(4404, 'file deleted');

      let entry;
      try {
        entry = getDoc(projectId, filePath);
      } catch {
        return conn.close();
      }
      // A file whose bytes do not survive a UTF-8 round trip (a latin-1 .bib, a
      // .csv in some other encoding) has no authoritative Y.Doc: ydocs.js
      // refuses to flush it, precisely so that opening it cannot rewrite every
      // undecodable byte as U+FFFD. Offering an editor anyway would be worse
      // than the corruption — everything typed would broadcast to peers and
      // reach disk never.
      //
      // 4415, not 4400. Both are terminal for the client (Editor.jsx stops
      // reconnecting on either, which is what these private codes exist for:
      // y-websocket has no terminal close of its own, so any other code
      // reconnects in ~100 ms forever). But they are not the same refusal, and
      // one code for both made the editor give size advice — "replace the file
      // with a shorter version" — for a latin-1 .bib, where shortening changes
      // nothing. The reason must fit the protocol's 123-byte limit.
      if (entry.lossy) {
        console.warn(`[sync] ${projectId}/${filePath} is not valid UTF-8; refusing to open an editor that could not save`);
        return conn.close(4415, NOT_UTF8);
      }
      const { doc, awareness } = entry;
      // Authorization was a one-time check at handshake, so a connection
      // outlived everything that should end it: logout, session expiry, and
      // (now that it exists) removal from the project. The socket is a live
      // write channel into the CRDT, so it has to keep asking. Kept on the
      // connection rather than in a separate registry so it cannot outlive it.
      conn.tfAuth = { req, projectId };
      conn.tfRoom = { projectId, filePath };
      live.add(conn);
      conn.on('close', () => live.delete(conn));
      entry.conns.add(conn);
      ensureBroadcast(entry);
      conn.binaryType = 'arraybuffer';

      // A corrupt frame (bad varuint stream, truncated update) throws inside the
      // ws listener; without this the whole server — every session — would die.
      conn.on('message', (data) => {
        try {
          const dec = decoding.createDecoder(new Uint8Array(data));
          const enc = encoding.createEncoder();
          const type = decoding.readVarUint(dec);
          if (type === MSG_SYNC) {
            // Dispatched here rather than through readSyncMessage, because the
            // guard has to run BEFORE the update is integrated. readSyncMessage
            // calls Y.applyUpdate synchronously, and by the time it returns,
            // ydocs.js's update listener has scheduled the flush and this
            // module's has already broadcast the bytes to every other
            // connection — and a CRDT merge has no inverse. Closing the socket
            // afterwards is not a remedy either: y-websocket backs off
            // min(2^n x 100, 2500) ms with a counter that RESETS once a
            // connection has been established, so a server-closed socket is
            // back in ~100 ms re-pushing its whole replica.
            //
            // The dispatch is faithful: y-protocols' readSyncStep2 and
            // readUpdate are literally the same function, and both are
            // `Y.applyUpdate(doc, readVarUint8Array(decoder), origin)`.
            const syncType = decoding.readVarUint(dec);
            if (syncType === SYNC_STEP1) {
              encoding.writeVarUint(enc, MSG_SYNC);
              syncProtocol.readSyncStep1(dec, enc, doc);
              if (encoding.length(enc) > 1) send(conn, encoding.toUint8Array(enc));
            } else if (syncType === SYNC_STEP2 || syncType === SYNC_UPDATE) {
              const update = decoding.readVarUint8Array(dec);
              // Before the size guard, because the size guard cannot weigh
              // what this refuses (see unsupportedContent). 1003 rather than a
              // private code: no editor produces this, so there is no banner
              // to show, and the code says what it is — data of a kind this
              // endpoint does not accept.
              const unsupported = unsupportedContent(update);
              if (unsupported) {
                if (!conn.tfRefused) {
                  conn.tfRefused = true;
                  console.warn(`[sync] refused an update on ${projectId}/${filePath}: it carries ${unsupported}`);
                  event('sync_refused', { project_id: projectId, path: filePath, reason: unsupported });
                }
                try { conn.close(1003, 'unsupported content'); } catch { /* already gone */ }
                return;
              }
              const refusal = updateRefusal(doc, update);
              if (refusal) {
                // Refused: not applied, so not broadcast and not flushed. The
                // close code is private-use and the reason travels with it, so
                // the client can say what happened instead of reconnecting into
                // the same refusal forever.
                if (!conn.tfRefused) {
                  conn.tfRefused = true;
                  console.warn(`[sync] refused an update on ${projectId}/${filePath}: ${refusal}`);
                  // Once per connection, not per message: a refused client
                  // retries, and an event per retry would bury the first one.
                  // The whole document, the same figure the refusal quotes —
                  // exact, since a refusal is only ever made on a walked
                  // figure: entry.text.length would report the manuscript's
                  // length while the growth sat in deleted runs.
                  event('doc_limit', { project_id: projectId, path: filePath, chars: budget.get(doc)?.weight ?? docWeight(doc), limit: DOC_MAX_CHARS });
                }
                try { conn.close(4400, 'document size limit'); } catch { /* already gone */ }
                return;
              }
              // Charged by the afterTransaction listener budgetFor attached.
              Y.applyUpdate(doc, update, conn);
              const parked = dropExcessPending(doc);
              if (parked) {
                // More of this document is parked than any editor produces
                // (see PENDING_MAX_BYTES) and it has just been discarded, so
                // this client's replica and the server's may now disagree
                // about what the server holds. Send it away to resync: 1011 is
                // not terminal in Editor.jsx, y-websocket reconnects, and the
                // sync exchange on the new socket sends the server everything
                // it lacks, complete this time.
                console.warn(`[sync] discarded ${parked} bytes of unintegrable updates on ${projectId}/${filePath}`);
                event('sync_pending_dropped', { project_id: projectId, path: filePath, bytes: parked });
                try { conn.close(1011, 'update could not be integrated; reconnect to resync'); } catch { /* already gone */ }
                return;
              }
            } else {
              throw new Error(`unknown sync message type ${syncType}`);
            }
          } else if (type === MSG_AWARENESS) {
            // Bounded and owned; see applyAwareness. Dropped, never closed.
            const dropped = applyAwareness(entry, conn, decoding.readVarUint8Array(dec));
            if (dropped && !conn.tfAwarenessRefused) {
              conn.tfAwarenessRefused = true; // once per connection, as for sync_refused
              console.warn(`[sync] dropped awareness on ${projectId}/${filePath}: ${dropped}`);
              event('awareness_refused', { project_id: projectId, path: filePath, reason: dropped });
            }
          }
        } catch (err) {
          console.error(`[sync] bad message on ${projectId}/${filePath}:`, err);
          try { conn.close(1003, 'invalid message'); } catch {}
        }
      });

      // 'error' is emitted on the socket itself; an EventEmitter 'error' with no
      // listener throws, so this listener is load-bearing, not cosmetic.
      conn.on('error', (err) => {
        console.error(`[sync] socket error on ${projectId}/${filePath}:`, err);
      });

      conn.on('close', () => {
        try {
          entry.conns.delete(conn);
          // Before releaseBroadcast, so the removal reaches the peers still here.
          releaseAwareness(entry, conn);
          releaseBroadcast(entry);
        } catch (err) {
          console.error(`[sync] close cleanup failed on ${projectId}/${filePath}:`, err);
        }
      });

      // The real listeners are in place: replay what arrived during setup, in
      // order, through the same guarded path as every later frame.
      conn.off('message', holdEarly);
      conn.off('error', earlyError);
      for (const data of early.splice(0)) conn.emit('message', data, true);

      // initial sync step 1 + current awareness
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeSyncStep1(enc, doc);
      send(conn, encoding.toUint8Array(enc));
      if (awareness.getStates().size > 0) {
        const enc2 = encoding.createEncoder();
        encoding.writeVarUint(enc2, MSG_AWARENESS);
        encoding.writeVarUint8Array(
          enc2,
          awarenessProtocol.encodeAwarenessUpdate(awareness, [...awareness.getStates().keys()])
        );
        send(conn, encoding.toUint8Array(enc2));
      }
    } catch (err) {
      console.error(`[sync] connection setup failed for ${projectId}/${filePath}:`, err);
      try { conn.close(1011, 'server error'); } catch {}
    }
  });

  // Re-check every open connection periodically. Two indexed lookups per socket
  // per minute; a socket that no longer authorizes is closed rather than left
  // writing. unref'd so it never keeps the process alive on its own.
  const recheck = setInterval(async () => {
    for (const conn of [...live]) {
      const a = conn.tfAuth;
      if (!a) continue;
      const auth = await authorizeOutcome(authorize, a.req, a.projectId);
      if (auth === 'ok') { conn.tfAuthErrors = 0; continue; }
      if (auth === 'error') {
        // Fail closed, but not permanently and not on the first stumble. This
        // socket authorized at connect and at every recheck since, and a query
        // that threw is no evidence of a revocation — while closing every
        // socket on the instance in one tick would send them all back at the
        // same database that just failed. So tolerate a few in a row, then drop
        // the socket with a RETRYABLE code: the reconnect re-asks through the
        // upgrade handler, which answers 401 if the peer is genuinely
        // unauthorized and 500 while the database is still down (and an upgrade
        // refused before the connection is established is what lets
        // y-websocket's backoff actually grow, to its 2.5 s cap).
        conn.tfAuthErrors = (conn.tfAuthErrors ?? 0) + 1;
        if (conn.tfAuthErrors < AUTH_ERROR_TOLERANCE) continue;
        live.delete(conn);
        try { conn.close(1011, 'authorization check unavailable'); } catch { /* already gone */ }
        continue;
      }
      live.delete(conn);
      try { conn.close(4401, 'authorization revoked'); } catch { /* already gone */ }
    }
  }, RECHECK_MS);
  recheck.unref?.();

  return wss;
}
