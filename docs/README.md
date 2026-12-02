# TexFleet documentation

TexFleet is an online editor for LaTeX, Markdown and Typst documents in which
humans and AI agents are peers. Everything a person can do in the browser —
read, write, compile, look at the typeset page — an agent can do over
[MCP](agents-mcp.md), and every action by either is attributed and
revertible.

These pages are the same ones served inside the app: press **Alt+/** or click
**docs** in the header.

| Page | What it covers |
|---|---|
| [Getting started](getting-started.md) | Install, run, first account, first project |
| [Coming from Overleaf](overleaf.md) | Migrating one project or a whole account |
| [The editor](editor.md) | Layout, views, files, PDF sync, comments |
| [Markdown projects](markdown.md) | A `.md` root: pandoc, front matter, citations, limits |
| [Typst projects](typst.md) | A `.typ` root: one-pass compiles, no SyncTeX, installing typst |
| [Keyboard shortcuts](shortcuts.md) | Every binding on one page |
| [The assistant](assistant.md) | The built-in agent, slash commands, choosing a model |
| [Agents & MCP](agents-mcp.md) | Tokens, scopes, tools, connecting your own agent |
| [Proposals & comments](proposals-comments.md) | Reviewing agent changes hunk by hunk |
| [Git & history](git-history.md) | Snapshots, revert, the git bridge, importing |
| [Security & deployment](security-deployment.md) | What is protected, how, and why |
| [Deployment](deployment.md) | Docker, systemd, TLS, backups, first account |
| [Development & CI](development.md) | Running from source, the test suites, what CI enforces |

## The one idea

A paper's repository is not only `.tex`. The Makefile and the R or Python
that generate its tables are sources too, and TexFleet treats them that way:
editable, searchable, readable by agents — never executed. That is what makes
[`/check_method`](assistant.md#slash-commands) possible: an agent that reads
both the prose and the pipeline and reports where they disagree.
