// The ONE place that writes projects.git_remote. Two routes need it (PATCH and
// the Overleaf migration), and the v0.10 lesson in CLAUDE.md is that one entry
// point missing a refusal IS the vulnerability — so there is one entry point.
import { q, audit } from './db.js';
import { gitUrlRefusal, gitHostRefusal } from './importer.js';
import { credentialOrigin, describeCredential, clearCredential } from './gitcreds.js';
import { redactSecrets } from './redact.js';
import { branchRefusal, dropBridge } from './gitbridge.js';

export async function setGitRemote(project, url, principal) {
  // the git bridge clones this too, so it gets the same scheme and SSRF gates
  const refusal = url ? (gitUrlRefusal(url, 'git remote') ?? await gitHostRefusal(url, 'git remote')) : null;
  if (refusal) return { error: refusal };
  // Repointing the remote to a DIFFERENT ORIGIN drops the stored credential.
  // Scoping the git helper to the configured origin stops a redirect, but not
  // this: the scope follows whatever the remote says, and any member — not
  // just the owner — can set it. Without this, a collaborator pointed the
  // remote at a host they controlled, pressed Push, and was handed the
  // owner's token as HTTP Basic auth. The credential is per-origin by
  // nature, so moving hosts invalidates it; whoever owns the new remote can
  // set a new one.
  // The comparison is against the origin the CREDENTIAL was issued for, not
  // against the previous git_remote. Keying it on the previous remote left a
  // hole exactly where the credential is most likely to exist: `git_remote` is
  // NULL for every project created by POST /api/import/git, because that route
  // stores the supplied PAT (importer.js) while createProjectFromEntries inserts
  // only (id, name, proposals_default). `credentialScope(null)` is null, the
  // `before &&` guard short-circuited, and the FIRST repoint therefore kept the
  // token — so any member (there is no owner-only gate on PATCH) could aim
  // git_remote at a host they control, press Push, and be handed the owner's
  // token as HTTP Basic auth. That is the precise attack this rule exists to
  // stop, arriving through the state the rule did not cover.
  const existing = (await describeCredential(project.id)).credential;
  const after = credentialOrigin(url);
  // Legacy rows predate the origin column: fall back to the previous remote,
  // and if that is unknown too, treat the credential as unplaceable and clear
  // it. A credential we cannot place must never be offered to a host a member
  // has just chosen.
  const issuedFor = existing ? (existing.origin ?? credentialOrigin(project.git_remote)) : null;
  let credential_cleared = false;
  if (existing && issuedFor !== after) {
    await clearCredential(project.id, principal);
    credential_cleared = true;
  }
  // The sync point, the unreconciled paths and the "this project has seen what
  // the remote holds" stamp all describe ONE repository. Carrying any of them
  // across a repoint would let the old remote answer a question about the new
  // one — a wrong answer, not a missing one, and the push overwrite gate
  // believes it. Same reasoning as the credential above, one line further down.
  //
  // `git_pulled_at` is the third of them and was the one left behind. It is the
  // precondition for the push's deletion mirroring and for "the project removed
  // this path" on a pull (gitbridge.js), so a stale one made every file the NEW
  // remote has look like a file this project had deleted. Today that is caught
  // one guard deeper — the overwrite gate refuses the push with `overwrites` —
  // but the refusal then misdescribes its own cause, and depending on a second
  // guard for a state the first one exists to prevent is how the next hole gets
  // in. Clearing it puts the project back where a fresh git remote starts:
  // pull first, then push.
  //
  // Only on an actual CHANGE of an existing remote, though. The git import
  // records the commit it cloned and then calls this to point the project at
  // the url it cloned FROM — a first write, not a repoint — and clearing
  // unconditionally would throw that sync point away, leaving the very first
  // push with nothing to compare against, which is the case it exists for.
  const repointed = !!project.git_remote && (project.git_remote !== (url || null));
  if (repointed) {
    // The clone goes too. Clearing the columns alone left the OLD remote's
    // working clone on disk, and ensureBridge's `prevSha` — the bridge's head
    // before the reset — is then the old repository's head, which usableBase
    // cannot tell from a legitimate one: `cat-file -e` and `merge-base
    // --is-ancestor` both pass against a history that is entirely the old
    // remote's. The overwrite gate would believe it and wave through a push of
    // one repository's tree into another. The bridge is a disposable mirror.
    dropBridge(project.id);
    await q.run('UPDATE projects SET git_remote=?, git_base_sha=NULL, git_unresolved_json=NULL, git_pulled_at=NULL WHERE id=?', url || null, project.id);
  } else {
    await q.run('UPDATE projects SET git_remote=? WHERE id=?', url || null, project.id);
  }
  // redactSecrets even though gitUrlRefusal already refuses embedded userinfo:
  // this audit row is the second entry point (importer.js:91 is the first, for
  // the import routes), and the v0.10 lesson is that one entry point without
  // the same belt-and-braces IS the vulnerability.
  audit(principal, project.id, 'set_git_remote',
    redactSecrets((url || '(cleared)') + (credential_cleared ? ' [credential cleared: origin changed]' : '')));
  return {
    credential_cleared,
    note: credential_cleared
      ? (issuedFor
        ? `the stored git credential was issued for ${issuedFor} and has been cleared — set one for the new remote`
        : 'the stored git credential could not be tied to an origin and has been cleared — set one for the new remote')
      : null,
  };
}

// The branch is per project and, like the remote, it is what `git_base_sha`
// describes — so changing it clears all THREE sync-state columns (the sync
// point, the unreconciled paths and the pull stamp) for the same reason: a
// different branch is a different tree, so what the project has been shown of
// the old one answers nothing about it. Validated here AND again in gitbridge.js where the name
// reaches git's argv: one entry point missing a refusal is the v0.10 lesson.
export async function setGitBranch(project, branch, principal) {
  const name = branch === null || branch === undefined ? '' : String(branch).trim();
  const refusal = await branchRefusal(name);
  if (refusal) return { error: refusal };
  if ((project.git_branch ?? '') === name) return { changed: false };
  dropBridge(project.id); // same reason as a repoint: prevSha would be the other branch's head
  await q.run('UPDATE projects SET git_branch=?, git_base_sha=NULL, git_unresolved_json=NULL, git_pulled_at=NULL WHERE id=?',
    name || null, project.id);
  audit(principal, project.id, 'set_git_branch', name || '(the remote default)');
  return { changed: true };
}
