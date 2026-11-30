'use strict';
// Webview host for the graph view. The webview gets a plain JSON graph and never touches the file
// system; it asks to open a note by { root, path }, and the host opens only a note that is in the
// current graph (the string from the webview is only compared, never joined onto a URI).
const crypto = require('crypto');
const vscode = require('vscode');
const { computeLayout } = require('./lib/layout');
const { computeStats } = require('./lib/stats');
const { MAX_DRAWN_NOTES } = require('./lib/limits');
const { isRuleActive, RULE_NAMES } = require('./lib/rules');
const { uriForPath } = require('./vscode-file-source');
const { partialScanText } = require('./issues-tree');

const VIEW_TYPE = 'contextMap.graph';
const MAX_TITLE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 400;
const MAX_EVENT_PATH_LENGTH = 300;
const MAX_MESSAGE_STRING = 4096;
const EDGE_TYPES = ['wikilink', 'mdlink', 'path'];

// ---------- messages from the webview ----------

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isShortString(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_MESSAGE_STRING;
}

// Returns a fresh, minimal message object, or null for anything that is not a known message.
function validateMessage(raw) {
  if (!isPlainObject(raw) || typeof raw.type !== 'string') {
    return null;
  }
  switch (raw.type) {
    case 'ready':
      return { type: 'ready' };
    case 'changeFolder':
      return { type: 'changeFolder' };
    case 'openFile':
      return isShortString(raw.root) && isShortString(raw.path) ? { type: 'openFile', root: raw.root, path: raw.path } : null;
    default:
      return null;
  }
}

// ---------- HTML ----------

function createNonce() {
  return crypto.randomBytes(16).toString('hex');
}

function buildCsp(nonce, cspSource) {
  return [
    "default-src 'none'",
    `style-src ${cspSource}`,
    `script-src 'nonce-${nonce}'`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

// The page is generated here, not served as a file, so the nonce is fresh for every panel.
function buildHtml({ nonce, cspSource, scriptUri, recencyUri, styleUri }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${buildCsp(nonce, cspSource)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Context Map</title>
<link rel="stylesheet" href="${styleUri}">
</head>
<body>
<div id="app">
  <div id="topbar"><span id="topTitle"></span><span id="topStats" aria-hidden="true"></span></div>
  <header id="toolbar">
    <button id="folderButton" type="button" hidden></button>
    <input id="search" type="search" placeholder="Search title or path" aria-label="Search notes by title or path" autocomplete="off">
    <span id="matchCount" class="muted" aria-live="polite"></span>
    <div id="edgeFilters" role="group" aria-label="Link types"></div>
    <button id="unlinkedButton" type="button" aria-pressed="true" title="Show or hide the notes without any link">Unlinked notes</button>
    <label id="changedLabel" for="changedWindow">Changed:</label>
    <select id="changedWindow"></select>
    <button id="fitButton" type="button">Fit</button>
    <span id="scanStatus" class="muted" role="status"></span>
  </header>
  <div id="banner" role="status" hidden></div>
  <div id="workspace">
    <main id="stage">
      <canvas id="graph" aria-hidden="true"></canvas>
      <ul id="noteList" role="listbox" tabindex="0" aria-label="Notes in path order. Tab and Shift+Tab move between notes, arrow keys jump to a linked note, Enter opens the note, Escape clears the selection."></ul>
      <aside id="legend" aria-label="Groups"></aside>
      <div id="tooltip" role="tooltip" hidden></div>
      <div id="message" hidden></div>
      <div id="announce" role="status" aria-live="polite"></div>
    </main>
  </div>
  <section id="tiles" aria-label="Statistics"></section>
</div>
<script nonce="${nonce}" src="${recencyUri}"></script>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>
`;
}

// ---------- graph payload ----------

function truncate(text, limit) {
  return text.length > limit ? text.slice(0, limit) : text;
}

function indexIssuesByNote(issues) {
  const byPath = new Map();
  for (const issue of issues) {
    const entry = byPath.get(issue.path) || { rules: [], deadLinks: 0 };
    if (!entry.rules.includes(issue.rule)) {
      entry.rules.push(issue.rule);
    }
    if (issue.rule === 'deadLink') {
      entry.deadLinks++;
    }
    byPath.set(issue.path, entry);
  }
  return byPath;
}

function buildEdges(graph, indexByPath) {
  const seen = new Set();
  const edges = [];
  for (const edge of graph.edges) {
    const from = indexByPath.get(edge.from);
    const to = indexByPath.get(edge.to);
    const type = EDGE_TYPES.indexOf(edge.type);
    const key = `${from}:${to}:${type}`;
    if (from === undefined || to === undefined || type < 0 || seen.has(key)) {
      continue;
    }
    seen.add(key);
    edges.push([from, to, type]);
  }
  return edges;
}

// Modification time in epoch milliseconds, null when the file system did not report one.
function modifiedOf(view, path) {
  const modified = view.modified ? view.modified.get(path) : null;
  return Number.isFinite(modified) ? modified : null;
}

function buildStats(view) {
  const { graph, issues } = view;
  const activeRules = RULE_NAMES.filter((rule) => isRuleActive(rule, graph, { rules: view.rules }));
  return computeStats({ graph, issues, activeRules });
}

// Durations and watcher events recorded by the model; paths are relative to the workspace folder.
function buildActivity(activity) {
  const { durations = [], events = [] } = activity || {};
  return {
    durations: durations.map(({ kind, ms, at }) => ({ kind, ms, at })),
    events: events.map(({ seq, at, path, kind, ms, linkDelta, notes }) => ({
      seq,
      at,
      path: truncate(path, MAX_EVENT_PATH_LENGTH),
      kind,
      ms,
      linkDelta,
      notes,
    })),
  };
}

// Everything the webview needs, as plain JSON: notes in path order, edges as index triples.
// Dead-link stubs and issue rings come from the computed issues, so they follow the enabled rules.
function buildGraphPayload({ folderKey, folderCount, view, layout }) {
  const { graph, issues } = view;
  const positionOfGroup = new Map(layout.groups.map((group) => [group.id, group]));
  const groupIndexById = new Map(graph.groups.map((group, index) => [group.id, index]));
  const issuesByNote = indexIssuesByNote(issues);
  const indexByPath = new Map(graph.notes.map((note, index) => [note.path, index]));

  return {
    folderKey,
    folderName: view.name,
    folderCount,
    complete: graph.complete,
    maxDrawnNotes: MAX_DRAWN_NOTES,
    banner: graph.complete ? null : partialScanText(view.maxFiles),
    edgeTypes: EDGE_TYPES,
    groups: graph.groups.map((group) => {
      const position = positionOfGroup.get(group.id) || { x: 0, y: 0, radius: 0, coreRadius: 0 };
      return { id: group.id, label: group.label, count: group.notes.length, x: position.x, y: position.y, radius: position.radius, coreRadius: position.coreRadius };
    }),
    subgroups: (layout.subgroups || []).map((subgroup) => ({ ...subgroup, group: groupIndexById.get(subgroup.group) })),
    notes: graph.notes.map((note, index) => {
      const found = issuesByNote.get(note.path) || { rules: [], deadLinks: 0 };
      return {
        path: note.path,
        title: truncate(note.title, MAX_TITLE_LENGTH),
        description: truncate(note.description, MAX_DESCRIPTION_LENGTH),
        group: groupIndexById.get(note.group),
        isIndex: note.isIndex,
        modified: modifiedOf(view, note.path),
        inDegree: graph.inDegree.get(note.path),
        outDegree: graph.outDegree.get(note.path),
        issues: found.rules,
        deadLinks: found.deadLinks,
        x: layout.notes[index].x,
        y: layout.notes[index].y,
        subgroup: layout.notes[index].subgroup,
      };
    }),
    edges: buildEdges(graph, indexByPath),
    stats: buildStats(view),
    activity: buildActivity(view.activity),
  };
}

// ---------- panel ----------

class GraphPanel {
  // pickFolder(): resolves to a workspace folder key, or undefined when the user cancels.
  constructor({ model, extensionUri, pickFolder, output }) {
    this._model = model;
    this._extensionUri = extensionUri;
    this._pickFolder = pickFolder;
    this._output = output;
    this._panel = null;
    this._ready = false;
    this._folderKey = null;
    this._sentSignature = null;
    this._layoutRun = null;
    this._opening = false;
    this._subscription = model.onDidChange(() => this._publish());
  }

  // Opens the graph when the Context Map view is shown. Never creates a second panel, never takes
  // focus from the view, and does nothing while the panel is already visible.
  async openOnViewShown() {
    if (this._panel) {
      if (!this._panel.visible) {
        this._panel.reveal(undefined, true);
      }
      return;
    }
    if (this._opening) {
      return;
    }
    this._opening = true;
    try {
      await this.show({ preserveFocus: true });
    } finally {
      this._opening = false;
    }
  }

  async show({ preserveFocus = false } = {}) {
    this._model.start();
    if (this._model.folders().length === 0) {
      vscode.window.showInformationMessage('Context Map: open a folder first.');
      return;
    }
    const key = await this._pickFolder();
    if (!key) {
      return;
    }
    this._selectFolder(key);
    this._ensurePanel(preserveFocus);
    this._panel.reveal(undefined, preserveFocus);
    this._publish();
  }

  dispose() {
    this._subscription.dispose();
    if (this._panel) {
      this._panel.dispose();
    }
  }

  // ---------- panel life cycle ----------

  _selectFolder(key) {
    this._folderKey = key;
    this._sentSignature = null;
  }

  _ensurePanel(preserveFocus) {
    if (this._panel) {
      return;
    }
    const mediaRoot = vscode.Uri.joinPath(this._extensionUri, 'media');
    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'Context Map', { viewColumn: vscode.ViewColumn.Active, preserveFocus }, {
      enableScripts: true,
      enableCommandUris: false,
      retainContextWhenHidden: false,
      localResourceRoots: [mediaRoot],
    });
    panel.webview.html = buildHtml({
      nonce: createNonce(),
      cspSource: panel.webview.cspSource,
      recencyUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'recency.js')),
      scriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'graph.js')),
      styleUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'graph.css')),
    });
    panel.webview.onDidReceiveMessage((raw) => this._onMessage(raw));
    panel.onDidDispose(() => this._onDisposed());
    this._panel = panel;
    this._ready = false;
  }

  _onDisposed() {
    this._abortLayout();
    this._panel = null;
    this._ready = false;
    this._sentSignature = null;
  }

  // ---------- messages ----------

  _onMessage(raw) {
    const message = validateMessage(raw);
    if (!message) {
      return;
    }
    if (message.type === 'ready') {
      // The webview is created again every time the tab is shown (it is not retained), so it asks for the state.
      this._ready = true;
      this._sentSignature = null;
      this._publish();
    } else if (message.type === 'changeFolder') {
      this._changeFolder();
    } else {
      this._openNote(message);
    }
  }

  async _changeFolder() {
    const key = await this._pickFolder();
    if (key && this._panel) {
      this._selectFolder(key);
      this._publish();
    }
  }

  _openNote({ root, path }) {
    if (root !== this._folderKey) {
      return;
    }
    const view = this._model.graphOf(root);
    const note = view && view.graph.notes.find((candidate) => candidate.path === path);
    if (!note) {
      return;
    }
    vscode.commands.executeCommand('vscode.open', uriForPath(view.uri, note.path));
  }

  _post(message) {
    if (this._panel && this._ready) {
      Promise.resolve(this._panel.webview.postMessage(message)).catch(() => {});
    }
  }

  // ---------- publishing ----------

  _abortLayout() {
    if (this._layoutRun) {
      this._layoutRun.signal.aborted = true;
      this._layoutRun = null;
    }
  }

  _emptyMessage() {
    const known = this._model.folders().some((folder) => folder.key === this._folderKey);
    return known ? null : 'The folder is no longer open in this window.';
  }

  async _publish() {
    if (!this._panel || !this._ready) {
      return;
    }
    const folderCount = this._model.folders().length;
    this._post({ type: 'status', scanning: this._model.isScanning, message: null });

    const view = this._model.graphOf(this._folderKey);
    if (!view) {
      this._abortLayout();
      this._sentSignature = null;
      this._post({ type: 'status', scanning: this._model.isScanning, message: this._emptyMessage() });
      return;
    }
    const signature = `${this._folderKey}|${view.revision}|${folderCount}|${view.activity.seq}`;
    if (signature === this._sentSignature) {
      return;
    }
    await this._sendGraph(view, signature, folderCount);
  }

  async _sendGraph(view, signature, folderCount) {
    this._abortLayout();
    const run = { signal: { aborted: false } };
    this._layoutRun = run;
    try {
      const layout = await computeLayout(view.graph, { signal: run.signal });
      if (!layout || run.signal.aborted || !this._panel) {
        return;
      }
      this._sentSignature = signature;
      this._post({ type: 'graph', graph: buildGraphPayload({ folderKey: this._folderKey, folderCount, view, layout }) });
    } catch (error) {
      if (this._output) {
        this._output.appendLine(`Graph failed: ${error && error.message ? error.message : error}`);
      }
    } finally {
      if (this._layoutRun === run) {
        this._layoutRun = null;
      }
    }
  }
}

module.exports = { GraphPanel, validateMessage, buildHtml, buildCsp, buildGraphPayload, VIEW_TYPE, EDGE_TYPES };
