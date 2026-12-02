# Engineering internals

The reasoning behind the server's design, one page per subsystem. The root `CLAUDE.md` is the map — what exists and which invariant each part enforces — and these pages are why. Each paragraph records a decision, the bug or measurement that forced it, and what would reopen it; a claim marked *measured* was measured before the fix it justifies.

These pages are **not** bundled into the app's docs viewer (`web/src/Docs.jsx` globs `docs/*.md` at the top level only) and are not linked from the bundled pages. They render on GitHub.

| Page | Covers |
|---|---|
| [environment.md](environment.md) | Every environment variable the server reads, with the reason it exists and the default's provenance |
| [operations.md](operations.md) | Machine-readable events, build reporting, `/healthz`, the shutdown drain, rate limits, first-account registration |
| [auth-and-access.md](auth-and-access.md) | Sessions, administration, deactivation, recovery, the Origin check, agent tokens and scopes, member removal and rotation |
| [assistant.md](assistant.md) | Provider selection, choosing a model, run containment, why tool results carry no provenance markers |
| [testing.md](testing.md) | The wrappers, which suites assert, run order, `DATABASE_URL` isolation, the sandbox-off server |
| [packaging.md](packaging.md) | Docker, per-host compose files, bubblewrap's three security options, systemd hardening, the typst stage |
| [sync-and-documents.md](sync-and-documents.md) | The sync socket's pre-merge ceiling, the CRDT as single write path, non-UTF-8 files on every surface |
| [storage.md](storage.md) | The db adapter, indexes, snapshots and restore ordering, the blob GC gate, backup and restore |
| [proposals-and-comments.md](proposals-and-comments.md) | One open proposal per author, hunk ids, the version check, comment anchoring |
| [files.md](files.md) | `isTextPath`, the path predicates, `projectFiles()` vs `listFiles()`, what an import may cost before it is parsed |
| [compile.md](compile.md) | latexmk flags, the sandbox, bounded child output, killing a build tree |
| [markdown-and-typst.md](markdown-and-typst.md) | The pandoc stage, the front-matter scanner and its ceilings, the Typst pipeline |
| [git-bridge.md](git-bridge.md) | The sync point, push refusal, three-way pull, the agent surface, credential scoping |
| [ui.md](ui.md) | Shortcut lists, the format predicates mirror, dialogs, docs bundling, the design system, the control vocabulary |
