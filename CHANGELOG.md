# Changelog

All notable changes to TexFleet are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). While the major version is 0, the
interfaces (REST, MCP tool shapes, environment variables) may still change
between minor releases; each such change is listed here.

## [Unreleased]

## [0.1.0] - 2026-12-02

The first public release. TexFleet was developed privately before this and
has no earlier tagged versions, so this entry describes what the first
release contains rather than what changed.

### Added

- **Editor**: CodeMirror 6 with live collaboration (Yjs), highlighting for
  the code files beside the paper, PDF-to-source sync in both directions,
  line and passage comments, light and dark themes, and a keyboard shortcut
  for every action.
- **Three document formats**: a project's root can be LaTeX (`latexmk`),
  Markdown (through pandoc) or Typst, chosen by the root file's extension.
  Every compile runs in a bubblewrap sandbox with structured, clickable
  errors and page images.
- **Agents over MCP**: project-scoped tokens with `read`, `write`, `compile`,
  `propose` and `git` scopes, 28 tools at parity with the web UI, expiry and
  rotation in place. Agent edits appear live in open editors, attributed to
  `agent:<name>`.
- **A built-in assistant** using the same tool layer, with slash commands
  (`/fix_build`, `/check_grammar`, `/check_refs`, `/check_method`,
  `/tighten`) and any Anthropic-Messages-compatible model.
- **Proposals and suggest mode**: an agent's or a person's change as hunks
  that are accepted or rejected one at a time, with per-hunk discussion, and
  a per-project switch that turns every agent write into a proposal.
- **History**: a snapshot before every destructive step, one-click revert,
  and a git bridge that pushes with the author's namespace kept, refuses to
  overwrite work the remote has moved, and pulls three-way.
- **Import**: zip upload, git clone, and migration of one Overleaf project or
  a whole account.
- **Operations**: SQLite with no configuration, or Postgres via
  `DATABASE_URL`; a Docker image and a systemd unit; online backups; an
  admin CLI for when nobody can log in; machine-readable events for refusals
  at the edges.
- **Security defaults**: loopback bind, registration closed after the first
  account, a strict Content-Security-Policy, per-route rate limits and
  per-principal quotas, an SSRF guard on git URLs, encrypted stored
  credentials, and a failed-login lockout. The UI's fonts are served by the
  instance itself, so the browser contacts no third party.
- Licensed under AGPL-3.0-or-later, with a security policy, contribution
  guide and code of conduct.

[Unreleased]: https://github.com/umatter/texfleet/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/umatter/texfleet/releases/tag/v0.1.0
