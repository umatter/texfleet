// One place that knows what a secret looks like. Anything user-supplied that
// reaches an audit row, a log line or an API response goes through here first:
// the git bridge echoes raw stderr, and a user who pastes a token into a URL
// field would otherwise have it persisted in member-readable places.
const PATTERNS = [
  [/\bolp_[A-Za-z0-9]{8,}/g, 'olp_…'],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}/g, 'github_pat_…'],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}/g, 'gh*_…'],
  [/\bglpat-[A-Za-z0-9_-]{10,}/g, 'glpat-…'],
  // This server's OWN credentials. It knew every other forge's and not its
  // own, so an agent token pasted into a git remote field, or a session cookie
  // quoted back in a bridge error, was persisted verbatim in an audit row any
  // member can read. All three are `<prefix>` + base64url of 24 random bytes:
  // `tfk_` is minted in api.js, `tfr_` by createPasswordReset and `sess_` by
  // createSession in auth.js.
  //
  // EXACTLY 32, with a trailing boundary guard, not a {24,} floor. base64url
  // includes `_` and `-`, and `sess_` is an ordinary prefix in research data —
  // measured against the first version of these patterns,
  // `sess_2024_baseline_regression_output.csv` redacted to `sess_….csv`. That
  // matters because redactSecrets runs over pandoc and typst compile logs and
  // over import audit details, and a .csv is an isTextPath source: an author
  // with such a file got a compile error that no longer named the file it was
  // about. 24 bytes of base64url is 32 characters and never 33, so pinning the
  // length removes the whole class at no cost to the real values.
  [/\btfk_[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/g, 'tfk_…'],
  [/\btfr_[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/g, 'tfr_…'],
  [/\bsess_[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/g, 'sess_…'],
];

// One character of a URL scheme after its first letter, and one whitespace
// character. Unquantified, so each test is O(1).
const SCHEME_CHAR = /[a-z0-9+.-]/i;
const LETTER = /[a-z]/i;
const WS = /\s/;

// `scheme://userinfo@` -> `scheme://***@`, everywhere in `s`.
//
// This replaces `s.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1***@')`
// and matches exactly what it matched — a differential fuzz in
// e2e-regressions.mjs (#OSD2) holds the two together. The expression was
// QUADRATIC: `.replace` retries at every start position, and from each one
// inside a run of scheme characters the `[a-z0-9+.-]*` walked the whole rest
// of the run before failing on the missing `://`. Measured on a plain run of
// letters: 1.4 s at 32 K characters, 5.8 s at 64 K, 22.6 s at 128 K. That is
// reachable: this function runs over a whole typst or pandoc compile log
// (`#panic("a" * 2000000)` prints two megabytes of one run) and over the
// stderr a hostile git server chooses, on the event loop every editor shares.
//
// Linear because the anchor is the literal `://`, found with indexOf, and the
// two runs around it are each walked once: the scheme run backwards (it cannot
// contain ':', so two runs never overlap) and the userinfo run forwards (it
// cannot contain '/', so it stops before the next `://`'s slash).
//
// What the old expression matched, spelled out — this is what the scan keeps:
// the scheme is the run of [a-z0-9+.-] that ends at `://`, starting at its
// FIRST LETTER (`1abc://` gives `abc://`) and never before the end of the
// previous match; the userinfo is one or more characters that are not '/',
// '@' or whitespace, ending at an '@'.
function redactUserinfo(s) {
  let out = '';
  let copied = 0;   // s[0..copied) is already in `out`
  let floor = 0;    // where the previous match ended; a scheme may not start before it
  for (let k = s.indexOf('://'); k !== -1; k = s.indexOf('://', k + 1)) {
    let start = k;
    while (start > floor && SCHEME_CHAR.test(s[start - 1])) start--;
    while (start < k && !LETTER.test(s[start])) start++;
    if (start === k) continue;            // no letter: not a scheme
    let at = k + 3;
    while (at < s.length && s[at] !== '/' && s[at] !== '@' && !WS.test(s[at])) at++;
    if (at === k + 3 || s[at] !== '@') continue;
    out += s.slice(copied, k + 3) + '***@';
    copied = at + 1;
    floor = at + 1;
    k = at;                               // the next search starts after the '@'
  }
  return copied === 0 ? s : out + s.slice(copied);
}

export function redactSecrets(s) {
  if (typeof s !== 'string') return s;
  // userinfo first: it can contain a token that the patterns below would only
  // partially mask, leaving the username half of `user:token@host` behind
  let out = redactUserinfo(s);
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}
