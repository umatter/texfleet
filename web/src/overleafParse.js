// Turns whatever the user managed to copy out of Overleaf into a project list.
// Deliberately permissive: the supported instruction is "open
// overleaf.com/user/projects, select all, copy", but Firefox's JSON viewer
// copies rendered TREE TEXT rather than JSON, Chrome copies an unwrapped wall
// of text, and plenty of people will paste a list of URLs instead. All of them
// have to work, because the alternative is a user stuck on step one.
export const OVERLEAF_ID = /^[0-9a-f]{24}$/;
// Overleaf's own regex for a link-sharing token (Oauth2Filter.java). The git
// bridge refuses these outright, so recognising one is worth a real message.
const LINK_SHARE_ID = /^[0-9]+[bcdfghjklmnpqrstvwxyz]{6,12}$/;
const LOOSE_ID = /\b[0-9a-f]{24}\b/g;
const CTRL = new RegExp('[\\u0000-\\u001F\\u007F]', 'g');
const MAX_PROJECTS = 300;

const clean = (s) => String(s ?? '').replace(CTRL, '').trim().slice(0, 200);

// The dashboard at overleaf.com/project (as opposed to the JSON list at
// /user/projects) renders a table of name / owner / last-modified — no id
// anywhere. Its rows read like "ProjectName    Owner    13 days ago by
// Owner", usually under a header row that says just "Actions". Detect it so
// the overlay can name the actual mistake instead of "0 projects found".
//
// Threshold: require BOTH (a) no 24-hex id anywhere in the paste, and (b) a
// dashboard-shaped signal — the literal "Actions" header line, or at least
// two relative-date tails ("13 days ago", "a year ago"). (a) alone is not
// enough to conclude "this is the dashboard" (unparseable pastes have no id
// either); (b) alone is not enough either, since a short, unrelated paste
// could coincidentally contain one date-like phrase. Requiring both, plus
// (a) as an absolute veto, means a paste that genuinely contains an id is
// NEVER routed here even if it also happens to mention a date, and a bare
// "hello\nworld" never matches (no header line, zero date hits) so it keeps
// falling through to the ordinary per-line skip messages below.
const RELATIVE_DATE = /\b(?:a|\d+)\s+(?:day|days|month|months|year|years)\s+ago\b/gi;
function looksLikeDashboard(text) {
  if (/\b[0-9a-f]{24}\b/i.test(text)) return false;
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3) return false;
  const hasActionsHeader = lines.some((l) => /^actions$/i.test(l));
  const dateHits = (text.match(RELATIVE_DATE) || []).length;
  return hasActionsHeader || dateHits >= 2;
}

function fromObjects(list) {
  const out = [];
  for (const o of list) {
    // /user/projects uses _id; POST /api/project uses id
    const id = typeof o?._id === 'string' ? o._id : typeof o?.id === 'string' ? o.id : null;
    if (id && OVERLEAF_ID.test(id)) {
      out.push({ id, name: clean(o.name) || `Overleaf ${id.slice(0, 8)}`, accessLevel: clean(o.accessLevel) || null });
    }
  }
  return out;
}

export function parseProjectList(text) {
  const raw = String(text ?? '');
  const projects = [];
  const skipped = [];
  let notice = null;
  const seen = new Set();
  let truncated = false;
  const add = (p) => {
    if (seen.has(p.id)) return;
    if (projects.length >= MAX_PROJECTS) { truncated = true; return; }
    seen.add(p.id);
    projects.push(p);
  };

  if (/^\s*<(!doctype|html)/i.test(raw) || /\bLog in\b/i.test(raw)) {
    return {
      projects: [],
      skipped: [],
      notice: "That looks like Overleaf's sign-in page, not your project list — sign in first, then reload overleaf.com/user/projects.",
    };
  }

  if (looksLikeDashboard(raw)) {
    return {
      projects: [],
      skipped: [],
      notice: "That looks like the Overleaf project dashboard (names, owners, and dates), not the project list — the list is at https://www.overleaf.com/user/projects, which renders as JSON, not a table.",
    };
  }

  // 1) real JSON, either {projects:[…]} or a bare array
  try {
    const j = JSON.parse(raw);
    const list = Array.isArray(j) ? j : Array.isArray(j?.projects) ? j.projects : null;
    if (list) for (const p of fromObjects(list)) add(p);
  } catch { /* not JSON — fall through */ }

  // 2) line-oriented: urls, "id name", bare ids
  if (!projects.length) {
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      const url = /overleaf\.com\/(?:project\/)?([A-Za-z0-9]+)/.exec(t);
      const token = url ? url[1] : t.split(/\s+/)[0];
      if (OVERLEAF_ID.test(token)) {
        const rest = url ? '' : t.slice(token.length).trim();
        add({ id: token, name: clean(rest) || `Overleaf ${token.slice(0, 8)}`, accessLevel: null });
      } else if (LINK_SHARE_ID.test(token)) {
        skipped.push({ line: t, reason: 'that is a link-sharing url — open the project and use the id from its address bar' });
      } else {
        skipped.push({ line: t, reason: 'no Overleaf project id found on this line' });
      }
    }
  }

  // 3) last resort: scan the whole blob for ids and pair each with the nearest
  // quoted string. This is what rescues the Firefox tree copy.
  if (!projects.length) {
    const beforeLoose = skipped.length;
    const matches = Array.from(raw.matchAll(LOOSE_ID));
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      // Bound the search segment to between this id and the next, not a flat 400-char window
      // so names don't cross-contaminate to the wrong project
      const segmentEnd = i + 1 < matches.length ? matches[i + 1].index : raw.length;
      const segment = raw.slice(m.index + 24, segmentEnd);
      const name = /"([^"\n]{1,200})"/.exec(segment)?.[1];
      add({ id: m[0], name: clean(name) || `Overleaf ${m[0].slice(0, 8)}`, accessLevel: null });
    }
    if (projects.length > 0) {
      // We found projects, so clear the stage-2 per-line skips
      skipped.length = 0;
    }
    if (!projects.length && raw.trim() && beforeLoose === 0) {
      // No projects found and no previous skips, add a summary
      skipped.push({ line: raw.trim().slice(0, 120), reason: 'no Overleaf project id found in what you pasted' });
    }
  }

  if (truncated) {
    notice = `Only the first ${MAX_PROJECTS} projects are listed — migrate those, then paste the rest.`;
  }
  return { projects, skipped, notice };
}
