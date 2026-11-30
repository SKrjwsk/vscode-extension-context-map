# Context Map — specification

A VS Code extension that shows how the Markdown notes of the open folder connect to each other, and lists what is broken. Read-only, no network, no dependencies, works on any folder.

## Goals
1. **Understand the structure.** Open any folder of Markdown notes and see, in one view, which notes exist, how they link, which top-level folders form clusters, and where the hubs are.
2. **Be generic.** No hard-coded folder names, file names, field names or conventions. Everything that differs between projects is a setting with a neutral default. Different folder → different map and different rules.
3. **Be a public tool.** Safe by construction (read-only, local, no telemetry), works in untrusted and remote workspaces and on virtual file systems in desktop VS Code, documented, tested without VS Code, packaged without a build step.

## Non-goals
- Editing, fixing or moving notes; any write to disk
- LLM calls, network access, telemetry, runtime dependencies
- Semantic search, tags, a separate backlinks view, full Obsidian/Foam parity
- Convention-specific rules built into the code (the user configures them)
- Languages other than Markdown (`.md`, `.markdown`)
- VS Code for the Web (vscode.dev, github.dev): a web extension must be bundled into one file, which needs a build step
- Reading `.gitignore` or VS Code's `files.exclude`; only `contextMap.exclude`, `contextMap.include` and `.contextmapignore` files decide what is scanned

## Anti-goals
- A convention of one project baked in as a default (an assistant's instruction file name, a project's archive or task folder name)
- False alarms that train the user to ignore the panel (orphans in archives, links inside code blocks, dead links reported from an incomplete scan)
- A scan that blocks the editor, runs on every VS Code start, or hammers a network drive
- A graph of a huge folder that is unreadable without a filter

## Genericity rules
- Defaults may name only universal artefacts: `README.md`, `index.md`, `CHANGELOG.md`, `node_modules`, `.git`, `vendor`, `dist`, `build`, `out`, `.venv`
- Groups are derived from the workspace folder (see Data model); no folder name has a special meaning
- Rules that depend on a convention are off by default and configured by globs and field names, never coded
- Tests, fixtures, README, screenshots and the preview use synthetic data; none mentions a real project

## Constraints
- CommonJS, no npm dependencies at runtime or build time, `engines.vscode ^1.80.0`, Node 16 syntax and APIs
- All logic in `lib/` without `require('vscode')`; file access through an injected `FileSource` (below)
- UI strings, code and comments in English
- Packaging without `vsce`: `build.sh` produces `.vsix` from an allowlist of files and refuses symlinks (pattern: sibling extension `fav-files-dock`)
- Webview loads nothing from the network

## Architecture
```
lib/            pure logic, unit-tested in plain Node
  file-source.js   FileSource contract + Node `fs` adapter (tests)
  glob.js          glob matching used by include, exclude and rule settings
  ignore-file.js   `.contextmapignore` parsing and matching
  scan.js          list notes under excludes, ignore files / limits
  parse.js         frontmatter + links from one note
  graph.js         notes + edges + resolution + degrees
  rules.js         graph + settings -> issues
  layout.js        deterministic layout for the graph view: one disc per group (core of linked notes, ring of unlinked notes)
  limits.js        every limit against hostile or huge input, in one place (see Limits)
  time-slice.js    `pause()` for long loops: yields to the event loop once a synchronous stretch reaches `MAX_SYNC_MS`
  stats.js         counters for the tiles, ring buffer for the watcher log
extension.js    activation, commands, wiring
context-model.js  scan queue, watcher, per-file fingerprint (size + mtime) to skip unchanged files, notifies views (change check on counters: revision, note and issue counts, never on the issue list itself)
issues-tree.js  tree view + Diagnostics
graph-panel.js  webview host (CSP, messages)
media/          webview HTML/JS/CSS, icons; `recency.js` = pure recency helpers shared by the webview (global `ContextMapRecency`) and the tests
```
- `FileSource` = `{ listDir(dir), readBytes(path), stat(path) }`; paths relative to the workspace folder, `/` separators, exactly as the file system returns them. `listDir` returns `{ name, type: 'file' | 'dir' | 'symlink' }`. The extension implements it over `vscode.workspace.fs`, so remote (SSH, WSL, containers) and virtual file systems work; tests implement it over Node `fs` (`lstat`) or an in-memory map.
- The webview gets a plain JSON graph; it never touches the file system. It asks the host to open a note by `{ root, path }`; the host looks the pair up in the current graph and opens only a known note. A string from the webview is never joined onto a URI.
- `extensionKind` is not set (runs in the workspace extension host, next to the files).

## Data model
- Paths: `path` is the original relative path (used for I/O and display). Matching (links, globs, names) uses a key = NFC-normalised, lower-cased with `String.prototype.toLowerCase()`. All glob and name matching is therefore case-insensitive on every OS
- `Note = { path, folder, group, title, description, fields, isIndex, warnings[] }`; `folder` = directory part of `path` (`''` at the root); `fields` = frontmatter keys → string or string array
- `group` = the first `contextMap.groupDepth` (default 1) segments of `folder`, joined with `/`. A note in a shallower folder belongs to its own folder; root-level notes form the root group, labelled with the workspace folder name. With the default, every first-level folder is one group
- `Edge = { from, to, type: 'wikilink' | 'mdlink' | 'path', line }`; one edge per link occurrence, `line` 1-based
- `Dead = { from, target, type, line }`; `Ambiguous = { from, target, candidates[], line }`. An ambiguous wikilink creates no edge; all links to the same target share one frozen `candidates` list (sorted paths)
- `Graph = { root, notes, edges, dead, ambiguous, inDegree, outDegree, groups, complete }`; degrees count distinct other notes (self-links ignored); `complete` is false when `maxFiles` stopped the scan
- `Issue = { rule, path, line, message, severity }`; rules without a position use line 1. `computeIssues` (async, yields while matching globs) returns `{ issues, truncated }`: at most `MAX_ISSUES_PER_FOLDER` issues in rule order, `truncated` true when more were found

## Parsing
- Bytes are decoded with `TextDecoder('utf-8', { fatal: true })`; a BOM is stripped; CRLF and CR become LF. A decode failure (including binary content) is a note warning and the note is not parsed
- Parsing is linear in file size (no backtracking regular expressions). A line with a `](` gets lookup tables (end of the destination at the same parenthesis depth, next blank, next `)`, next `>`) built in one pass, so each Markdown link destination is read in constant time
- At most `MAX_LINKS_PER_NOTE` (1000) links are kept per note, in file order; a note with more gets the note warning "More than 1000 links; only the first 1000 are used" and the rest of it is not searched for links
- Frontmatter: a block between a first-line `---` and the next line that is `---` or `...`. Supported YAML subset: `key: value` scalars, quoted strings, `>`/`|` block scalars, inline and block lists of scalars. Keys are case-sensitive; a repeated key keeps the last value; anything else is ignored. An unterminated block is a note warning, never a crash. Frontmatter is not scanned for links
- Links, extracted with line numbers, outside fenced code (```` ``` ````, `~~~`), inline code spans and HTML comments. Indented code blocks are not detected
  - wikilink `[[target]]`, `[[target|alias]]`, `[[target#heading]]`, embed `![[target]]`. `[[]]` and `[[#heading]]` are ignored; a target with an extension other than `.md`/`.markdown` is ignored
  - Markdown link `[text](path.md)`, `[text](path.md#heading)`, `[text](<path with spaces.md>)`; the target is percent-decoded. Only targets ending in `.md`/`.markdown` (after removing `#…` and `?…`) are links; URLs (`scheme:`), mail links, bare `#anchors`, images and reference-style links are ignored
  - path in backticks: an inline code span whose whole content is a path ending in `.md`/`.markdown`; an edge **only** when it resolves to an existing note, otherwise silently ignored (never an issue)
- Title: frontmatter `title`, else first `# ` heading, else file name without extension
- Description: value of the field named by `contextMap.descriptionField` (default `description`), else empty
- Resolution (within one workspace folder; never outside it):
  - `\` in any target is read as `/`; a `#heading` part is dropped and never validated
  - wikilink: a target starting with `./` or `../` resolves relative to the note; otherwise it matches every note whose path without extension equals the target or ends with `/` + target (so `[[name]]` and `[[folder/name]]` both work). The extension is optional. One match = edge; several = `ambiguous`; none = `dead`
  - Markdown link: relative to the note, or to the workspace folder when it starts with `/`; normalised; the extension is mandatory. Exact match = edge. No match = `dead`; when a note differs only in case or normalisation, the message says so (the link breaks on case-sensitive systems and on GitHub)
  - path in backticks: relative to the note first, then to the workspace folder
  - a target that normalises to a path above the workspace folder is `dead`

## Rules (each toggled separately; severity in brackets)
- `deadLink` (error, **on**): wikilink or Markdown link without a target
- `ambiguousWikilink` (warning, **on**): wikilink matches several notes; the message names the first `MAX_NAMED_CANDIDATES` (5) candidates and counts the rest ("… and N more")
- `fileWarning` (information, **on**): note warnings (unreadable, not UTF-8, larger than `maxFileSizeKb`, unterminated frontmatter, more than 1000 links)
- `missingDescription` (warning, **off**): note has no non-empty field named by `contextMap.descriptionField`
- `orphan` (information, **off**): no other note links to it; skipped for index notes and files matching `contextMap.orphanIgnore` (default `["CHANGELOG.md"]`)
- `folderWithoutIndex` (information, **off**): folder that directly contains notes but none whose name is in `contextMap.indexFileNames` (default `["README.md", "index.md"]`). Notes with those names are index notes, the hubs of their folder in the graph. Shown in the Issues tree only (no file to attach a diagnostic to)
- `requiredFields` (warning, **on**, empty by default): `contextMap.requiredFields` = list of `{ glob, fields[] }`, e.g. `[{ "glob": "docs/decisions/*.md", "fields": ["status", "date"] }]`; a field is missing when absent, an empty string or an empty list. This is how a project encodes its own conventions
- While `Graph.complete` is false, `deadLink`, `ambiguousWikilink`, `orphan` and `folderWithoutIndex` are not reported (their result depends on notes that were not scanned)

## Settings
All settings have `resource` scope, so each workspace folder can have its own values.
- `contextMap.include` (globs; default `["**/*.md", "**/*.markdown"]`; only `.md`/`.markdown` files are ever notes)
- `contextMap.exclude` (globs; default `["node_modules", "vendor", ".git", "dist", "build", "out", ".venv", "var", "cache", ".cache", "coverage", "target", "__pycache__", ".next", ".nuxt", ".gradle", ".tox", ".mypy_cache", "tmp"]`)
- `contextMap.groupDepth` (integer ≥ 1, default 1), `contextMap.descriptionField`, `contextMap.indexFileNames` (file names), `contextMap.orphanIgnore` (globs), `contextMap.requiredFields`, `contextMap.rules.<rule>` (boolean)
- `contextMap.useIgnoreFiles` (boolean, default `true`): read `.contextmapignore` files (below); `false` ignores them
- `contextMap.pathLinks` (boolean, default `true`): paths in backticks create edges
- `contextMap.maxFiles` (default 10000), `contextMap.maxFileSizeKb` (default 512; larger files are notes without parsing, with a warning)
- Glob syntax (`lib/glob.js`): `*`, `**`, `?`, `{a,b}`, matched against the path relative to the workspace folder; a pattern without `/` matches a file or folder name at any depth. An invalid pattern, a pattern longer than `MAX_GLOB_LENGTH` (256) characters or with more than `MAX_GLOB_WILDCARDS` (32) wildcards (`*`, `?`, `{` and `,` inside braces), or a malformed `requiredFields` entry is skipped and reported once in the "Context Map" output channel
- `include`, `exclude`, `orphanIgnore` and `requiredFields`: only the first `MAX_GLOBS_PER_SETTING` (100) entries are used, before validation; the cut is reported once

## Ignore files (`.contextmapignore`)
A gitignore-style file that excludes folders and notes without touching settings. Implemented in `lib/ignore-file.js`; patterns compile through the automaton matcher of `lib/glob.js` (no backtracking regular expressions, size-capped patterns), and matching a path against the rules yields by time.
- Where: any folder of the opened workspace folder. The scan reads the file (through the `FileSource`, so remote and virtual workspaces work) when it enters the folder; its patterns apply to that folder and everything below it, relative to that folder. The file name is exactly `.contextmapignore`. Nothing above the opened workspace folder is read: an ignore file in a parent of the workspace folder has no effect, so put one in the folder you open
- Syntax: one pattern per line; blank lines and lines starting with `#` are skipped; trailing spaces and tabs are trimmed; a trailing `/` matches directories only; a leading `/` or a `/` in the middle anchors the pattern to the folder of the ignore file; a pattern without `/` matches a name at any depth below; `*`, `**`, `?`, `{a,b}` as in the glob syntax; `!pattern` re-includes; `\#` and `\!` at the start of a line are literal. UTF-8, BOM and CRLF are accepted. Matching is case-insensitive
- Order: within one file the last matching pattern wins; a deeper file is evaluated after a shallower one, so it overrides it
- An ignored folder is never listed or entered (that is the saving), so a `!` pattern cannot re-include a file below an ignored folder, as in git. Unignore the folder itself, or do not ignore it and ignore its contents selectively
- Combines with `contextMap.include` and `contextMap.exclude`: a note excluded by any of them is not scanned. The ignore file is not a note (not Markdown). A symlinked ignore file is not followed
- Limits: the file is `stat`-ed first; a file over `MAX_IGNORE_FILE_BYTES` (64 KB) is not read and counts as empty (a `FileSource` reads only whole files). Only the first `MAX_IGNORE_PATTERNS` (1000) patterns of a file are used. An unreadable file counts as empty, and an invalid or oversized pattern is skipped; each problem is reported once per workspace folder in the "Context Map" output channel and the scan continues
- Refresh: a created, changed or deleted `.contextmapignore` (watcher event, same debounce) triggers a full scan of that workspace folder. An incremental update of a note applies the ignore files above it (looked up top-down, memoised per update), so a changed note inside an ignored folder stays out and the result equals a fresh scan. A watcher event of an ignore file inside an excluded folder, or with `useIgnoreFiles` off, is dropped

## Scan and refresh
- No scan at VS Code start: the extension activates when a Context Map view is opened or a Context Map command runs; then it scans every workspace folder
- Asynchronous and cancellable; reads at most 4 files at a time; yields to the event loop (`setImmediate`) after every 50 files and every 50 layout iterations, and whenever a synchronous stretch has reached `MAX_SYNC_MS` (20 ms, `lib/time-slice.js`): between glob patterns while a path is matched against `include`/`exclude`, between the rules of ignore files, between notes while parsing, and between glob tests of the `orphan` and `requiredFields` rules. A stretch therefore lasts at most `MAX_SYNC_MS` plus one unit of work (one glob test, or one note parse: up to ~50 ms for a 512 KB note dense with code spans)
- Applies excludes and ignore files before descending into a folder; symlinks (files and folders) are not followed, which also rules out loops; `stat` before reading, files over `maxFileSizeKb` are not read
- At `maxFiles` notes the scan stops: the views show the partial graph with a banner "Limit of N notes reached; raise `contextMap.maxFiles` or narrow `contextMap.include`/`exclude`". There is no total count, because the rest was not listed
- Incremental: `FileSystemWatcher` on Markdown files, 500 ms debounce; changed, created and deleted files are re-read (fingerprint first), then the graph and all rules are recomputed from cached parse results. A change of `include`, `exclude`, `useIgnoreFiles`, `groupDepth`, `descriptionField`, `maxFiles` or `maxFileSizeKb` triggers a full scan; other settings recompute from the cache. The Refresh command always runs a full scan (watchers can miss events on network and remote file systems)
- Every file access is wrapped; a failure becomes a note warning or, for a folder, a line in the output channel
- Multi-root: one graph per workspace folder; links never cross folders. A workspace folder nested inside another is excluded from the outer folder's scan
- Measured scan cost: a folder tree with ~345,000 non-note files needed ~12 s for one full directory walk (about 36 µs per entry) before the walk was optimised; parsing is cheap, ~100 ms per 1000 notes. The walk skips non-folder, non-Markdown entries without sorting or glob matching and awaits only every 50 entries. On a synthetic tree of 60,000 non-note files in 1,500 folders plus 20 notes (local disk, Node `FileSource`, default-sized exclude list) the walk went from ~165 ms to ~53 ms; the remote or virtual file system case and the real-tree time after the optimisation are **unmeasured**. Users with huge generated trees should add them to `contextMap.exclude`

## Views
- **Issues tree** (activity bar container "Context Map"): with several workspace folders, folder → rule (count) → note → issue; with one, rule (count) → note → issue. Click opens the note at the line; Refresh command; badge with the issue count; `viewsWelcome` for no open folder and for a folder without Markdown. A folder whose issues were cut at `MAX_ISSUES_PER_FOLDER` shows the item "Issue list truncated at 5000" above the rules; counts, badge, Problems panel and graph show the kept issues only
- **Opening the graph**: showing the Context Map view (activity bar icon) opens the graph panel in the editor area once per change from hidden to visible, without taking focus; an existing panel is revealed, never duplicated, and nothing happens while it is visible. Setting `contextMap.openGraphOnShow` (window scope, default on) switches it off; the Open Graph command always works
- **Problems panel**: one `DiagnosticCollection` named `context-map`, mirroring the enabled rules except `folderWithoutIndex`
- **Graph** (webview, one workspace folder at a time, folder picker when there are several): each group is a disc. Its linked notes (at least one link to or from another note) form the core of the disc; its notes without any link sit in a faint ring around the core, sorted by path, so each sub-folder fills one arc of the ring. A cluster disc is not a note: no degree, no issues, not a link target. Notes are small dots coloured by group (palette repeats when there are more groups than colours): linked notes have a radius of 1.5 to 7 px, growing with the square root of in-degree, unlinked notes 1.1 px at 35 % opacity; both grow with the square root of the zoom. Larger notes get a faint halo, drawn additively on dark themes except zoomed out. Edges are thin (0.8 px), translucent, in the colour of the source group, drawn with plain blending (additive edges melt a dense core into a glowing hairball and double the raster time); the selected note's edges are drawn in a hot colour, the hovered note's a little brighter
  - **Unlinked notes**: toolbar toggle "Unlinked notes (N)", a real button with `aria-pressed`, default on, saved per folder in the webview state. Off, the unlinked notes are not drawn, leave the keyboard list and the visible count (so hiding them can bring a large folder under the draw limit), and each disc shrinks to its core
  - **Semantic zoom**, three levels that cross-fade over a zoom band (measured on a log scale): **overview** (full below zoom 0.4, gone at 0.7): group discs with a translucent fill and outline, and one curved bundle per pair of groups with links between them, from disc edge to disc edge, coloured from one group to the other, 1.5 px plus 1.1 px times the square root of the number of links (edge-type filter applied), at most 12 px; no single links. **Middle**: a faint halo and a label in the group colour for every sub-folder (the folder one level below the group folder; in a group dominated by one folder, its children, see Layout) with at least 2 linked notes and at least 2 % of its group's linked notes; links that touch a hub (the best-linked 5 % of the linked notes, at least 3 links); bundles at 35 %. **Detail** (from zoom 1, full at 1.8): every link, links between groups as single faint lines; bundles gone
  - **Labels** (screen space): at most 25 per frame, group labels included, placed greedily in priority order: hovered and selected note (always, as pills), search matches, neighbours of the selection, group labels (largest group first), sub-folder labels (middle level only, not while a note is selected or a search is active), hub titles from zoom 0.7, other titles from zoom 1.6, best-linked first. A label is drawn only where its measured box (plus 3 px) covers no label drawn before it, the legend or the status line; a note title tries below, above and right of its note. Group label: name, number of notes and number of linked notes (only the number of notes when the disc is smaller than 40 px on screen); zoomed out and on small discs in the middle of the disc, otherwise above it (else below). Titles are cut to 30 characters. Group labels step back during a search and, for other groups, while a note is selected
  - Fit frames every shown note. Legend with group toggles and a key; search (substring of title or path, case-insensitive); edge-type filter; tooltip (note: path, description, in/out, time of the last change; group, zoomed out: notes, linked notes, notes without links, sub-folders); click selects a node and its neighbours; double-click or Enter opens the note; there is no side panel, the graph uses the full width. The selected note's title, path, in/out and issues are announced through a visually hidden live region (`aria-live="polite"`); red ring = issue from an enabled rule, red cross stub = dead link
  - Draw limit: up to `MAX_DRAWN_NOTES` (10000, `lib/limits.js`) visible notes every note is drawn; above that only the discs, the bundles and the group labels are drawn, a banner asks for a group filter or hiding the unlinked notes, and a click on a disc shows only that group. The host sends the limit in the graph payload (`maxDrawnNotes`) and always sends every note, so the webview keeps no copy and a filter brings the notes back. To keep a frame short the webview skips notes, links and halos outside the view, skips links shorter than 2 screen pixels and links whose level is faded out, fills notes with a radius of 2.5 px or less as squares, and measures each label text once per font
  - Payload from the layout: per group `radius` and `coreRadius`, per note `subgroup` (index into `subgroups`), and `subgroups` = `[{ group, label, count, linked, x, y, radius }]`, one per sub-cluster (sub-folder, or child of the dominant folder in a dominated group); malformed sub-folder entries are dropped by the webview
- **Recent changes** (toolbar select "Changed:", a real `<select>`): Any (default, no dimming), 30 seconds, 2 minutes, 10 minutes, 1 day, 1 week. Colour encodes the group, so recency uses brightness only, never hue. With a window chosen, notes whose modification time lies within it are drawn at full strength with a bright core (text colour) and a halo in the group colour, the brightness falling from 1 to 0.7 from the newest to the edge of the window; other notes are drawn at 10 % opacity, links between two in-window notes are strengthened and all other links drawn at 20 %. Dark themes blend additively, light and high-contrast-light themes use plain opacity. Fade of 220 ms when the window changes, instant with `prefers-reduced-motion`. The pulse ring on watcher events stays
  - Data: the modification time (`mtime`, epoch milliseconds) from the scan's `stat` and from the watcher update; the payload carries it per note as `modified`. A `FileSource` or a failed `stat` that gives no time (the in-memory source used by tests) leaves `modified` `null`: unknown age, the note is drawn normally and is not counted. A time in the future (clock difference to the file system) counts as just changed. The window is evaluated against the webview's clock at draw time
  - Refresh: while a window is chosen and the page is visible the view is re-evaluated every second for windows under 10 minutes and every 30 seconds for longer ones; with Any, or while the page is hidden, no timer exists. The chosen window is part of the webview state saved per folder
- **Tiles** (below the graph): issues by rule (toggles the rule's highlight), last scan duration and last change time, the watcher log (below), links by type, "Recent changes": number of notes changed in the last 30 seconds, 2 minutes, 10 minutes, 1 day, 1 week (cumulative, so a note changed 20 seconds ago is in every row), unknown-age notes stated separately; each row is a button that selects that window, the selected row again selects Any. The counts follow the same timer, otherwise they change with the next graph update
- **Watcher log tile**: lists the file events the VS Code file watcher reported since the extension started (created, changed, deleted, the scan time and the change in the number of links), at most the last 20. It is not a git history and does not show older changes; changes older than the extension session come from the file modification times read at scan, shown through "Changed:" and "Recent changes"
- Theme: colours from `--vscode-*` variables, group palette readable on light, dark and high-contrast themes; recency brightness differences are checked on a dark and a light background. Keyboard: Tab moves between notes in path order, arrows jump to a neighbour, Enter opens, Esc clears the selection
- Layout (`lib/layout.js`, in the extension host): notes sorted by path, seeded pseudo-random start, fixed iteration counts; the same graph gives the same positions regardless of file listing order. Per group, the linked notes are simulated in the group's own coordinates (repulsion within a 32-unit grid neighbourhood, springs along links: stronger within a sub-folder than between sub-folders, none between groups; a pull towards the sub-folder's anchor, which points to the middle of that sub-folder's arc of the ring) and kept inside a core radius of 12 + 7 × √(linked notes). The unlinked notes are not simulated: they fill rows of a ring 8 units outside the farthest linked note, 6 units apart, the notes spread evenly over the rows and assigned in path order by angle from the top. The disc radius is the outer edge of the ring. The discs start on an ellipse (width 1.5 × height) and are packed: pulled towards the middle, linked groups pulled together (log of the number of links), overlaps pushed apart (24 units of padding, the larger disc moves less), and a final pass removes every overlap. **Dominated groups** (constants `DOMINANT_SHARE` 0.6, `DOMINANT_MIN_NOTES` 200, `DOMINANT_MAX_DEPTH` 4 in `lib/layout.js`): when one folder below the end of the chain holds more than 60 % of a group's notes and the group has more than 200 notes, the sub-clusters (halos, labels, ring arcs, anchors) are taken from that folder's children instead of the first folder level; the descent repeats while the rule holds, at most 4 folders deep. The labels of the sub-clusters carry the path descended through (`Sources/child`); notes directly in a descended folder form one extra sub-cluster labelled with that folder's own name; folders beside the dominant one keep their own label. Balanced and small groups are unchanged. Simulation and packing run in chunks that yield

## Security and privacy
- Read-only; no network; no telemetry; no `eval`; no remote code
- Webview: strict CSP with nonce (`default-src 'none'`), scripts and styles from the extension only, text inserted with `textContent` (note titles, paths and descriptions are untrusted), `localResourceRoots` limited to `media/`, `enableCommandUris` off
- Host validates every message from the webview: known `type` only, expected fields and string types, unknown messages dropped; `openFile` only for a `{ root, path }` present in the current graph
- `capabilities.untrustedWorkspaces = { supported: 'limited', restrictedConfigurations: ['contextMap.maxFiles', 'contextMap.maxFileSizeKb'] }`: everything works (reads files, executes nothing from the workspace), but an untrusted workspace cannot raise the limits; `capabilities.virtualWorkspaces = true`
- No file content leaves the machine; the published package contains no user data
- The workspace controls the settings in `.vscode/settings.json` and the `.contextmapignore` files, also in Restricted Mode. Hostile input cannot block or exhaust the extension host beyond the limits below: glob patterns are size-capped and matched by an automaton, every loop over patterns, notes or rules yields by time, and links, issues and message lengths are capped

## Limits
All in `lib/limits.js`; an oversized input is cut or skipped, never a crash, and the cut is reported (output channel, note warning or Issues tree item).
- `MAX_SYNC_MS` 20: time budget of a synchronous stretch in scan, parse and rule loops (see Scan and refresh)
- `MAX_GLOB_LENGTH` 256 characters and `MAX_GLOB_WILDCARDS` 32 per glob pattern (settings and ignore files); a longer or wilder pattern is skipped and reported once
- `MAX_GLOBS_PER_SETTING` 100: entries used from `include`, `exclude`, `orphanIgnore` and `requiredFields`
- `MAX_IGNORE_FILE_BYTES` 64 KB per `.contextmapignore` (a larger file is not read) and `MAX_IGNORE_PATTERNS` 1000 patterns per file
- `MAX_LINKS_PER_NOTE` 1000: links kept per note; more → one note warning
- `MAX_ISSUES_PER_FOLDER` 5000: issues kept per workspace folder; more → `truncated` and the Issues tree item "Issue list truncated at 5000"
- `MAX_NAMED_CANDIDATES` 5: candidates named in an ambiguous-wikilink message
- `MAX_DRAWN_NOTES` 10000: visible notes drawn in the graph (see Views)
- `contextMap.maxFiles` and `contextMap.maxFileSizeKb` (settings, restricted in untrusted workspaces)
- Not limited: the total number of links of a workspace folder. At `maxFiles` notes with 1000 links each (10 million links, a ~60 MB folder) the parse cache and the graph take ~1.4 GB of heap and `buildGraph` runs ~1.2 s without yielding (Node, synthetic data)

## Performance targets (to verify)
- Measured on a synthetic 5000-note fixture through the Node `FileSource`: first scan time **unmeasured** (target set by the owner after the first measurement); incremental update of one note under 50 ms
- Responsiveness: no single synchronous step longer than 50 ms during scan and layout, checked by timing each chunk in the fixture run. Hostile input (Node, in-memory `FileSource`, longest time a 1 ms timer could not fire): an ignore file of 1000 patterns `*a*a…*ab` (30 stars) over 100 notes with 200-character names, ~6 s in total, longest block ~21–28 ms; 100 such patterns in `orphanIgnore` plus 100 in `requiredFields` over 50 notes, ~0.6 s, longest block ~26 ms; a 512 KB line of `[](((` or `[](<` parses in ~10 ms; 300 notes with 2000 ambiguous wikilinks each give 5000 issues and a fingerprint of 32 characters, ~54 MB heap. In the smoke run (stubbed VS Code), ten 480 KB notes of code spans block for at most ~70–95 ms, a single parse being ~25–50 ms
- Graph limit: 10000 visible notes drawn (`MAX_DRAWN_NOTES`). Layout (Node): a synthetic 10000-note graph with half of the notes unlinked (12 groups, ~1.7 links per note) ~0.45 s, longest synchronous chunk ~25 ms; the unit-test graph of 10000 notes where nearly every note is linked (1.5 links per note) ~0.95 s, longest chunk ~27 ms. Drawing in a headless Chromium canvas (software rendering, DPR 1, 1100x480 px canvas), median frame while panning, raster included, on synthetic graphs with half of the notes unlinked: 10000 notes and 17000 links 7 ms fitted (overview), 12 ms at zoom 0.6, 9 ms at 1.5, 6 ms at 3.5; 5000 notes 5, 10, 7, 6 ms. At most 25 labels in every frame. Real VS Code (GPU, DPR 2, large window): **unmeasured**

## Tests
- Runner `tests/run-tests.sh`, work files in a temp directory outside the source
- Unit (`tests/unit.test.js`, plain Node, in-memory `FileSource`): recency helpers (cumulative counts for a given now, window membership at the edge, unknown and future times, brightness ramp, timer interval, age text), decoding (BOM, CRLF, invalid UTF-8), frontmatter subset, link extraction (all kinds, code and comment skipping), resolution (alias, heading, embed, ambiguity, case, NFC vs NFD names, `\` separators, `/`-rooted links, targets above the root), globs, every rule including the suspended rules on an incomplete graph, excludes, ignore files (anchoring, directories only, depth, negation order, nested override, escapes, CRLF and BOM, limits, switch off, unlisted ignored folders, ReDoS-shaped pattern, lookup equal to the scan), limits and symlink skipping, groups at depth 1 and 2 and the root group, layout determinism and chunk length up to 10000 notes, layout geometry (linked notes in the core, unlinked notes in the ring, one arc of the ring per sub-folder in path order, no two discs overlap, a note linked to every group stays in its own disc, the sub-folder of a path), a 512 KB single-line note parsed in linear time, a 512 KB line full of `](` parsed fast; limits: oversized and over-wild globs rejected, 100 entries per glob setting, a hostile ignore file and hostile rule globs never blocking the event loop for 100 ms, 1000 links per note with one warning, 5000 issues per folder with `truncated`, at most 5 named candidates and one shared candidate list per target, an ignore file over 64 KB not read (scan and incremental lookup); `package.json`, `lib/settings.js` and the README list the same defaults
- Smoke (`tests/smoke.test.js`, stubbed `vscode`): `modified` in the payload (null when unknown) and its change after a watcher update; against a fake DOM: the recent-changes tile rows, the select options, timers only while a window is chosen, the live-region announcement of the selection; labels drawn on a recording fake canvas at five zoom levels (at most 25, none covering another, only group labels zoomed out, note titles zoomed in); the unlinked toggle (keyboard list, `aria-pressed`) and the group label counts; the draw limit (host sends all notes at 9999 and 10001; the webview, run against a fake DOM, draws all at 9999 and 10000 and only the groups at 10001), tree, diagnostics, commands, webview message validation (unknown type, wrong field types, unknown path), settings changes, rescan on ignore-file change, incremental update equal to a fresh scan with ignore files, multi-root; more than 5000 issues (truncation item in the tree, small change-check fingerprint), a run of large notes parsed without blocking the event loop for 150 ms
- Manual check before each release (not automated): one remote workspace (SSH, WSL or container) and one folder on Windows
- Fixtures are synthetic and generated in a temp directory

## Public repository standard
- README in plain English, picture first: grayscale logo (light and dark variant), one-sentence tagline, why, demo GIF from synthetic data, install both ways (the `.vsix` from the repo and build from source), first use, everyday use cases, "How it works" SVG, "Why it is built this way", limitations (no web version, symlinks not followed, `.gitignore` not read)
- `LICENSE` MIT; `CHANGELOG.md` (Keep a Changelog); SemVer, first release `v0.1.0`, tag `vX.Y.Z`
- CI on push and pull request: `tests/run-tests.sh`, `node --check` on every `.js`, `build.sh`; `permissions: contents: read`, actions pinned to a commit SHA, `persist-credentials: false`; Dependabot for `github-actions`
- `.editorconfig`, `.gitignore` (`dist/`, `.DS_Store`, `node_modules/`), `.gitattributes` (`*.vsix` and `*.png` binary, `tests/` and `.github/` `export-ignore`)
- `package.json` with `publisher`, `license`, `icon` (grayscale), `repository`, `bugs`, `homepage`
- `docs/` with the static preview on synthetic data (also served by GitHub Pages); packaged `.vsix` in the repo root, exactly one version
- Conventional Commits in English; one clean initial commit before the first push; security review by an independent reviewer before the first push
