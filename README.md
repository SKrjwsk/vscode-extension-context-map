<img src="docs/logo.svg" alt="Context Map logo" width="96">

# Context Map

**A VS Code extension that draws how the Markdown notes of the open folder link to each other and lists what is broken: dead links, ambiguous wikilinks, notes missing a field you require.**

[![CI](https://github.com/SKrjwsk/vscode-extension-context-map/actions/workflows/ci.yml/badge.svg)](https://github.com/SKrjwsk/vscode-extension-context-map/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Why

A folder of Markdown notes (specs, decisions, runbooks, a knowledge base) grows links over time. Somebody renames a file, a wikilink matches two notes, a page that everybody was supposed to link from the index is never linked at all. Nothing fails, so nobody notices until a reader hits a dead end.

Context Map reads the open folder, resolves every link and shows two things: a graph of how the notes connect, grouped by folder, and a list of the broken spots. It works on any folder. What counts as a problem in your notes (a required field, an index file name, an orphan) is a setting, not something baked into the extension.

![The graph view on a synthetic team handbook: one disc per top-level folder with its linked notes in the core, issues ringed in red, tiles with issues, links and recent changes below](./docs/preview.png)

[Open the live preview](https://skrjwsk.github.io/vscode-extension-context-map/preview.html) (static page, synthetic data, built from the extension's own code by [`docs/make-preview.js`](./docs/make-preview.js)).

## Install

**1. Install the ready-made file.** Download [`skrjwsk.context-map-0.1.0.vsix`](https://github.com/SKrjwsk/vscode-extension-context-map/raw/master/skrjwsk.context-map-0.1.0.vsix) from this repository and run:

```bash
code --install-extension skrjwsk.context-map-0.1.0.vsix
```

**2. Build it yourself.** You need `node`, `bash` and `zip`; there is nothing to `npm install`:

```bash
git clone https://github.com/SKrjwsk/vscode-extension-context-map.git
cd vscode-extension-context-map
bash tests/run-tests.sh   # runs the unit and smoke tests
./build.sh                # writes skrjwsk.context-map-0.1.0.vsix to the repository root
code --install-extension skrjwsk.context-map-0.1.0.vsix
```

Then run **Developer: Reload Window**.

## First use

1. Open a folder that contains Markdown notes.
2. Click the Context Map icon in the activity bar. The extension scans the folder and the **Issues** view lists what it found, grouped by rule. Click an entry to open the note at that line.
3. Click **Open Graph** in the title bar of the view to see the graph.
4. To hand the findings on: **Expand All Issues** opens every group, **Copy Issues as Text** puts the list on the clipboard as Markdown for a ticket or todo (right-click a rule for just that group), **Open Issues as Document** shows it in an unsaved editor tab. The extension never writes a file.

Nothing is scanned when VS Code starts; the scan runs when you open the view or run a Context Map command.

## Everyday use cases

- **Getting your bearings in an unfamiliar folder.** Open the graph: each top-level folder is a disc with its name and how many of its notes are linked. Linked notes form the middle of the disc, notes without any link sit quietly in a ring around it (the "Unlinked notes" button hides them). Zoomed out you see the groups and how strongly they link to each other; zoom in and the sub-folders and the best-linked notes get labels; closer still, every link and more titles. Bigger dots are notes that many others link to. Search by title or path, switch a group off in the legend, click a note to highlight what links to it and what it links to, hover for its description, double-click (or press Enter) to open it.
- **Checking links after a rename or a move.** Dead links are errors in the Issues view and in the Problems panel. A Markdown link whose target differs from a real file only by case is reported as such, because it breaks on case-sensitive systems and on GitHub.
- **Keeping your own note convention.** Say every decision record needs `status` and `date`. Add `{ "glob": "docs/decisions/*.md", "fields": ["status", "date"] }` to `contextMap.requiredFields` and every note that lacks one shows up. Turn on `missingDescription` if each note should carry a description.
- **Finding what nothing points to.** Turn on `orphan` for notes no other note links to, and `folderWithoutIndex` for folders that have notes but no `README.md` or `index.md`. Both are off by default because they depend on how you organise notes.

## Ignoring folders

Put a file named `.contextmapignore` in the folder you open, or in any folder below it. It works like `.gitignore`: one pattern per line, `#` starts a comment, `!` re-includes, a trailing `/` matches folders only, a leading `/` anchors a pattern to the folder of the file. A file applies to its folder and everything below it.

```
# folders
node_modules/
vendor/
generated/

# files
*.draft.md
```

An ignored folder is never entered, which is also the fastest way to skip a huge tree. For that reason `!` cannot bring back a note below an ignored folder. The file combines with `contextMap.include` and `contextMap.exclude`; a note excluded by any of them is not scanned. A file larger than 64 KB is skipped with a warning, only the first 1000 patterns of a file are used, and a file in a parent of the opened folder is not read. Changing the file rescans the folder. Set `contextMap.useIgnoreFiles` to `false` to switch the feature off.

## How it works

![Diagram: the open folder is read through the VS Code file API, goes through scan, parse, graph and rules in lib/, and feeds the Issues view, the Problems panel and the graph view](./docs/how-it-works.svg)

- **Scan.** Lists Markdown files under your include and exclude globs, skips symlinks, stops at `contextMap.maxFiles` (10000 by default) and does not read files above `contextMap.maxFileSizeKb` (512 by default).
- **Parse.** Reads the frontmatter (a small YAML subset) and extracts links with their line numbers: wikilinks (`[[name]]`, with alias, heading or embed), Markdown links to `.md` files, and paths in backticks that name an existing note. Links in code blocks, code spans and HTML comments are ignored.
- **Recent changes.** The "Changed" menu in the graph toolbar (Any, 30 seconds, 2 minutes, 10 minutes, 1 day, 1 week) keeps notes changed within that time bright with a halo and dims the rest; only brightness shows recency. The "Recent changes" tile counts the notes for each window and each row picks that window. Times are file modification times from the last scan and the watcher; notes without one are drawn normally.
- **Graph.** Resolves each link inside the workspace folder. One match is an edge, several matches make a wikilink ambiguous, none makes it dead. Notes get a group from the first `groupDepth` folder segments.
- **Rules.** Turn the graph and your settings into issues. Seven rules, each switched on or off separately.
- **Refresh.** A file watcher re-reads only the notes that changed (size and modified time), then recomputes the graph and the rules from cached results. The Refresh command always rescans everything.

When the limit stops a scan, the views show the partial graph with a banner, and the rules that need the whole folder (dead links, ambiguous wikilinks, orphans, folders without index) are suspended instead of reporting false alarms.

## Why it is built this way

- **Generic by design.** No folder name, file name or field name has a special meaning. Groups come from the folder structure, and every convention is a setting with a neutral default. Rules that depend on a convention are off by default.
- **Read-only, local, no telemetry.** The extension never writes to disk, never opens a network connection and has no runtime dependencies. The graph view loads nothing from the network, runs under a strict content security policy and gets a plain JSON graph; it can ask the extension to open a note only if that note is in the current graph.
- **Logic without VS Code.** Everything in `lib/` runs in plain Node and reads files through an injected file source. That is why the unit tests need no editor, and why the extension reads files through `vscode.workspace.fs`, which also covers remote and virtual workspaces.
- **No build step.** Plain CommonJS files, packaged by a shell script from an allowlist of files.

## Settings

All settings are under `contextMap.`; all but `openGraphOnShow` can differ per workspace folder.

- `openGraphOnShow`: open the graph when the Context Map view is shown in the activity bar (default on; window-wide, not per folder)
- `include`: globs of files to scan (default `**/*.md`, `**/*.markdown`)
- `exclude`: globs never scanned (default `node_modules`, `vendor`, `.git`, `dist`, `build`, `out`, `.venv`, `var`, `cache`, `.cache`, `coverage`, `target`, `__pycache__`, `.next`, `.nuxt`, `.gradle`, `.tox`, `.mypy_cache`, `tmp`); `.gitignore` is not read; see [Ignoring folders](#ignoring-folders) for `.contextmapignore`
- `groupDepth`: how many leading folder segments form a group (default 1)
- `descriptionField`: frontmatter field with the description (default `description`)
- `indexFileNames`: names that make a note the index of its folder (default `README.md`, `index.md`)
- `orphanIgnore`: globs the orphan rule skips (default `CHANGELOG.md`)
- `requiredFields`: list of `{ glob, fields }`, fields that matching notes must have (default empty)
- `useIgnoreFiles`: read `.contextmapignore` files (default on)
- `pathLinks`: count a path in backticks as a link when it names an existing note (default on)
- `maxFiles`, `maxFileSizeKb`: scan limits (defaults 10000 and 512)
- `rules.deadLink`, `rules.ambiguousWikilink`, `rules.fileWarning`, `rules.requiredFields`: on by default
- `rules.missingDescription`, `rules.orphan`, `rules.folderWithoutIndex`: off by default

Glob syntax: `*`, `**`, `?`, `{a,b}`; a pattern without a slash matches a name at any depth. Matching is case-insensitive.

## Limitations

- **Hard limits on hostile input.** A cloned folder can contain files made to slow the editor down, so the extension caps what it reads: glob patterns longer than 256 characters or with more than 32 wildcards are skipped, at most 100 entries of each glob setting are used, a note keeps at most 1000 links, a workspace folder keeps at most 5000 issues (the Issues view then shows "Issue list truncated"), and an ambiguous-wikilink message names at most 5 candidates. Every cut is reported, none is silent. Long loops yield to the editor every 20 ms.
- **Not limited yet:** the total number of links in a folder. 10000 notes with 1000 links each (about 60 MB of Markdown) need about 1.4 GB of memory. With 100 hostile exclude patterns, each file event costs about 27 ms.
- **Large graphs.** The graph draws every note up to 10000 visible notes; above that it draws only the group discs and the links between them and asks for a group filter (hiding the unlinked notes also helps). At most 25 labels are shown at a time. Scan time on a large folder and the behaviour inside a real VS Code window have not been measured yet.
- **Markdown only.** Files with other extensions are never notes, and links to them are ignored.
- **Symlinks are skipped**, files and folders alike.
- **Not supported:** VS Code for the Web (vscode.dev, github.dev) and reference-style links. Indented code blocks are not detected, so links inside them count.
- **What is skipped comes only from `contextMap.exclude` and `.contextmapignore` files.** `.gitignore` and `files.exclude` are not read.
- **Links never cross workspace folders.** In a multi-root workspace each folder has its own graph.
- **Remote and Windows:** files are read through the VS Code file API, but only the unit and smoke tests run in CI; remote workspaces and Windows are not covered by them.

## License

[MIT](./LICENSE)
