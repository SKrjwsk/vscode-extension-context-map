# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- Showing the Context Map view in the activity bar opens the graph in the editor area (setting `contextMap.openGraphOnShow`, default on)
- `.contextmapignore` files: gitignore-style patterns in any folder of the opened workspace folder exclude folders and notes; an ignored folder is never entered; changing the file rescans the folder
- Setting `contextMap.useIgnoreFiles` (default on) to switch ignore files off

### Changed
- The graph draws every note up to 10000 visible notes (was 2000); zoomed out it draws a sample of the links between groups and skips what is off screen
- Graph look: small glowing dots coloured per group, thin translucent edges, labels only where they fit, cluster centres on an ellipse so groups separate, Fit frames every shown note

## [0.1.0] - 2026-11-30

### Added
- Issues view in the activity bar: rule, note, issue; click opens the note at the line; a badge shows the issue count
- Problems panel entries for the enabled rules (collection `context-map`)
- Graph view: one cluster per group of folders, notes sized by incoming links, legend with group toggles, search, edge-type filter, tooltip, side panel with incoming and outgoing neighbours, keyboard navigation
- Tiles below the graph: issues by rule, last scan duration, last file events, links by type, per-group counters
- Rules: `deadLink`, `ambiguousWikilink`, `fileWarning`, `requiredFields` (on by default); `missingDescription`, `orphan`, `folderWithoutIndex` (off by default)
- Links: wikilinks (alias, heading, embed), Markdown links to `.md`/`.markdown` files, paths in backticks that name an existing note; links inside code and HTML comments are ignored
- Settings for include and exclude globs, group depth, description field, index file names, orphan ignore list, required fields per glob, scan limits and every rule
- Incremental refresh through a file watcher; multi-root workspaces with one graph per folder
- Support for remote and virtual workspaces (files are read through `vscode.workspace.fs`); limited support for untrusted workspaces (scan limits cannot be raised)
- Read-only: no network access, no telemetry, no runtime dependencies
- Packaging without `vsce` (`build.sh`), unit and smoke tests that run without VS Code
