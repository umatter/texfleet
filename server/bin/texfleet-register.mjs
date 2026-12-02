#!/usr/bin/env node
// Create the first account from inside the machine the server runs on.
//
// Why this exists: a fresh instance is claimable only by a request made on
// its own machine (isLocalRequest in ../src/auth.js: a loopback peer, a
// loopback Host and Origin, and no proxy header) — on a reachable instance, an
// open front door means the first stranger to arrive becomes the owner. In a
// container that rule bites the operator too: a request arriving through a
// published port has the Docker bridge as its peer address, never 127.0.0.1,
// and behind a reverse proxy every browser request carries the proxy's
// headers. Reopening registration to get past it is exactly the land-grab the
// rule refuses.
//
//   docker compose exec -it texfleet node server/bin/texfleet-register.mjs you@example.org "Your Name"
//   sudo -u texfleet node /opt/texfleet/server/bin/texfleet-register.mjs you@example.org "Your Name"
//
// This is a CLIENT, not a back door. It speaks to the server's own HTTP API
// over 127.0.0.1, so every gate still applies — the password minimum, an
// TEXFLEET_INVITE_CODE if one is set, the auth rate limit, and the audit row.
// It holds no database credentials and cannot run against a stopped server.
// (texfleet-admin.mjs, beside it, is the one that talks to the database — and
// only for the case where nobody can log in at all.)

const args = process.argv.slice(2);
let invite = null;
const ix = args.indexOf('--invite');
if (ix !== -1) { invite = args[ix + 1]; args.splice(ix, 2); }
const [email, name] = args;

if (!email || !name) {
  console.error('usage: texfleet-register.mjs <email> "<name>" [--invite <code>]');
  process.exit(1);
}

// 127.0.0.1 deliberately, never a configurable host, and no forwarding
// header: the whole point is to be the local request the bootstrap gate is
// looking for, and fetch derives Host from this URL. PORT matches what the
// server reads.
const PORT = process.env.PORT || 3000;
const url = `http://127.0.0.1:${PORT}/api/auth/register`;

const ETX = '\u0003';   // Ctrl-C
const DEL = '\u007f';   // backspace on most terminals
const BS = '\b';

// Read a password without echoing it. Not taken from argv, so it stays out of
// `ps` output and shell history.
function askPassword(label) {
  if (!process.stdin.isTTY) {
    // Piped: take the first line. `printf '%s\n' "$PW" | ...` for scripted
    // setup, which is also how scripts/docker-smoke.sh drives this.
    //
    // Read the stream directly rather than through readline: readline's
    // close() emits 'close' SYNCHRONOUSLY, so a `rl.close(); resolve(line)`
    // pair resolves the promise from the 'close' handler first and hands back
    // an empty password. Measured, not theorised — it failed the smoke test.
    return new Promise((resolve) => {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => { data += c; });
      process.stdin.on('end', () => resolve(data.split('\n')[0]));
    });
  }
  return new Promise((resolve) => {
    process.stdout.write(label);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    let out = '';
    const done = (value, code) => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener('data', onData);
      process.stdout.write('\n');
      if (code !== undefined) process.exit(code);
      resolve(value);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(out);
        if (ch === ETX) return done('', 130);
        if (ch === DEL || ch === BS) out = out.slice(0, -1);
        else if (ch >= ' ') out += ch;
      }
    };
    process.stdin.on('data', onData);
  });
}

const password = await askPassword('Password (min 12 characters): ');
if (process.stdin.isTTY) {
  const again = await askPassword('Repeat: ');
  if (again !== password) { console.error('passwords do not match'); process.exit(1); }
}
if (password.length < 12) { console.error('password must be at least 12 characters'); process.exit(1); }

let res;
try {
  res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, name, password, ...(invite ? { invite } : {}) }),
  });
} catch (e) {
  console.error(`cannot reach the server at ${url}: ${e.message}`);
  console.error('Is it running, and is PORT set to the same value it uses?');
  process.exit(2);
}

const body = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`registration refused (${res.status}): ${body.error ?? 'unknown error'}`);
  process.exit(3);
}
console.log(`created ${body.email} (${body.name})`);
console.log(body.is_admin
  ? 'This is the first account, so it is the instance administrator. Registration is now closed.'
  : 'Registration remains as it was.');
