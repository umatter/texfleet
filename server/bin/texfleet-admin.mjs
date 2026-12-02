#!/usr/bin/env node
// Host-side administration, for the case the HTTP routes cannot cover: nobody
// can log in as an administrator.
//
// This is deliberately NOT a network endpoint. Running it requires shell access
// to the machine and read/write access to TEXFLEET_DATA — which is already
// enough to read the database directly — so it adds no attack surface, where an
// unauthenticated "recover the instance" route would be the softest target on
// the server.
//
//   node server/bin/texfleet-admin.mjs list
//   node server/bin/texfleet-admin.mjs reset <email>     # mint a one-time link
//   node server/bin/texfleet-admin.mjs promote <email>   # make them an admin
//   node server/bin/texfleet-admin.mjs owner <email>     # ...of every project
//   node server/bin/texfleet-admin.mjs owner <email> <project-id>
//
// `owner` is here for the one case the API deliberately cannot reach: a project
// whose only owner has left. Roles are per project and an instance
// administrator is NOT a member of every project — the membership preHandler
// refuses them before any handler runs — so ownership cannot be transferred
// from the outside over HTTP, and adding a route that could would make the
// instance-admin role a master key to every manuscript on the server. The
// deactivation route refuses in front of the trap instead (it will not disable
// the only active owner of a project), and this is the exit when the owner is
// already gone. It grants; it never demotes, so it cannot stranded a project.
//
// Set TEXFLEET_DATA (and DATABASE_URL for Postgres) exactly as the server does,
// or it will operate on a different database than the one you are running.
import { q, closeDb } from '../src/db.js';
import { listUsers, findUserByEmail, setAdmin, createPasswordReset, addMember, setMemberRole,
  isMember, soleOwnerProjects } from '../src/auth.js';

const [cmd, arg, arg2] = process.argv.slice(2);

function usage(code = 1) {
  console.error('usage: texfleet-admin.mjs list | reset <email> | promote <email> | owner <email> [project-id]');
  process.exit(code);
}

const byEmail = async (email) => {
  if (!email) usage();
  const u = await findUserByEmail(email);
  if (!u) { console.error(`no user with email ${email}`); process.exit(2); }
  return u;
};

try {
  if (cmd === 'list') {
    const users = await listUsers();
    if (!users.length) console.log('(no accounts yet)');
    for (const u of users) {
      // Deactivated accounts are shown as such: they still hold their rows, and
      // a disabled admin is exactly the state countAdmins() refuses to count.
      const flags = [u.is_admin ? 'admin' : '', u.disabled ? 'DISABLED' : ''].filter(Boolean).join(' ') || '';
      const sole = (await soleOwnerProjects(u.id)).map((p) => p.name);
      console.log(`${flags.padEnd(14)} ${u.email.padEnd(34)} ${u.name}`
        + (sole.length ? `   [only active owner of: ${sole.join(', ')}]` : ''));
    }
  } else if (cmd === 'reset') {
    const u = await byEmail(arg);
    const r = await createPasswordReset(u.id, 'cli:texfleet-admin');
    if (r.error) { console.error(r.error); process.exit(3); }
    console.log(`reset token for ${u.email} (expires ${r.expires_at} UTC, single use):\n\n  ${r.token}\n`);
    console.log('Hand it over out of band. They redeem it with:');
    console.log(`  POST /api/auth/reset  {"token":"<token>","password":"<new password>"}`);
  } else if (cmd === 'promote') {
    const u = await byEmail(arg);
    await setAdmin(u.id, true);
    console.log(`${u.email} is now an administrator`);
  } else if (cmd === 'owner') {
    const u = await byEmail(arg);
    const targets = arg2
      ? await q.all('SELECT id, name FROM projects WHERE id=?', arg2)
      : await q.all('SELECT id, name FROM projects ORDER BY name');
    if (!targets.length) { console.error(arg2 ? `no project with id ${arg2}` : 'no projects'); process.exit(4); }
    for (const p of targets) {
      // addMember is DO NOTHING on conflict, so an existing membership needs the
      // explicit role write — the same pair the PATCH route uses.
      if (await isMember(p.id, u.id)) await setMemberRole(p.id, u.id, 'owner');
      else await addMember(p.id, u.id, 'owner');
      console.log(`${u.email} is now an owner of "${p.name}" (${p.id})`);
    }
  } else {
    usage(cmd ? 1 : 0);
  }
} finally {
  await closeDb();
}
