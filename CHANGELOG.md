# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to [Semantic Versioning](https://semver.org/).

## [0.1.1] - 2026-11-30

### Added
- Links to files that exist but are not scanned (excluded or ignored) are no longer dead links; the links tile counts them as "Outside scan (ignored files)"

### Fixed
- The Markdown issues document escapes link, HTML and emphasis characters in paths, folder names and messages, so a note name cannot become a clickable link; link targets quoted in messages are cut at 200 characters
- The modified time in the graph is whole milliseconds on every file system

## [0.1.0] - 2026-11-30

First public release.

### Added
- Issues view in the activity bar: rule, note, issue; click opens the note at the line; a badge shows the issue count
- Issues view commands: Expand All, Copy as Text (all issues, one rule or one path) and Open as Document (an untitled Markdown tab; nothing is written to disk)
- Problems panel entries for the enabled rules (collection `context-map`)
- Rules: `deadLink`, `ambiguousWikilink`, `fileWarning`, `requiredFields` (on by default); `missingDescription`, `orphan`, `folderWithoutIndex` (off by default)
- Links: wikilinks (alias, heading, embed), Markdown links to `.md`/`.markdown` files, paths in backticks that name an existing note; links inside code and HTML comments are ignored
- Graph view in the editor area, opened from the activity bar icon (setting `contextMap.openGraphOnShow`, default on) or with **Open Graph**
- Graph layout: one disc per group of folders; linked notes form its core, notes without links a ring around it with one arc per sub-folder; discs packed without overlap, linked groups closer together. A group dominated by one sub-folder (over 60 % of more than 200 notes) is split by that folder's children, up to four levels deep
- Graph semantic zoom: zoomed out, group discs and one bundle per pair of linked groups; in between, sub-folder halos and labels and the links of hubs; zoomed in, every link and note titles
- Graph tools: search, legend with group toggles, edge-type filter, "Unlinked notes" toggle, keyboard navigation, tooltip with the description and the last change, double-click or Enter opens the note; up to 10000 visible notes, at most 25 non-overlapping labels
- "Changed" menu (Any, 30 seconds, 2 minutes, 10 minutes, 1 day, 1 week) and the "Recent changes" tile: notes changed within the window are drawn bright, the rest dimmed
- Look: monospace font, notes in neutral slate tones with no colour per group, a single red accent for issues, counters and bars, so problems stand out; follows the light or dark VS Code theme
- Tiles below the graph: issues by rule, last scan duration, last file events, links by type, per-group counters
- `.contextmapignore` files with gitignore-style patterns in any folder of the opened workspace folder (setting `contextMap.useIgnoreFiles`, default on)
- Settings for include and exclude globs, group depth, description field, index file names, orphan ignore list, required fields per glob, scan limits (default 10000 files, 512 KB per file) and every rule
- Incremental refresh through a file watcher; multi-root workspaces with one graph per folder
- Support for remote and virtual workspaces (files are read through `vscode.workspace.fs`); limited support for untrusted workspaces (scan limits cannot be raised)
- Read-only: no network access, no telemetry, no runtime dependencies
- Limits on hostile input: glob patterns up to 256 characters and 32 wildcards, at most 100 entries per glob setting, 1000 links per note, 5000 issues per workspace folder (with an "Issue list truncated" item), 5 candidates per ambiguous-wikilink message; a `.contextmapignore` file over 64 KB is skipped; long loops yield every 20 ms; the Markdown link parser runs in linear time
- Default `exclude` covers 19 common build, dependency and cache folders
- Packaging without `vsce` (`build.sh`), unit and smoke tests that run without VS Code
