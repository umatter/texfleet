# Keyboard shortcuts

Every binding uses **Alt**. The panes, panels and file rail also accept
**⌘/Ctrl**, but browsers reserve ⌘/Ctrl+digit for their own tabs and never let
a page see it, so Alt is the combination that actually arrives. Letter
shortcuts are Alt-only on purpose: Ctrl+F must keep opening the editor's
search, Ctrl+S must keep reaching the browser.

On macOS, Option+letter types a symbol (⌥3 is £); TexFleet matches on the
physical key, so the bindings work regardless of layout.

## Panes and panels

| Keys | Action |
|---|---|
| Alt+**0** | Show source and PDF |
| Alt+**1** | Source only |
| Alt+**2** | PDF only |
| Alt+**3** | 03 ASSISTANT |
| Alt+**4** | 04 PROPOSALS |
| Alt+**5** | 05 COMMENTS |
| Alt+**6** | 06 GIT & HISTORY |
| Alt+**7** | 07 AGENTS & MCP |
| Alt+**8** | 08 LOG |
| Alt+**B** | Fold / unfold the file rail |

Pressing a panel's key while it is open closes it, exactly like clicking its
tab.

## Actions

| Keys | Action |
|---|---|
| Alt+**Enter** | Compile |
| Alt+**F** | Fix my build (opens the assistant and runs it) |
| Alt+**C** | Comment on the selection or the current line |
| Alt+**L** | Locate the current line in the PDF |
| Alt+**D** | Toggle dark mode |
| Alt+**/** | These docs |
| **Esc** | Close a dialog or the docs. The proposal review overlay has no key handling — close it with its **×** |

## In the assistant input

| Keys | Action |
|---|---|
| **/** at the start | Open the [slash-command](assistant.md#slash-commands) menu |
| ↑ ↓, Enter | Choose a command; Esc closes the menu |

## In the editor

CodeMirror's defaults apply: Ctrl+F search, Ctrl+Z / Ctrl+Shift+Z undo and
redo, Tab indents, Ctrl+D selects the next occurrence.
