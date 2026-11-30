# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- Graph toolbar menu "Changed" (Any, 30 seconds, 2 minutes, 10 minutes, 1 day, 1 week): notes changed within the window are drawn bright with a halo (newer is brighter), the rest and their links are dimmed; colours still show the group. The graph payload carries each note's modification time
- Tile "Recent changes": live counts of notes changed in each window; every row selects that window
- Tooltip shows when a note last changed
- Showing the Context Map view in the activity bar opens the graph in the editor area (setting `contextMap.openGraphOnShow`, default on)
- `.contextmapignore` files: gitignore-style patterns in any folder of the opened workspace folder exclude folders and notes; an ignored folder is never entered; changing the file rescans the folder
- Setting `contextMap.useIgnoreFiles` (default on) to switch ignore files off
- Graph toolbar button "Unlinked notes": shows or hides the notes without any link
- Graph semantic zoom: zoomed out, group discs and one bundle per pair of linked groups (as wide as their number of links); in between, sub-folder halos and labels and the links of hubs; zoomed in, every link and note titles; the levels cross-fade
- Group labels show the number of notes and of linked notes; the group tooltip adds the number of sub-folders

### Changed
- The side panel for the selected note is gone, so the graph uses the full width; the selection is still highlighted with its neighbours and read out to screen readers, the tooltip shows the description, double-click or Enter opens the note
- The "Folder health" tile is removed
- The graph draws every note up to 10000 visible notes (was 2000); zoomed out it draws a sample of the links between groups and skips what is off screen
- Graph look: small dots coloured per group, thin translucent edges, Fit frames every shown note
- Graph layout: each group is a disc; linked notes form its core, notes without links a tidy ring around it with one arc per sub-folder (no more wide grid of unlinked notes); discs are packed without overlap and linked groups sit closer together; a note linked to many groups stays in its own group. Layout of a large folder is several times faster
- Graph labels: at most 25 at a time, never overlapping each other, the legend or the status line; hover and selection first, then search matches, neighbours of the selection, groups, sub-folders and the best-linked notes
- Zoomed out, links between groups are bundles instead of a sample of single links; links are drawn with plain blending, so a dense core no longer glows into a hairball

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
