'use strict';
// Smoke test of the VS Code layer with a stubbed `vscode` module and synthetic fixtures in a temp dir.
// Usage: node smoke.test.js <extension dir> <temp dir>
const Module = require('module');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const extensionDir = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const tmp = fs.mkdtempSync(path.join(process.argv[3] || require('os').tmpdir(), 'smoke-'));
const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- vscode stub ----------

const calls = { readDirectory: [], readFile: [], executed: [], quickPick: 0, info: [] };
const registeredCommands = new Map();
const views = {};
const collections = {};
const watchers = [];
const settingOverrides = new Map();
const listeners = { configuration: [], folders: [] };
const panels = [];
const clipboard = { text: undefined, writes: 0 };
const openedDocuments = [];
const shownDocuments = [];
const revealed = [];
let revealFailsAfter = Infinity;
let quickPickAnswer;

class EventEmitter {
  constructor() {
    this.listeners = [];
    this.event = (listener) => {
      this.listeners.push(listener);
      return { dispose: () => (this.listeners = this.listeners.filter((l) => l !== listener)) };
    };
  }
  fire(value) {
    [...this.listeners].forEach((listener) => listener(value));
  }
  dispose() {
    this.listeners = [];
  }
}

class Uri {
  constructor(path) {
    this.scheme = 'file';
    this.authority = '';
    this.path = path;
    this.fsPath = path;
  }
  static file(p) {
    return new Uri(p);
  }
  static joinPath(base, ...segments) {
    return new Uri(path.posix.join(base.path, ...segments));
  }
  toString() {
    return `file://${this.path}`;
  }
}

class TreeItem {
  constructor(label, collapsibleState) {
    this.label = label;
    this.collapsibleState = collapsibleState;
  }
}
class ThemeIcon {
  constructor(id, color) {
    this.id = id;
    this.color = color;
  }
}
ThemeIcon.Folder = new ThemeIcon('folder');
ThemeIcon.File = new ThemeIcon('file');
class ThemeColor {
  constructor(id) {
    this.id = id;
  }
}
class Range {
  constructor(startLine, startCharacter, endLine, endCharacter) {
    this.start = { line: startLine, character: startCharacter };
    this.end = { line: endLine, character: endCharacter };
  }
}
class Diagnostic {
  constructor(range, message, severity) {
    Object.assign(this, { range, message, severity });
  }
}
class RelativePattern {
  constructor(base, pattern) {
    Object.assign(this, { base, pattern });
  }
}

function fileTypeOf(stats) {
  if (stats.isSymbolicLink()) {
    return 65;
  }
  return stats.isDirectory() ? 2 : 1;
}

function missingFile(uri) {
  const error = new Error(`not found: ${uri.path}`);
  error.code = 'FileNotFound';
  return error;
}

const vscodeStub = {
  EventEmitter,
  Uri,
  TreeItem,
  ThemeIcon,
  ThemeColor,
  Range,
  Diagnostic,
  RelativePattern,
  ViewColumn: { Active: -1, One: 1 },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
  workspace: {
    workspaceFolders: [],
    openTextDocument: async (options) => {
      const document = { ...options, isUntitled: true };
      openedDocuments.push(document);
      return document;
    },
    onDidChangeWorkspaceFolders: (listener) => subscribe(listeners.folders, listener),
    onDidChangeConfiguration: (listener) => subscribe(listeners.configuration, listener),
    getConfiguration: (section, uri) => ({
      get: (key) => {
        const full = `${section}.${key}`;
        const override = settingOverrides.get(`${uri ? uri.toString() : 'window'}|${full}`);
        return override !== undefined ? override : (manifest.contributes.configuration.properties[full] || {}).default;
      },
    }),
    createFileSystemWatcher: () => {
      const watcher = { handlers: { create: [], change: [], delete: [] }, disposed: false };
      watcher.onDidCreate = (h) => watcher.handlers.create.push(h);
      watcher.onDidChange = (h) => watcher.handlers.change.push(h);
      watcher.onDidDelete = (h) => watcher.handlers.delete.push(h);
      watcher.dispose = () => (watcher.disposed = true);
      watchers.push(watcher);
      return watcher;
    },
    fs: {
      async readDirectory(uri) {
        calls.readDirectory.push(uri.path);
        try {
          return fs.readdirSync(uri.path, { withFileTypes: true }).map((d) => [d.name, d.isSymbolicLink() ? 65 : d.isDirectory() ? 2 : 1]);
        } catch (error) {
          throw missingFile(uri);
        }
      },
      async readFile(uri) {
        calls.readFile.push(uri.path);
        return new Uint8Array(fs.readFileSync(uri.path));
      },
      async stat(uri) {
        try {
          const stats = fs.lstatSync(uri.path);
          return { type: fileTypeOf(stats), size: stats.size, mtime: stats.mtimeMs };
        } catch (error) {
          throw missingFile(uri);
        }
      },
    },
  },
  window: {
    createOutputChannel: () => ({ lines: [], appendLine() {}, dispose() {} }),
    createTreeView: (id, options) => {
      const visibilityHandlers = [];
      return (views[id] = {
        id,
        options,
        badge: undefined,
        message: undefined,
        visible: false,
        visibilityHandlers,
        onDidChangeVisibility: (handler) => subscribe(visibilityHandlers, handler),
        reveal: async (element, options) => {
          if (revealed.length >= revealFailsAfter) {
            throw new Error('element not found');
          }
          revealed.push({ element, options });
        },
        dispose() {},
      });
    },
    showQuickPick: async () => {
      calls.quickPick++;
      return quickPickAnswer;
    },
    showInformationMessage: (message) => calls.info.push(message),
    showTextDocument: async (document, options) => {
      shownDocuments.push({ document, options });
      return {};
    },
    createWebviewPanel: (viewType, title, column, options) => {
      const panel = { viewType, title, column, options, visible: true, disposed: false, revealed: 0, posted: [], received: [], disposeHandlers: [] };
      panel.webview = {
        html: '',
        cspSource: 'vscode-webview-resource:',
        asWebviewUri: (uri) => ({ toString: () => `vscode-webview-resource:${uri.path}` }),
        // a real webview structured-clones messages, so only plain JSON survives
        postMessage: async (message) => panel.posted.push(JSON.parse(JSON.stringify(message))),
        onDidReceiveMessage: (handler) => subscribe(panel.received, handler),
      };
      panel.reveal = (viewColumn, preserveFocus) => {
        panel.revealed++;
        panel.lastRevealPreservedFocus = preserveFocus;
        panel.visible = true;
      };
      panel.onDidDispose = (handler) => subscribe(panel.disposeHandlers, handler);
      panel.dispose = () => {
        panel.disposed = true;
        [...panel.disposeHandlers].forEach((handler) => handler());
      };
      panels.push(panel);
      return panel;
    },
  },
  languages: {
    createDiagnosticCollection: (name) => {
      const entries = new Map();
      return (collections[name] = {
        name,
        entries,
        clear: () => entries.clear(),
        set: (uri, diagnostics) => entries.set(uri.toString(), diagnostics),
        dispose() {},
      });
    },
  },
  env: {
    clipboard: {
      writeText: async (text) => {
        clipboard.writes++;
        clipboard.text = text;
      },
    },
  },
  commands: {
    registerCommand: (id, handler) => {
      registeredCommands.set(id, handler);
      return { dispose: () => registeredCommands.delete(id) };
    },
    executeCommand: async (id, ...args) => {
      calls.executed.push([id, ...args]);
      return registeredCommands.has(id) ? registeredCommands.get(id)(...args) : undefined;
    },
  },
};

function subscribe(list, listener) {
  list.push(listener);
  return { dispose: () => list.splice(list.indexOf(listener), 1) };
}

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  return request === 'vscode' ? vscodeStub : originalLoad.call(this, request, ...rest);
};

// ---------- fixtures and helpers ----------

function write(root, relativePath, content) {
  const full = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function createFixtures() {
  const a = path.join(tmp, 'alpha');
  write(a, 'docs/guide.md', '# Guide\n[[missing-note]]\n[broken](nope.md)\n');
  write(a, 'docs/one.md', '# One\n[[dup]]\n');
  write(a, 'x/dup.md', '# Dup X\n');
  write(a, 'y/dup.md', '# Dup Y\n');
  write(a, 'bad.md', Buffer.from([0xff, 0xfe, 0xfd]));
  fs.symlinkSync(path.join(a, 'docs/guide.md'), path.join(a, 'link.md'));
  write(path.join(tmp, 'beta'), 'n.md', '# N\n[[zzz]]\n');
  fs.mkdirSync(path.join(tmp, 'empty'));
  return { alpha: path.join(tmp, 'alpha'), beta: path.join(tmp, 'beta'), empty: path.join(tmp, 'empty') };
}

const workspaceFolder = (dir) => ({ uri: Uri.file(dir), name: path.basename(dir), index: 0 });
const keyOf = (dir) => Uri.file(dir).toString();
const setSetting = (dir, key, value) => settingOverrides.set(`${Uri.file(dir).toString()}|contextMap.${key}`, value);
const clearSetting = (dir, key) => settingOverrides.delete(`${Uri.file(dir).toString()}|contextMap.${key}`);
const fireConfiguration = () => listeners.configuration.forEach((l) => l({ affectsConfiguration: () => true }));
const setFolders = (dirs) => {
  vscodeStub.workspace.workspaceFolders = dirs.map(workspaceFolder);
  listeners.folders.forEach((l) => l({}));
};
const fireWatcher = (kind, dir, relativePath) => {
  const uri = Uri.file(path.join(dir, relativePath));
  watchers.filter((w) => !w.disposed).forEach((w) => w.handlers[kind].forEach((h) => h(uri)));
};

async function waitFor(predicate, description, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) {
      return;
    }
    await sleep(15);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

const provider = () => views['contextMap.issues'].options.treeDataProvider;
const children = (element) => provider().getChildren(element);
const labelOf = (element) => provider().getTreeItem(element).label;
const rootLabels = () => children().map(labelOf);
const settled = () => !views['contextMap.issues'].message;

// ---------- tests ----------

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
let dirs;
let extension;
let context;

test('activation scans lazily and builds the rule -> note -> issue tree', async () => {
  vscodeStub.workspace.workspaceFolders = [workspaceFolder(dirs.alpha)];
  assert.strictEqual(calls.readDirectory.length, 0, 'nothing is read before activation');
  extension.activate(context);
  await waitFor(() => settled() && children().length > 0, 'first scan');

  assert.deepStrictEqual(rootLabels(), ['Dead links (2)', 'Ambiguous wikilinks (1)', 'File warnings (1)']);
  const [deadRule] = children();
  const [guideNote] = children(deadRule);
  assert.strictEqual(labelOf(guideNote), 'docs/guide.md');
  const issues = children(guideNote);
  assert.strictEqual(issues.length, 2, 'the symlinked copy is not followed, so no extra issues');
  const item = provider().getTreeItem(issues[0]);
  assert.ok(item.label.includes('missing-note'));
  assert.strictEqual(item.command.command, 'vscode.open');
  assert.strictEqual(item.command.arguments[0].path, path.join(dirs.alpha, 'docs/guide.md'));
  assert.strictEqual(item.command.arguments[1].selection.start.line, 1, 'line 2 is index 1');
  assert.strictEqual(item.description, 'line 2');
});

test('badge shows the issue count and the no-notes context is false', () => {
  assert.deepStrictEqual(views['contextMap.issues'].badge, { value: 4, tooltip: '4 issues' });
  const contexts = calls.executed.filter(([id, key]) => id === 'setContext' && key === 'contextMap.noNotes');
  assert.strictEqual(contexts[contexts.length - 1][2], false);
});

test('diagnostics mirror the enabled rules, one collection named context-map', () => {
  const collection = collections['context-map'];
  assert.ok(collection);
  assert.strictEqual(collection.entries.size, 3);
  const guide = collection.entries.get(Uri.file(path.join(dirs.alpha, 'docs/guide.md')).toString());
  assert.strictEqual(guide.length, 2);
  assert.strictEqual(guide[0].severity, vscodeStub.DiagnosticSeverity.Error);
  assert.strictEqual(guide[0].source, 'context-map');
  assert.strictEqual(guide[0].code, 'deadLink');
  const one = collection.entries.get(Uri.file(path.join(dirs.alpha, 'docs/one.md')).toString());
  assert.strictEqual(one[0].severity, vscodeStub.DiagnosticSeverity.Warning);
});

test('enabling a rule recomputes from the cache (no rescan); folderWithoutIndex is tree-only', async () => {
  const listedBefore = calls.readDirectory.length;
  setSetting(dirs.alpha, 'rules.folderWithoutIndex', true);
  fireConfiguration();
  await waitFor(() => rootLabels().includes('Folders without index note (4)'), 'new rule in the tree');

  assert.strictEqual(calls.readDirectory.length, listedBefore, 'recompute does not touch the file system');
  const folderRule = children().find((e) => labelOf(e).startsWith('Folders without'));
  const leaf = provider().getTreeItem(children(folderRule)[0]);
  assert.strictEqual(leaf.command.command, 'revealInExplorer');
  assert.strictEqual(collections['context-map'].entries.size, 3, 'no folder-level diagnostics');
  assert.strictEqual(views['contextMap.issues'].badge.value, 8);
});

test('changing exclude triggers a full scan', async () => {
  const listedBefore = calls.readDirectory.length;
  setSetting(dirs.alpha, 'rules.folderWithoutIndex', false);
  setSetting(dirs.alpha, 'exclude', ['node_modules', 'x']);
  fireConfiguration();
  await waitFor(() => !rootLabels().some((l) => l.startsWith('Ambiguous')), 'ambiguity gone after exclude');
  assert.ok(calls.readDirectory.length > listedBefore, 'a full scan lists folders again');
  clearSetting(dirs.alpha, 'exclude');
  fireConfiguration();
  await waitFor(() => rootLabels().some((l) => l.startsWith('Ambiguous')), 'ambiguity back');
});

test('commands: refresh rescans, scanFolder with one folder needs no picker', async () => {
  assert.deepStrictEqual([...registeredCommands.keys()].sort(), [
    'contextMap.copyGroup',
    'contextMap.copyIssues',
    'contextMap.copyPath',
    'contextMap.expandAll',
    'contextMap.openGraph',
    'contextMap.openIssuesDocument',
    'contextMap.refresh',
    'contextMap.scanFolder',
  ]);
  let listedBefore = calls.readDirectory.length;
  await vscodeStub.commands.executeCommand('contextMap.refresh');
  await waitFor(() => calls.readDirectory.length > listedBefore && settled(), 'refresh rescan');

  listedBefore = calls.readDirectory.length;
  await vscodeStub.commands.executeCommand('contextMap.scanFolder');
  await waitFor(() => calls.readDirectory.length > listedBefore && settled(), 'scanFolder rescan');
  assert.strictEqual(calls.quickPick, 0);
});

// ---------- expand all, copy, open as document ----------

const treeFiles = (dir) => fs.readdirSync(dir, { recursive: true }).sort();

test('copy issues: one folder, the expected text on the clipboard, nothing written to disk', async () => {
  const filesBefore = treeFiles(tmp);
  calls.info.length = 0;
  await vscodeStub.commands.executeCommand('contextMap.copyIssues');
  const lines = clipboard.text.split('\n');
  assert.strictEqual(lines[0], '# alpha — 5 notes, 4 issues');
  assert.ok(lines.includes('## Dead links (2)'));
  assert.ok(lines.some((line) => line.startsWith('- docs/guide.md:2 — ') && line.includes('missing-note')));
  assert.ok(lines.indexOf('## Dead links (2)') < lines.indexOf('## Ambiguous wikilinks (1)'));
  assert.ok(lines.indexOf('## Ambiguous wikilinks (1)') < lines.indexOf('## File warnings (1)'));
  assert.deepStrictEqual(calls.info, ['Copied 4 issues']);
  assert.deepStrictEqual(treeFiles(tmp), filesBefore, 'the extension wrote no file');
});

test('copy issues: only enabled rules are listed', async () => {
  setSetting(dirs.alpha, 'rules.fileWarning', false);
  fireConfiguration();
  await waitFor(() => settled() && !rootLabels().some((l) => l.startsWith('File warnings')), 'file warnings off');
  await vscodeStub.commands.executeCommand('contextMap.copyIssues');
  assert.ok(!clipboard.text.includes('File warnings'));
  assert.ok(clipboard.text.startsWith('# alpha — 5 notes, 3 issues'));
  clearSetting(dirs.alpha, 'rules.fileWarning');
  fireConfiguration();
  await waitFor(() => settled() && rootLabels().some((l) => l.startsWith('File warnings')), 'file warnings back');
});

test('copy group: one rule of one folder; copy path: the note path', async () => {
  const deadRule = children()[0];
  calls.info.length = 0;
  await vscodeStub.commands.executeCommand('contextMap.copyGroup', deadRule);
  assert.ok(clipboard.text.startsWith('# alpha — 5 notes, 2 issues\n'));
  assert.ok(clipboard.text.includes('## Dead links (2)'));
  assert.ok(!clipboard.text.includes('## Ambiguous'));
  assert.deepStrictEqual(calls.info, ['Copied 2 issues']);

  await vscodeStub.commands.executeCommand('contextMap.copyPath', children(deadRule)[0]);
  assert.strictEqual(clipboard.text, 'docs/guide.md');
});

test('open issues as document: untitled markdown with the same text as the copy', async () => {
  const filesBefore = treeFiles(tmp);
  await vscodeStub.commands.executeCommand('contextMap.copyIssues');
  const copied = clipboard.text;
  const opened = openedDocuments.length;
  await vscodeStub.commands.executeCommand('contextMap.openIssuesDocument');
  assert.strictEqual(openedDocuments.length, opened + 1);
  const document = openedDocuments[openedDocuments.length - 1];
  assert.strictEqual(document.language, 'markdown');
  assert.strictEqual(document.content, copied);
  assert.strictEqual(shownDocuments[shownDocuments.length - 1].document, document);
  assert.deepStrictEqual(treeFiles(tmp), filesBefore, 'the extension wrote no file');
});

test('expand all: reveals every rule group, then every note, parents resolve', async () => {
  const view = views['contextMap.issues'];
  revealed.length = 0;
  await vscodeStub.commands.executeCommand('contextMap.expandAll');
  const kinds = revealed.map((r) => r.element.kind);
  assert.deepStrictEqual(kinds, ['rule', 'rule', 'rule', 'note', 'note', 'note'], 'rules first, then the notes in tree order');
  assert.ok(revealed.every((r) => r.options.expand === true && r.options.select === false && r.options.focus === false));
  const note = revealed[3].element;
  assert.strictEqual(provider().getParent(note).kind, 'rule');
  assert.strictEqual(provider().getParent(provider().getParent(note)), undefined, 'single folder: rules are top level');
  assert.strictEqual(provider().getParent(children(note)[0]), note);
  assert.strictEqual(children()[0], children()[0], 'elements are cached');
  assert.ok(view.options.showCollapseAll);
});

test('expand all: stops at the note cap and says so; a failing reveal stops quietly', async () => {
  const { MAX_EXPANDED_NOTES } = require(path.join(extensionDir, 'lib/limits.js'));
  const folder = { key: 'k', name: 'big', uri: Uri.file(tmp), scanned: true, complete: true, noteCount: 3000, issuesTruncated: false, maxFiles: 10000, rules: {}, issues: [] };
  for (let i = 0; i < 3000; i++) {
    folder.issues.push({ rule: 'deadLink', path: `n/${String(i).padStart(4, '0')}.md`, line: 1, message: 'x', severity: 'error' });
  }
  const { IssuesTree } = require(path.join(extensionDir, 'issues-tree.js'));
  const fakeModel = { onDidChange: () => ({ dispose() {} }), folders: () => [folder], issueCount: () => 3000 };
  const tree = new IssuesTree(fakeModel);
  revealed.length = 0;
  const result = await tree.expandAll(views['contextMap.issues']);
  assert.deepStrictEqual(result, { expandedNotes: MAX_EXPANDED_NOTES, totalNotes: 3000 });
  assert.strictEqual(revealed.length, 1 + MAX_EXPANDED_NOTES);
  assert.strictEqual(revealed[1].element.note.path, 'n/0000.md');

  revealed.length = 0;
  revealFailsAfter = 3;
  const partial = await tree.expandAll(views['contextMap.issues']);
  revealFailsAfter = Infinity;
  assert.strictEqual(partial.expandedNotes, 2);
  tree.dispose();
});

test('expand all: the command reports the cap in an information message', async () => {
  const { MAX_EXPANDED_NOTES } = require(path.join(extensionDir, 'lib/limits.js'));
  const tree = context.subscriptions.find((s) => s.expandAll);
  const original = tree.expandAll;
  tree.expandAll = async () => ({ expandedNotes: MAX_EXPANDED_NOTES, totalNotes: MAX_EXPANDED_NOTES + 1 });
  calls.info.length = 0;
  await vscodeStub.commands.executeCommand('contextMap.expandAll');
  tree.expandAll = original;
  assert.strictEqual(calls.info.length, 1);
  assert.ok(calls.info[0].includes(`expanded ${MAX_EXPANDED_NOTES} of ${MAX_EXPANDED_NOTES + 1}`) && calls.info[0].includes('limit'));
  calls.info.length = 0;
  await vscodeStub.commands.executeCommand('contextMap.expandAll');
  assert.deepStrictEqual(calls.info, [], 'no message when everything was expanded');
});

// ---------- graph panel ----------

const lastPanel = () => panels[panels.length - 1];
const lastGraphMessage = () => [...lastPanel().posted].reverse().find((m) => m.type === 'graph');
const sendFromWebview = (message) => lastPanel().received.forEach((handler) => handler(message));
const openCalls = () => calls.executed.filter(([id]) => id === 'vscode.open');

test('graph: the command opens one hardened webview panel', async () => {
  await vscodeStub.commands.executeCommand('contextMap.openGraph');
  assert.strictEqual(panels.length, 1);
  const panel = lastPanel();
  assert.strictEqual(panel.options.enableScripts, true);
  assert.ok(!panel.options.enableCommandUris, 'command URIs are off');
  assert.ok(!panel.options.retainContextWhenHidden);
  assert.strictEqual(panel.options.localResourceRoots.length, 1);
  assert.strictEqual(panel.options.localResourceRoots[0].path, path.join(extensionDir, 'media'));

  await vscodeStub.commands.executeCommand('contextMap.openGraph');
  assert.strictEqual(panels.length, 1, 'a second call reveals the same panel');
  assert.strictEqual(panel.revealed, 2);
});

test('graph: strict CSP with a nonce, local resources only, no network', () => {
  const html = lastPanel().webview.html;
  const csp = /Content-Security-Policy" content="([^"]*)"/.exec(html)[1];
  const nonce = /script-src 'nonce-([0-9a-f]{32})'/.exec(csp)[1];
  assert.ok(csp.startsWith("default-src 'none'"));
  assert.ok(!/unsafe-inline|unsafe-eval|\*/.test(csp));
  assert.ok(html.includes(`<script nonce="${nonce}" src="vscode-webview-resource:${path.join(extensionDir, 'media/graph.js')}">`));
  assert.ok(html.includes(`<script nonce="${nonce}" src="vscode-webview-resource:${path.join(extensionDir, 'media/recency.js')}">`));
  assert.ok(html.includes(`href="vscode-webview-resource:${path.join(extensionDir, 'media/graph.css')}"`));
  assert.strictEqual((html.match(/<script/g) || []).length, 2, 'only the two files of media/, no inline script');
  assert.ok(!html.includes('id="panel"'), 'no side panel');
  assert.ok(!/https?:\/\//.test(html), 'nothing is loaded from the network');
  assert.ok(!/\sstyle=|\son[a-z]+=/.test(html), 'no inline style or event handler attributes');
  assert.ok(fs.existsSync(path.join(extensionDir, 'media/graph.js')) && fs.existsSync(path.join(extensionDir, 'media/graph.css')) && fs.existsSync(path.join(extensionDir, 'media/recency.js')));

  const { buildHtml } = require(path.join(extensionDir, 'graph-panel.js'));
  const nonces = [1, 2].map(() => /nonce-([0-9a-f]+)/.exec(buildHtml({ nonce: require('crypto').randomBytes(16).toString('hex'), cspSource: 'x:', scriptUri: 's', styleUri: 'c' }))[1]);
  assert.notStrictEqual(nonces[0], nonces[1]);
});

test('graph: nothing is sent before the webview is ready; then a plain JSON graph arrives', async () => {
  assert.deepStrictEqual(lastPanel().posted, []);
  sendFromWebview({ type: 'ready' });
  await waitFor(() => lastGraphMessage(), 'graph message');

  const graph = lastGraphMessage().graph;
  assert.strictEqual(graph.folderKey, keyOf(dirs.alpha));
  assert.strictEqual(graph.folderName, 'alpha');
  assert.strictEqual(graph.folderCount, 1);
  assert.strictEqual(graph.complete, true);
  assert.strictEqual(graph.banner, null);
  assert.deepStrictEqual(graph.edgeTypes, ['wikilink', 'mdlink', 'path']);
  assert.deepStrictEqual(graph.groups.map((g) => g.id), ['', 'docs', 'x', 'y']);
  assert.ok(graph.groups.every((g) => Number.isFinite(g.x) && Number.isFinite(g.y) && g.count > 0 && typeof g.label === 'string'));
  assert.ok(graph.groups.every((g) => g.radius > 0 && g.coreRadius >= 0 && g.coreRadius <= g.radius), 'each group carries its disc and core radius');
  assert.ok(graph.subgroups.length > 0);
  assert.ok(graph.subgroups.every((s) => Number.isInteger(s.group) && s.group < graph.groups.length && typeof s.label === 'string' && [s.x, s.y, s.radius, s.count, s.linked].every(Number.isFinite)));

  assert.deepStrictEqual(graph.notes.map((n) => n.path), ['bad.md', 'docs/guide.md', 'docs/one.md', 'x/dup.md', 'y/dup.md']);
  for (const note of graph.notes) {
    assert.deepStrictEqual(Object.keys(note).sort(), ['deadLinks', 'description', 'group', 'inDegree', 'isIndex', 'issues', 'modified', 'outDegree', 'path', 'subgroup', 'title', 'x', 'y']);
    assert.ok(Number.isInteger(note.subgroup) && graph.subgroups[note.subgroup].group === note.group, 'a note belongs to a sub-folder of its own group');
    assert.ok(Number.isFinite(note.x) && Number.isFinite(note.y));
    assert.ok(Number.isFinite(note.modified) && note.modified > 0, 'real files have a modification time');
    assert.ok(Number.isInteger(note.group) && note.group < graph.groups.length);
  }
  const guide = graph.notes.find((n) => n.path === 'docs/guide.md');
  assert.deepStrictEqual(guide.issues, ['deadLink']);
  assert.strictEqual(guide.deadLinks, 2);
  assert.deepStrictEqual(graph.notes.find((n) => n.path === 'bad.md').issues, ['fileWarning']);
  assert.ok(graph.edges.every(([from, to, type]) => from < graph.notes.length && to < graph.notes.length && type < 3));
  assert.ok(!JSON.stringify({ ...graph, folderKey: '' }).includes(tmp), 'no absolute path except the folder key (the root id echoed back)');
});

// ---------- draw limit: the host always sends every note, the webview draws notes up to the shared limit ----------

function syntheticDrawLimitView(noteCount) {
  const notes = Array.from({ length: noteCount }, (_, index) => ({
    path: `g${index % 2}/n${index}.md`,
    group: `g${index % 2}`,
    title: `Note ${index}`,
    description: '',
    isIndex: false,
  }));
  const groups = ['g0', 'g1'].map((id) => ({ id, label: id, notes: notes.filter((note) => note.group === id) }));
  const degrees = new Map(notes.map((note) => [note.path, 0]));
  const graph = { root: 'synthetic', notes, edges: [], dead: [], ambiguous: [], inDegree: degrees, outDegree: degrees, groups, complete: true };
  const layout = { notes: notes.map((_, index) => ({ x: index % 100, y: Math.floor(index / 100) })), groups: [{ id: 'g0', x: 0, y: 0 }, { id: 'g1', x: 50, y: 50 }] };
  return { view: { name: 'synthetic', graph, issues: [], rules: {}, activity: { durations: [], events: [], seq: 0 } }, layout };
}

// Runs media/graph.js against a minimal fake DOM and returns what the page shows after receiving `graph`.
// The fake canvas context records every fillText call (text, position, alignment) of the frames run by `frame()`.
// options.savedState: what the webview state API returns (for example a saved view).
function runWebview(graph, options = {}) {
  const vm = require('vm');
  const texts = [];
  const contextState = { textAlign: 'start', textBaseline: 'alphabetic' };
  const fakeContext = new Proxy(contextState, {
    get: (target, name) => {
      if (name === 'measureText') {
        return (text) => ({ width: 7 * String(text).length });
      }
      if (name === 'fillText') {
        return (text, x, y) => texts.push({ text: String(text), x, y, align: target.textAlign, baseline: target.textBaseline });
      }
      return name in target ? target[name] : () => fakeContext;
    },
    set: (target, name, value) => {
      target[name] = value;
      return true;
    },
  });
  const frames = [];
  const makeElement = () => {
    const element = {
      attributes: {},
      children: [],
      hidden: false,
      textContent: '',
      style: {},
      classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
      get childElementCount() {
        return element.children.length;
      },
      append(...nodes) {
        element.children.push(...nodes);
      },
      replaceChildren(...nodes) {
        element.children = [...nodes];
      },
      getContext: () => fakeContext,
      getBoundingClientRect: () => ({ width: 800, height: 600, left: 0, top: 0 }),
      querySelector: () => null,
      scrollTo() {},
      scrollIntoView() {},
      setAttribute(name, value) {
        element.attributes[name] = String(value);
      },
      getAttribute: (name) => element.attributes[name],
      removeAttribute(name) {
        delete element.attributes[name];
      },
      listeners: {},
      addEventListener(type, listener) {
        (element.listeners[type] = element.listeners[type] || []).push(listener);
      },
    };
    return element;
  };
  const elements = new Map();
  const listeners = [];
  const intervals = { active: new Map(), started: 0 };
  const sandbox = {
    document: {
      hidden: false,
      addEventListener() {},
      getElementById: (id) => (elements.has(id) ? elements.get(id) : elements.set(id, makeElement()).get(id)),
      createElement: makeElement,
      body: makeElement(),
    },
    acquireVsCodeApi: () => ({ postMessage() {}, getState: () => options.savedState || null, setState() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    addEventListener: (type, listener) => listeners.push(listener),
    requestAnimationFrame: (callback) => frames.push(callback),
    Path2D: class {
      moveTo() {}
      lineTo() {}
      arc() {}
    },
    ResizeObserver: class { observe() {} },
    MutationObserver: class { observe() {} },
    devicePixelRatio: 1,
    performance: { now: () => 0 },
    setTimeout,
    clearTimeout,
    setInterval: (callback, milliseconds) => {
      const id = ++intervals.started;
      intervals.active.set(id, { callback, milliseconds });
      return id;
    },
    clearInterval: (id) => intervals.active.delete(id),
  };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(extensionDir, 'media/recency.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(extensionDir, 'media/graph.js'), 'utf8'), sandbox);
  listeners.forEach((listener) => listener({ data: { type: 'graph', graph } }));
  const byId = (id) => sandbox.document.getElementById(id);
  return {
    banner: byId('banner'),
    list: byId('noteList'),
    announce: byId('announce'),
    select: byId('changedWindow'),
    tiles: byId('tiles'),
    intervals: intervals.active,
    unlinkedButton: byId('unlinkedButton'),
    // Runs the pending animation frames and returns the texts drawn on the canvas in the last one. The fake
    // clock stands still, so a running fade asks for frames forever; a few are enough.
    frame() {
      let last = [];
      for (let run = 0; run < 3 && frames.length > 0; run++) {
        texts.length = 0;
        frames.shift()();
        last = texts.slice();
      }
      return last;
    },
    choose(id) {
      byId('changedWindow').value = id;
      byId('changedWindow').listeners.change.forEach((listener) => listener());
    },
  };
}

// Text of an element and everything below it (the fake DOM keeps children as an array).
function textOf(node) {
  return [node.textContent, ...(node.children || []).map(textOf)].filter(Boolean).join(' ');
}

function findAll(node, predicate) {
  return [...(predicate(node) ? [node] : []), ...(node.children || []).flatMap((child) => findAll(child, predicate))];
}

test('draw limit: the host sends all notes at 9999 and the webview draws them; above 10000 only the groups', () => {
  const { buildGraphPayload } = require(path.join(extensionDir, 'graph-panel.js'));
  const { MAX_DRAWN_NOTES } = require(path.join(extensionDir, 'lib/limits.js'));
  assert.strictEqual(MAX_DRAWN_NOTES, 10000);

  const sent = (noteCount) => {
    const { view, layout } = syntheticDrawLimitView(noteCount);
    return buildGraphPayload({ folderKey: 'k', folderCount: 1, view, layout });
  };
  const below = sent(9999);
  assert.strictEqual(below.notes.length, 9999, 'the host sends every note');
  assert.strictEqual(below.maxDrawnNotes, MAX_DRAWN_NOTES);
  const drawnBelow = runWebview(below);
  assert.strictEqual(drawnBelow.banner.hidden, true, 'no banner at 9999 visible notes');
  assert.strictEqual(drawnBelow.list.children.length, 9999, 'every note is drawn and in the keyboard list');

  const atLimit = runWebview(sent(MAX_DRAWN_NOTES));
  assert.strictEqual(atLimit.list.children.length, MAX_DRAWN_NOTES, 'exactly 10000 notes are still drawn');

  const above = sent(10001);
  assert.strictEqual(above.notes.length, 10001, 'the host still sends every note, so a group filter can bring them back');
  const drawnAbove = runWebview(above);
  assert.strictEqual(drawnAbove.banner.hidden, false, 'banner above 10000 visible notes');
  assert.ok(drawnAbove.banner.children.some((line) => line.textContent.includes('10001 notes') && line.textContent.includes('10000')));
  assert.strictEqual(drawnAbove.list.children.length, 0, 'only the groups are drawn');
});

test('recency payload: modified is the file time in epoch ms, null when the file system gave none', () => {
  const { buildGraphPayload } = require(path.join(extensionDir, 'graph-panel.js'));
  const { view, layout } = syntheticDrawLimitView(4);
  const unknownCases = [undefined, null, Number.NaN];
  const now = Date.now();
  view.modified = new Map([['g0/n0.md', now - 5_000], ['g1/n1.md', null], ['g0/n2.md', Number.NaN]]);
  const payload = buildGraphPayload({ folderKey: 'k', folderCount: 1, view, layout });
  assert.deepStrictEqual(payload.notes.map((n) => n.modified), [now - 5_000, null, null, null]);
  assert.ok(unknownCases.length === 3);
  delete view.modified;
  assert.ok(buildGraphPayload({ folderKey: 'k', folderCount: 1, view, layout }).notes.every((n) => n.modified === null));
});

// A laid-out payload: 4 groups with 5 sub-folders each; in every sub-folder each second note links to the
// sub-folder's first note, the others have no link.
async function laidOutPayload(noteCount) {
  const { computeLayout } = require(path.join(extensionDir, 'lib/layout.js'));
  const { buildGraphPayload } = require(path.join(extensionDir, 'graph-panel.js'));
  const notes = Array.from({ length: noteCount }, (_, index) => ({
    path: `g${index % 4}/s${Math.floor(index / 4) % 5}/n${index}.md`,
    group: `g${index % 4}`,
    title: `Note number ${index}`,
    description: '',
    isIndex: false,
  }));
  const folders = new Map();
  notes.forEach((note) => {
    const folder = note.path.slice(0, note.path.lastIndexOf('/'));
    folders.set(folder, [...(folders.get(folder) || []), note.path]);
  });
  const edges = [...folders.values()].flatMap((members) =>
    members.filter((_, position) => position % 2 === 1).map((from) => ({ from, to: members[0], type: 'wikilink', line: 1 }))
  );
  const inDegree = new Map(notes.map((note) => [note.path, 0]));
  const outDegree = new Map(notes.map((note) => [note.path, 0]));
  edges.forEach((edge) => {
    outDegree.set(edge.from, 1);
    inDegree.set(edge.to, inDegree.get(edge.to) + 1);
  });
  const groups = ['g0', 'g1', 'g2', 'g3'].map((id) => ({ id, label: id, notes: notes.filter((note) => note.group === id) }));
  const graph = { root: 'synthetic', notes, edges, dead: [], ambiguous: [], inDegree, outDegree, groups, complete: true };
  const layout = await computeLayout(graph);
  const view = { name: 'synthetic', graph, issues: [], rules: {}, activity: { durations: [], events: [], seq: 0 } };
  return buildGraphPayload({ folderKey: 'k', folderCount: 1, view, layout });
}

// Screen box of a recorded fillText call (the fake font is 13 px high, 7 px per character).
function textBox(entry) {
  const width = 7 * entry.text.length;
  const left = entry.align === 'center' ? entry.x - width / 2 : entry.x;
  const top = entry.baseline === 'middle' ? entry.y - 6.5 : entry.baseline === 'top' ? entry.y : entry.y - 13;
  return { left, top, right: left + width, bottom: top + 13 };
}

test('labels: at most 25 per frame at every zoom, never overlapping; zoomed out only group labels', async () => {
  const payload = await laidOutPayload(2000);
  const group = payload.groups[0];
  const groupTexts = new Set(payload.groups.map((g) => g.label));
  for (const scale of [0.15, 0.5, 0.9, 1.4, 3]) {
    const view = { scale, x: 400 - group.x * scale, y: 300 - group.y * scale };
    const page = runWebview(payload, { savedState: { folderKey: 'k', view } });
    const drawn = page.frame();
    const labels = drawn.filter((entry) => !entry.text.startsWith(' ')); // a pill's detail continues its label
    assert.ok(labels.length > 0, `labels at zoom ${scale}`);
    assert.ok(labels.length <= 25, `${labels.length} labels at zoom ${scale}`);
    const boxes = drawn.map(textBox);
    boxes.forEach((box, i) => boxes.slice(i + 1).forEach((other, k) => {
      const overlap = box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top;
      assert.ok(!overlap, `"${drawn[i].text}" covers "${drawn[i + 1 + k].text}" at zoom ${scale}`);
    }));
    if (scale === 0.15) {
      assert.ok(labels.every((entry) => groupTexts.has(entry.text)), 'zoomed out, only groups are labelled');
    }
    if (scale === 3) {
      assert.ok(labels.some((entry) => entry.text.startsWith('Note number')), 'zoomed in, note titles appear');
    }
  }
});

test('webview: the unlinked toggle hides and shows the notes without links; group labels count the linked notes', async () => {
  const payload = await laidOutPayload(400);
  const linked = payload.notes.filter((note) => note.inDegree + note.outDegree > 0).length;
  const page = runWebview(payload);
  assert.strictEqual(page.list.children.length, 400);
  assert.strictEqual(page.unlinkedButton.attributes['aria-pressed'], 'true');
  assert.strictEqual(page.unlinkedButton.textContent, `Unlinked notes (${400 - linked})`);
  page.unlinkedButton.listeners.click.forEach((listener) => listener());
  assert.strictEqual(page.list.children.length, linked, 'only linked notes stay in the keyboard list');
  assert.strictEqual(page.unlinkedButton.attributes['aria-pressed'], 'false');
  page.unlinkedButton.listeners.click.forEach((listener) => listener());
  assert.strictEqual(page.list.children.length, 400);

  const group = payload.groups[0];
  const view = { scale: 1, x: 400 - group.x, y: 300 - group.y };
  const drawn = runWebview(payload, { savedState: { folderKey: 'k', view } }).frame();
  const groupLinked = payload.notes.filter((note) => note.group === 0 && note.inDegree + note.outDegree > 0).length;
  assert.ok(drawn.some((entry) => entry.text === ` ${group.count} · ${groupLinked} linked`), 'the group label carries the number of notes and of linked notes');
});

test('webview: no side panel; a selected note is announced; double-click and Enter paths stay; recent-changes tile and window select', () => {
  const { buildGraphPayload } = require(path.join(extensionDir, 'graph-panel.js'));
  const { view, layout } = syntheticDrawLimitView(5);
  const now = Date.now();
  view.modified = new Map([['g0/n0.md', now - 10_000], ['g1/n1.md', now - 90_000], ['g0/n2.md', now - 3_600_000], ['g1/n3.md', now - 40 * 86_400_000]]);
  const page = runWebview(buildGraphPayload({ folderKey: 'k', folderCount: 1, view, layout }));

  const tiles = findAll(page.tiles, (node) => node.className === 'tile');
  const titles = tiles.map((tile) => textOf(findAll(tile, (node) => node.className === 'tile-title')[0]));
  assert.ok(titles.includes('Recent changes') && !titles.includes('Folder health'), titles.join(', '));
  const recentTile = tiles[titles.indexOf('Recent changes')];
  const rows = findAll(recentTile, (node) => node.className === 'bar');
  assert.deepStrictEqual(rows.map((row) => textOf(row)), ['30 seconds 1', '2 minutes 2', '10 minutes 2', '1 day 3', '1 week 3']);
  assert.ok(rows.every((row) => row.type === 'button'), 'each row is a button');
  assert.ok(textOf(recentTile).includes('1 note without a modification time'), 'unknown age is stated');

  assert.deepStrictEqual(page.select.children.map((option) => [option.value, option.textContent]), [['', 'Any'], ['30s', '30 seconds'], ['2m', '2 minutes'], ['10m', '10 minutes'], ['1d', '1 day'], ['1w', '1 week']]);
  assert.strictEqual(page.intervals.size, 0, 'no timer while Any is chosen');
  page.choose('30s');
  assert.deepStrictEqual([...page.intervals.values()].map((entry) => entry.milliseconds), [1000]);
  page.choose('1d');
  assert.deepStrictEqual([...page.intervals.values()].map((entry) => entry.milliseconds), [30000], 'one timer at a time, slower for long windows');
  rows[1].listeners.click.forEach((listener) => listener());
  assert.strictEqual(page.select.value, '2m', 'a tile row chooses its window');
  const rowAgain = findAll(recentTile, (node) => node.className === 'bar')[1]; // the tile is drawn again after a click
  rowAgain.listeners.click.forEach((listener) => listener());
  assert.strictEqual(page.select.value, '', 'the same row again clears it');
  assert.strictEqual(page.intervals.size, 0, 'the timer stops with Any');

  page.list.listeners.keydown.forEach((listener) => listener({ key: 'Tab', preventDefault() {} }));
  assert.ok(page.announce.textContent.startsWith('Note 0, g0/n0.md'), page.announce.textContent);
  assert.ok(page.announce.textContent.includes('in 0, out 0'));
  page.list.listeners.keydown.forEach((listener) => listener({ key: 'Escape', preventDefault() {} }));
  assert.strictEqual(page.announce.textContent, 'Selection cleared');
});

test('graph: messages with a wrong shape are dropped, nothing is opened', () => {
  const { validateMessage } = require(path.join(extensionDir, 'graph-panel.js'));
  const root = keyOf(dirs.alpha);
  const bad = [
    undefined, null, 'openFile', 42, [], [{ type: 'openFile' }], {}, { type: 1 }, { type: 'unknown' }, { type: 'executeCommand', command: 'x' },
    { type: 'openFile' }, { type: 'openFile', root }, { type: 'openFile', path: 'docs/guide.md' },
    { type: 'openFile', root: 5, path: 'docs/guide.md' }, { type: 'openFile', root, path: ['docs/guide.md'] },
    { type: 'openFile', root, path: { toString: () => 'docs/guide.md' } }, { type: 'openFile', root: '', path: '' },
    { type: 'openFile', root, path: 'a'.repeat(5000) },
  ];
  for (const message of bad) {
    assert.strictEqual(validateMessage(message), null, JSON.stringify(message));
    sendFromWebview(message);
  }
  assert.deepStrictEqual(validateMessage({ type: 'openFile', root, path: 'docs/guide.md', extra: 'x' }), { type: 'openFile', root, path: 'docs/guide.md' });
  assert.deepStrictEqual(validateMessage({ type: 'ready', junk: 1 }), { type: 'ready' });
  assert.strictEqual(openCalls().length, 0);
});

test('graph: openFile opens only a note of the current graph (unknown path, traversal, other root, symlink)', () => {
  const root = keyOf(dirs.alpha);
  const rejected = [
    '../beta/n.md', '../../etc/passwd', 'docs/../../beta/n.md', '/etc/passwd', path.join(dirs.alpha, 'docs/guide.md'),
    'docs\\guide.md', 'DOCS/guide.md', 'docs/guide.md ', 'docs//guide.md', 'docs/./guide.md', 'link.md', 'docs/missing.md', '__proto__', 'constructor', 'docs',
  ];
  for (const candidate of rejected) {
    sendFromWebview({ type: 'openFile', root, path: candidate });
  }
  sendFromWebview({ type: 'openFile', root: keyOf(dirs.beta), path: 'n.md' });
  sendFromWebview({ type: 'openFile', root: 'file:///etc', path: 'docs/guide.md' });
  assert.strictEqual(openCalls().length, 0, JSON.stringify(openCalls()));

  sendFromWebview({ type: 'openFile', root, path: 'docs/guide.md' });
  assert.strictEqual(openCalls().length, 1);
  assert.strictEqual(openCalls()[0][1].path, path.join(dirs.alpha, 'docs/guide.md'));
});

test('graph: a changed note is sent again after the model changes', async () => {
  const before = lastPanel().posted.filter((m) => m.type === 'graph').length;
  write(dirs.alpha, 'docs/graph-new.md', '# Graph new\n[[guide]]\n');
  fireWatcher('create', dirs.alpha, 'docs/graph-new.md');
  await waitFor(() => lastPanel().posted.filter((m) => m.type === 'graph').length > before, 'updated graph');

  const graph = lastGraphMessage().graph;
  const added = graph.notes.findIndex((n) => n.path === 'docs/graph-new.md');
  assert.ok(added >= 0);
  const guide = graph.notes.findIndex((n) => n.path === 'docs/guide.md');
  assert.ok(graph.edges.some(([from, to, type]) => from === added && to === guide && type === 0));

  fs.unlinkSync(path.join(dirs.alpha, 'docs/graph-new.md'));
  fireWatcher('delete', dirs.alpha, 'docs/graph-new.md');
  await waitFor(() => !lastGraphMessage().graph.notes.some((n) => n.path === 'docs/graph-new.md'), 'note removed from the graph');
});

test('graph: a watcher update changes the note\'s modified time in the payload', async () => {
  const modifiedOf = () => lastGraphMessage().graph.notes.find((n) => n.path === 'docs/one.md').modified;
  const before = modifiedOf();
  const file = path.join(dirs.alpha, 'docs/one.md');
  const later = new Date(Math.max(Date.now(), before) + 60_000);
  fs.appendFileSync(file, '\n');
  fs.utimesSync(file, later, later);
  fireWatcher('change', dirs.alpha, 'docs/one.md');
  await waitFor(() => modifiedOf() !== before, 'new modified time');
  assert.strictEqual(modifiedOf(), later.getTime());
});

test('graph: an unchanged model does not resend the graph', async () => {
  const before = lastPanel().posted.filter((m) => m.type === 'graph').length;
  fireWatcher('change', dirs.alpha, 'docs/guide.md');
  await sleep(800);
  assert.strictEqual(lastPanel().posted.filter((m) => m.type === 'graph').length, before);
});

test('graph: a partial scan carries the limit banner', async () => {
  setSetting(dirs.alpha, 'maxFiles', 2);
  fireConfiguration();
  await waitFor(() => lastGraphMessage().graph.complete === false, 'incomplete graph');
  assert.ok(lastGraphMessage().graph.banner.startsWith('Limit of 2 notes reached'));
  assert.ok(lastGraphMessage().graph.notes.every((n) => !n.issues.includes('deadLink')), 'no dead links from an incomplete scan');
  clearSetting(dirs.alpha, 'maxFiles');
  fireConfiguration();
  await waitFor(() => lastGraphMessage().graph.complete === true, 'complete again');
});

test('graph: closing the panel and reopening it works; a recreated webview gets the state on ready', async () => {
  lastPanel().dispose();
  assert.ok(lastPanel().disposed);
  await vscodeStub.commands.executeCommand('contextMap.openGraph');
  assert.strictEqual(panels.length, 2);
  assert.deepStrictEqual(lastPanel().posted, [], 'nothing before ready');
  sendFromWebview({ type: 'ready' });
  await waitFor(() => lastGraphMessage(), 'graph after ready');
});

// ---------- opening the graph from the activity bar view ----------

const issuesView = () => views['contextMap.issues'];
const fireViewVisibility = (visible) => {
  issuesView().visible = visible;
  issuesView().visibilityHandlers.forEach((handler) => handler({ visible }));
};
const OPEN_ON_SHOW_SETTING = 'window|contextMap.openGraphOnShow';

test('view visibility: showing the view opens the graph once, without taking focus', async () => {
  lastPanel().dispose();
  const panelsBefore = panels.length;
  fireViewVisibility(true);
  await waitFor(() => panels.length === panelsBefore + 1, 'panel opened by the view');
  assert.strictEqual(lastPanel().column.preserveFocus, true);
  assert.strictEqual(lastPanel().lastRevealPreservedFocus, true);
});

test('view visibility: showing the view again does not open a second panel while the panel is visible', async () => {
  const panelsBefore = panels.length;
  const revealedBefore = lastPanel().revealed;
  fireViewVisibility(false);
  fireViewVisibility(true);
  await sleep(100);
  assert.strictEqual(panels.length, panelsBefore);
  assert.strictEqual(lastPanel().revealed, revealedBefore, 'a visible panel is left alone');
});

test('view visibility: a hidden panel is revealed, not created again', async () => {
  const panelsBefore = panels.length;
  const revealedBefore = lastPanel().revealed;
  lastPanel().visible = false;
  fireViewVisibility(false);
  fireViewVisibility(true);
  await waitFor(() => lastPanel().revealed === revealedBefore + 1, 'reveal of the existing panel');
  assert.strictEqual(panels.length, panelsBefore);
  assert.strictEqual(lastPanel().lastRevealPreservedFocus, true);
});

test('view visibility: hiding the view opens nothing, and contextMap.openGraphOnShow=false switches the opening off', async () => {
  lastPanel().dispose();
  const panelsBefore = panels.length;
  fireViewVisibility(false);
  await sleep(100);
  assert.strictEqual(panels.length, panelsBefore, 'hiding opens nothing');

  settingOverrides.set(OPEN_ON_SHOW_SETTING, false);
  fireViewVisibility(true);
  await sleep(150);
  settingOverrides.delete(OPEN_ON_SHOW_SETTING);
  assert.strictEqual(panels.length, panelsBefore, 'setting off: no panel');

  await vscodeStub.commands.executeCommand('contextMap.openGraph');
  assert.strictEqual(panels.length, panelsBefore + 1, 'the command still works with the setting off');
  sendFromWebview({ type: 'ready' });
  await waitFor(() => lastGraphMessage(), 'graph after ready');
});

test('watcher: debounced incremental update re-reads only the changed note', async () => {
  const listedBefore = calls.readDirectory.length;
  calls.readFile.length = 0;
  write(dirs.alpha, 'docs/new.md', '# New\n[[ghost]]\n');
  fireWatcher('create', dirs.alpha, 'docs/new.md');
  await sleep(150);
  assert.strictEqual(rootLabels()[0], 'Dead links (2)', 'debounce: nothing applied yet');
  await waitFor(() => rootLabels()[0] === 'Dead links (3)', 'new dead link after debounce');

  assert.strictEqual(calls.readDirectory.length, listedBefore, 'no folder listing for an incremental update');
  assert.deepStrictEqual(calls.readFile, [path.join(dirs.alpha, 'docs/new.md')]);
});

test('watcher: an event for an unchanged file does not notify the views', async () => {
  let notifications = 0;
  const subscription = provider().onDidChangeTreeData(() => notifications++);
  calls.readFile.length = 0;
  fireWatcher('change', dirs.alpha, 'docs/guide.md');
  await sleep(800);
  subscription.dispose();
  assert.strictEqual(notifications, 0);
  assert.deepStrictEqual(calls.readFile, [], 'fingerprint matched, file not read again');
});

test('watcher: a deleted note disappears', async () => {
  fs.unlinkSync(path.join(dirs.alpha, 'docs/new.md'));
  fireWatcher('delete', dirs.alpha, 'docs/new.md');
  await waitFor(() => rootLabels()[0] === 'Dead links (2)', 'dead link removed with its note');
});

test('watcher: a note below a symlinked folder is not read, as in the full scan', async () => {
  write(path.join(tmp, 'outside'), 'secret.md', '# Outside\n[[ghost-outside]]\n');
  fs.symlinkSync(path.join(tmp, 'outside'), path.join(dirs.alpha, 'linked-dir'));
  calls.readFile.length = 0;
  fireWatcher('create', dirs.alpha, 'linked-dir/secret.md');
  await sleep(800);
  assert.deepStrictEqual(calls.readFile, [], 'nothing read through the symlink');
  assert.strictEqual(rootLabels()[0], 'Dead links (2)');
});

// ---------- tiles data, folder events, debounce ----------

test('graph: payload carries tile stats and recorded activity as plain JSON', () => {
  const { stats, activity } = lastGraphMessage().graph;
  assert.deepStrictEqual(stats.issuesByRule.map((row) => row.rule), ['deadLink', 'ambiguousWikilink', 'fileWarning', 'requiredFields']);
  assert.deepStrictEqual(Object.keys(stats.linksByType).sort(), ['ambiguous', 'dead', 'mdlink', 'outside', 'path', 'wikilink']);
  assert.ok(!('folderHealth' in stats), 'no folder health in the payload');
  assert.ok(activity.durations.some((row) => row.kind === 'full' && row.ms >= 0), 'the first scan duration is recorded');
  assert.ok(activity.events.length <= 20);
  assert.ok(activity.events.every((e) => ['created', 'changed', 'deleted'].includes(e.kind) && !path.isAbsolute(e.path)));
});

test('graph: tile data is sent in one message together with the graph change that caused it', async () => {
  const before = lastGraphMessage().graph.activity.events.length;
  write(dirs.alpha, 'docs/tile-note.md', '# Tile\n[[ghost-tile]] [[guide]]\n');
  fireWatcher('create', dirs.alpha, 'docs/tile-note.md');
  await waitFor(() => lastGraphMessage().graph.notes.some((n) => n.path === 'docs/tile-note.md'), 'graph with the new note');
  const { activity } = lastGraphMessage().graph;
  const event = activity.events[activity.events.length - 1];
  assert.deepStrictEqual([event.kind, event.path, event.linkDelta, event.notes], ['created', 'docs/tile-note.md', 2, 1]);
  assert.ok(activity.events.length > before || activity.events.length === 20);
  assert.strictEqual(activity.durations[activity.durations.length - 1].kind, 'change');
  fs.unlinkSync(path.join(dirs.alpha, 'docs/tile-note.md'));
  fireWatcher('delete', dirs.alpha, 'docs/tile-note.md');
  await waitFor(() => !lastGraphMessage().graph.notes.some((n) => n.path === 'docs/tile-note.md'), 'note gone again');
  const last = lastGraphMessage().graph.activity.events.slice(-1)[0];
  assert.deepStrictEqual([last.kind, last.linkDelta], ['deleted', -2]);
});

// A model of its own on a folder of its own; the stub delivers every event to every watcher and
// each model ignores the paths outside its folder.
async function withModel(files, options, body) {
  const { ContextModel } = require(path.join(extensionDir, 'context-model.js'));
  const dir = fs.mkdtempSync(path.join(tmp, 'model-'));
  Object.entries(files).forEach(([relative, content]) => write(dir, relative, content));
  const previousFolders = vscodeStub.workspace.workspaceFolders;
  vscodeStub.workspace.workspaceFolders = [workspaceFolder(dir)];
  const model = new ContextModel(options);
  try {
    model.start();
    vscodeStub.workspace.workspaceFolders = previousFolders;
    await waitFor(() => model.graphOf(keyOf(dir)) !== null && !model.isScanning, 'first scan of the private model');
    await body({ model, dir, notes: () => model.graphOf(keyOf(dir)).graph.notes.map((n) => n.path) });
  } finally {
    vscodeStub.workspace.workspaceFolders = previousFolders;
    model.dispose();
  }
}

const FOLDER_FILES = { 'keep.md': '# Keep\n', 'gone/a.md': '# A\n[[x]]\n', 'gone/deep/b.md': '# B\n[[y]] [[z]]\n', 'gone-not.md': '# Not\n' };

test('watcher: deleting a whole folder removes its notes without a refresh', async () => {
  await withModel(FOLDER_FILES, { debounceMs: 60 }, async ({ model, dir, notes }) => {
    assert.deepStrictEqual(notes(), ['gone-not.md', 'gone/a.md', 'gone/deep/b.md', 'keep.md']);
    fs.rmSync(path.join(dir, 'gone'), { recursive: true });
    fireWatcher('delete', dir, 'gone'); // only the folder is reported, no event per note
    await waitFor(() => notes().length === 2, 'notes of the folder removed');
    assert.deepStrictEqual(notes(), ['gone-not.md', 'keep.md'], 'a sibling that only shares the prefix stays');
    const event = model.graphOf(keyOf(dir)).activity.events.slice(-1)[0];
    assert.deepStrictEqual([event.kind, event.path, event.notes, event.linkDelta], ['deleted', 'gone/', 2, -3]);
  });
});

test('watcher: a stale delete event for a folder that still exists removes nothing', async () => {
  await withModel(FOLDER_FILES, { debounceMs: 60 }, async ({ dir, notes }) => {
    fireWatcher('delete', dir, 'gone');
    await sleep(400);
    assert.strictEqual(notes().length, 4);
  });
});

test('watcher: renaming a folder moves its notes without a refresh', async () => {
  await withModel(FOLDER_FILES, { debounceMs: 60 }, async ({ dir, notes }) => {
    fs.renameSync(path.join(dir, 'gone'), path.join(dir, 'moved'));
    fireWatcher('delete', dir, 'gone');
    fireWatcher('create', dir, 'moved');
    await waitFor(() => notes().includes('moved/a.md'), 'notes found under the new name');
    assert.deepStrictEqual(notes(), ['gone-not.md', 'keep.md', 'moved/a.md', 'moved/deep/b.md']);
  });
});

test('watcher: a created folder is walked, but excluded and symlinked folders are not', async () => {
  await withModel({ 'keep.md': '# Keep\n' }, { debounceMs: 60 }, async ({ dir, notes }) => {
    write(dir, 'fresh/n.md', '# N\n');
    write(dir, 'node_modules/pkg/readme.md', '# Pkg\n');
    write(path.join(tmp, 'elsewhere'), 'o.md', '# O\n');
    fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(dir, 'linked'));
    ['fresh', 'node_modules', 'linked'].forEach((name) => fireWatcher('create', dir, name));
    await waitFor(() => notes().includes('fresh/n.md'), 'note in the created folder');
    await sleep(300);
    assert.deepStrictEqual(notes(), ['fresh/n.md', 'keep.md']);
  });
});

test('watcher: a changed non-Markdown file is ignored and starts no update', async () => {
  await withModel(FOLDER_FILES, { debounceMs: 40 }, async ({ model, dir }) => {
    const revision = model.graphOf(keyOf(dir)).revision;
    fireWatcher('change', dir, 'image.png');
    await sleep(250);
    assert.strictEqual(model.graphOf(keyOf(dir)).revision, revision);
  });
});

test('debounce: the delay never lets the oldest queued change wait longer than the maximum', () => {
  const { debounceDelay } = require(path.join(extensionDir, 'context-model.js'));
  const base = { debounceMs: 500, maxWaitMs: 3000, firstQueuedAt: 1000 };
  assert.strictEqual(debounceDelay({ ...base, now: 1000 }), 500);
  assert.strictEqual(debounceDelay({ ...base, now: 3700 }), 300);
  assert.strictEqual(debounceDelay({ ...base, now: 4000 }), 0);
  assert.strictEqual(debounceDelay({ ...base, now: 9000 }), 0);
});

test('debounce: continuous events cannot starve the update (maximum wait)', async () => {
  await withModel({ 'keep.md': '# Keep\n' }, { debounceMs: 1500, maxWaitMs: 600 }, async ({ dir, notes }) => {
    write(dir, 'fresh.md', '# Fresh\n');
    fireWatcher('create', dir, 'fresh.md');
    let storm = true;
    (async () => {
      while (storm) {
        fireWatcher('change', dir, 'keep.md'); // restarts the plain debounce every 100 ms
        await sleep(100);
      }
    })();
    try {
      await waitFor(() => notes().includes('fresh.md'), 'update applied while events keep coming', 10000);
    } finally {
      storm = false;
    }
  });
});

test('debounce: without a maximum the same storm would starve (the test above is meaningful)', async () => {
  await withModel({ 'keep.md': '# Keep\n' }, { debounceMs: 1500, maxWaitMs: 1e9 }, async ({ dir, notes }) => {
    write(dir, 'fresh.md', '# Fresh\n');
    fireWatcher('create', dir, 'fresh.md');
    const until = Date.now() + 1000;
    while (Date.now() < until) {
      fireWatcher('change', dir, 'keep.md');
      await sleep(100);
    }
    assert.ok(!notes().includes('fresh.md'));
  });
});

test('partial scan: banner item, suspended rules, settings link', async () => {
  setSetting(dirs.alpha, 'maxFiles', 2);
  fireConfiguration();
  await waitFor(() => settled() && labelOf(children()[0]).startsWith('Limit of 2 notes reached'), 'banner');

  const labels = rootLabels();
  assert.ok(labels[0].includes('contextMap.maxFiles') && labels[0].includes('contextMap.include/exclude'));
  assert.ok(!labels.some((l) => l.startsWith('Dead links') || l.startsWith('Ambiguous')), 'rules suspended');
  const banner = provider().getTreeItem(children()[0]);
  assert.deepStrictEqual(banner.command.arguments, ['contextMap.maxFiles']);

  clearSetting(dirs.alpha, 'maxFiles');
  fireConfiguration();
  await waitFor(() => settled() && rootLabels()[0] === 'Dead links (2)', 'banner gone after raising the limit');
});

test('partial scan: adding and deleting a note keeps the graph equal to a fresh scan', async () => {
  const { ContextModel } = require(path.join(extensionDir, 'context-model.js'));
  const model = context.subscriptions.find((subscription) => subscription instanceof ContextModel);
  const notePaths = () => model.graphOf(keyOf(dirs.alpha)).graph.notes.map((note) => note.path);
  setSetting(dirs.alpha, 'maxFiles', 2);
  fireConfiguration();
  await waitFor(() => settled() && model.folders()[0].complete === false, 'partial scan');
  assert.deepStrictEqual(notePaths(), ['bad.md', 'docs/guide.md']);

  write(dirs.alpha, 'aaa.md', '# First in path order\n');
  fireWatcher('create', dirs.alpha, 'aaa.md');
  await waitFor(() => settled() && notePaths().includes('aaa.md'), 'new note inside the cut');
  assert.deepStrictEqual(notePaths(), ['aaa.md', 'bad.md']);

  fs.unlinkSync(path.join(dirs.alpha, 'aaa.md'));
  fireWatcher('delete', dirs.alpha, 'aaa.md');
  await waitFor(() => settled() && !notePaths().includes('aaa.md'), 'note deleted');
  assert.deepStrictEqual(notePaths(), ['bad.md', 'docs/guide.md'], 'the next note in path order fills the cut');

  clearSetting(dirs.alpha, 'maxFiles');
  fireConfiguration();
  await waitFor(() => settled() && model.folders()[0].complete === true, 'complete again');
});

test('multi-root: folder -> rule -> note -> issue; scanFolder asks which folder', async () => {
  setFolders([dirs.alpha, dirs.beta]);
  await waitFor(() => settled() && children().length === 2 && children().every((f) => children(f).length > 0), 'both folders');

  assert.deepStrictEqual(rootLabels(), ['alpha', 'beta']);
  const betaFolder = children()[1];
  assert.strictEqual(provider().getTreeItem(betaFolder).contextValue, 'contextMapFolder');
  assert.deepStrictEqual(children(betaFolder).map(labelOf), ['Dead links (1)']);

  calls.readDirectory.length = 0;
  quickPickAnswer = { label: 'beta', key: keyOf(dirs.beta) };
  await vscodeStub.commands.executeCommand('contextMap.scanFolder');
  await waitFor(() => calls.readDirectory.length > 0 && settled(), 'beta rescan');
  assert.strictEqual(calls.quickPick, 1);
  assert.ok(calls.readDirectory.every((p) => p.startsWith(dirs.beta)), 'only the picked folder was listed');
});

test('multi-root: copy all folders with one heading each; a folder row copies only that folder', async () => {
  await vscodeStub.commands.executeCommand('contextMap.copyIssues');
  const headings = clipboard.text.split('\n').filter((line) => line.startsWith('# '));
  assert.deepStrictEqual(headings, ['# alpha — 5 notes, 4 issues', '# beta — 1 note, 1 issue']);
  assert.ok(clipboard.text.includes('\n\n# beta'), 'folders are separated by a blank line');

  const betaFolder = children()[1];
  await vscodeStub.commands.executeCommand('contextMap.copyIssues', betaFolder);
  assert.ok(!clipboard.text.includes('# alpha'));
  await vscodeStub.commands.executeCommand('contextMap.copyGroup', children(betaFolder)[0]);
  assert.strictEqual(clipboard.text.split('\n')[0], '# beta — 1 note, 1 issue');

  revealed.length = 0;
  await vscodeStub.commands.executeCommand('contextMap.expandAll');
  const rule = revealed.find((r) => r.element.kind === 'rule').element;
  assert.strictEqual(provider().getParent(rule).kind, 'folder');
  assert.strictEqual(provider().getParent(provider().getParent(rule)), undefined);
});

test('multi-root: a folder nested in another is left out of the outer scan', async () => {
  setFolders([dirs.alpha, path.join(dirs.alpha, 'docs')]);
  await waitFor(() => settled() && labelOf(children(children()[1])[0]) === 'Dead links (3)', 'nested folder scanned on its own');

  assert.deepStrictEqual(children(children()[0]).map(labelOf), ['File warnings (1)']);
});

test('a folder without notes switches on the no-notes welcome state', async () => {
  setFolders([dirs.empty]);
  await waitFor(() => {
    const contexts = calls.executed.filter(([id, key]) => id === 'setContext' && key === 'contextMap.noNotes');
    return settled() && contexts[contexts.length - 1][2] === true;
  }, 'noNotes context');
  assert.deepStrictEqual(children(), []);
});

test('issues tree: grouping 100000 issues of one note stays fast', () => {
  const { groupByRule } = require(path.join(extensionDir, 'issues-tree.js'));
  const count = 100000;
  const issues = Array.from({ length: count }, (_, index) => ({ rule: 'deadLink', path: 'big.md', line: count - index }));
  const started = Date.now();
  const [group] = groupByRule(issues);
  const elapsed = Date.now() - started;
  assert.strictEqual(group.count, count);
  assert.strictEqual(group.notes[0].issues[0].line, 1, 'issues of a note are ordered by line');
  assert.ok(elapsed < 3000, `grouping took ${elapsed} ms`);
});

test('source files contain no invisible or bidirectional control characters', () => {
  const listed = (folder, extensions) =>
    fs.readdirSync(path.join(extensionDir, folder)).filter((name) => extensions.includes(path.extname(name))).map((name) => path.join(folder, name));
  const files = [...listed('.', ['.js', '.json']), ...listed('lib', ['.js']), ...listed('media', ['.js', '.css', '.svg']), ...listed('tests', ['.js', '.sh'])];
  assert.ok(files.includes(path.join('media', 'graph.js')));
  for (const file of files) {
    const text = fs.readFileSync(path.join(extensionDir, file), 'utf8');
    assert.ok(!/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(text), file);
  }
});

test('manifest: commands, views, settings and activation are consistent with the code', () => {
  const contributes = manifest.contributes;
  const commandIds = contributes.commands.map((c) => c.command);
  assert.deepStrictEqual([...commandIds].sort(), [...registeredCommands.keys()].sort());
  const containerId = contributes.viewsContainers.activitybar[0].id;
  assert.ok(contributes.views[containerId].some((v) => v.id === 'contextMap.issues'));
  assert.ok(fs.existsSync(path.join(extensionDir, contributes.viewsContainers.activitybar[0].icon)));

  const { SETTING_KEYS } = require(path.join(extensionDir, 'context-model.js'));
  const { RULE_NAMES } = require(path.join(extensionDir, 'lib/settings.js'));
  const declared = Object.keys(contributes.configuration.properties).sort();
  const used = [...SETTING_KEYS.map((k) => `contextMap.${k}`), ...RULE_NAMES.map((r) => `contextMap.rules.${r}`)].sort();
  assert.deepStrictEqual(declared, [...used, 'contextMap.openGraphOnShow'].sort());
  assert.ok(Object.values(contributes.configuration.properties).every((p) => p.description));
  const windowSettings = Object.entries(contributes.configuration.properties).filter(([, p]) => p.scope === 'window');
  assert.deepStrictEqual(windowSettings.map(([name]) => name), ['contextMap.openGraphOnShow']);
  assert.strictEqual(contributes.configuration.properties['contextMap.openGraphOnShow'].default, true);
  assert.ok(Object.entries(contributes.configuration.properties).every(([name, p]) => name === 'contextMap.openGraphOnShow' || p.scope === 'resource'));

  const restricted = manifest.capabilities.untrustedWorkspaces;
  assert.strictEqual(restricted.supported, 'limited');
  assert.deepStrictEqual(restricted.restrictedConfigurations, ['contextMap.maxFiles', 'contextMap.maxFileSizeKb']);
  assert.strictEqual(manifest.capabilities.virtualWorkspaces, true);
  assert.deepStrictEqual(manifest.activationEvents, [
    'onView:contextMap.issues',
    'onCommand:contextMap.refresh',
    'onCommand:contextMap.scanFolder',
    'onCommand:contextMap.openGraph',
    'onCommand:contextMap.expandAll',
    'onCommand:contextMap.copyIssues',
    'onCommand:contextMap.openIssuesDocument',
  ]);
  assert.ok(!manifest.dependencies && !manifest.devDependencies);

  const menuCommands = Object.values(contributes.menus).flat().map((m) => m.command);
  assert.ok(menuCommands.every((id) => commandIds.includes(id)));
  // commands that need a tree row as argument never show in the palette; the others do
  const hiddenInPalette = contributes.menus.commandPalette.filter((m) => m.when === 'false').map((m) => m.command).sort();
  assert.deepStrictEqual(hiddenInPalette, ['contextMap.copyGroup', 'contextMap.copyPath']);
  const titleCommands = contributes.menus['view/title'].map((m) => m.command);
  for (const id of ['contextMap.expandAll', 'contextMap.copyIssues', 'contextMap.openIssuesDocument']) {
    assert.ok(titleCommands.includes(id), id);
  }
  const itemCommands = contributes.menus['view/item/context'].map((m) => m.command);
  assert.ok(itemCommands.includes('contextMap.copyGroup') && itemCommands.includes('contextMap.copyPath'));
  assert.ok(commandIds.every((id) => contributes.commands.find((c) => c.command === id).category === 'Context Map'));
  const welcomeContexts = contributes.viewsWelcome.map((w) => w.when).join(' ');
  assert.ok(welcomeContexts.includes('contextMap.noNotes'));
});

test('settings decision: full scan, recompute or nothing', () => {
  const { decideRefresh } = require(path.join(extensionDir, 'context-model.js'));
  const { normalizeSettings } = require(path.join(extensionDir, 'lib/settings.js'));
  const base = normalizeSettings({});
  const changed = (patch) => decideRefresh(base, normalizeSettings(patch));
  assert.strictEqual(changed({}), 'none');
  for (const patch of [{ include: ['*.md'] }, { exclude: [] }, { groupDepth: 2 }, { maxFiles: 10 }, { maxFileSizeKb: 1 }, { descriptionField: 'summary' }]) {
    assert.strictEqual(changed(patch), 'full', JSON.stringify(patch));
  }
  for (const patch of [{ rules: { orphan: true } }, { orphanIgnore: [] }, { indexFileNames: ['x.md'] }, { pathLinks: false }, { requiredFields: [{ glob: '*.md', fields: ['a'] }] }]) {
    assert.strictEqual(changed(patch), 'recompute', JSON.stringify(patch));
  }
});

const IGNORE_FILE = '.contextmapignore';

test('ignore files: a created, changed or deleted ignore file triggers a rescan', async () => {
  await withModel({ 'keep.md': '# Keep\n', 'gen/a.md': '# A\n' }, { debounceMs: 40 }, async ({ model, dir, notes }) => {
    assert.deepStrictEqual(notes(), ['gen/a.md', 'keep.md']);
    write(dir, IGNORE_FILE, 'gen/\n');
    fireWatcher('create', dir, IGNORE_FILE);
    await waitFor(() => notes().length === 1, 'ignored folder removed after creating the ignore file');
    write(dir, IGNORE_FILE, 'other/\n');
    fireWatcher('change', dir, IGNORE_FILE);
    await waitFor(() => notes().length === 2, 'folder back after the ignore file changed');
    write(dir, IGNORE_FILE, 'keep.md\n');
    fireWatcher('change', dir, IGNORE_FILE);
    await waitFor(() => notes().length === 1 && notes()[0] === 'gen/a.md', 'other note ignored');
    fs.unlinkSync(path.join(dir, IGNORE_FILE));
    fireWatcher('delete', dir, IGNORE_FILE);
    await waitFor(() => notes().length === 2, 'everything back after deleting the ignore file');
  });
});

test('ignore files: an incremental update of an ignored note leaves the same graph as a fresh scan', async () => {
  const files = { [IGNORE_FILE]: 'vault/\n*.draft.md\n', 'keep.md': '# Keep\n', 'vault/a.md': '# A\n', ['docs/' + IGNORE_FILE]: '!x.draft.md\n' };
  await withModel(files, { debounceMs: 40 }, async ({ model, dir, notes }) => {
    assert.deepStrictEqual(notes(), ['keep.md']);
    write(dir, 'vault/a.md', '# A changed\n[[keep]]\n');
    write(dir, 'vault/b.md', '# B\n');
    write(dir, 'top.draft.md', '# Draft\n');
    write(dir, 'docs/x.draft.md', '# Allowed\n');
    write(dir, 'docs/y.draft.md', '# Ignored\n');
    ['vault/a.md', 'vault/b.md', 'top.draft.md', 'docs/x.draft.md', 'docs/y.draft.md'].forEach((p) => fireWatcher('create', dir, p));
    await waitFor(() => notes().includes('docs/x.draft.md'), 'allowed note added');
    await sleep(200);
    const incremental = notes();
    assert.deepStrictEqual(incremental, ['docs/x.draft.md', 'keep.md']);
    model.refresh();
    await sleep(100);
    await waitFor(() => !model.isScanning, 'full scan');
    assert.deepStrictEqual(notes(), incremental);
  });
});

test('ignore files: useIgnoreFiles=false ignores the files and their watcher events', async () => {
  const { ContextModel } = require(path.join(extensionDir, 'context-model.js'));
  const dir = fs.mkdtempSync(path.join(tmp, 'model-'));
  write(dir, IGNORE_FILE, 'a.md\n');
  write(dir, 'a.md', '# A\n');
  setSetting(dir, 'useIgnoreFiles', false);
  const previousFolders = vscodeStub.workspace.workspaceFolders;
  vscodeStub.workspace.workspaceFolders = [workspaceFolder(dir)];
  const model = new ContextModel({ debounceMs: 40 });
  try {
    model.start();
    vscodeStub.workspace.workspaceFolders = previousFolders;
    await waitFor(() => model.graphOf(keyOf(dir)) !== null && !model.isScanning, 'first scan');
    assert.strictEqual(model.graphOf(keyOf(dir)).graph.notes.length, 1);
    const revision = model.graphOf(keyOf(dir)).revision;
    fireWatcher('change', dir, IGNORE_FILE);
    await sleep(250);
    assert.strictEqual(model.graphOf(keyOf(dir)).revision, revision);
  } finally {
    clearSetting(dir, 'useIgnoreFiles');
    vscodeStub.workspace.workspaceFolders = previousFolders;
    model.dispose();
  }
});

test('manifest: the watcher sees dot files such as the ignore file', () => {
  const source = fs.readFileSync(path.join(extensionDir, 'context-model.js'), 'utf8');
  assert.ok(source.includes("'**/*'"), 'the watcher pattern covers every path');
  assert.ok(manifest.contributes.configuration.properties['contextMap.useIgnoreFiles'].default === true);
});

test('settings decision: useIgnoreFiles needs a full scan', () => {
  const { decideRefresh } = require(path.join(extensionDir, 'context-model.js'));
  const { normalizeSettings } = require(path.join(extensionDir, 'lib/settings.js'));
  assert.strictEqual(decideRefresh(normalizeSettings({}), normalizeSettings({ useIgnoreFiles: false })), 'full');
});

test('limits: more than 5000 issues: the tree shows a truncation banner and the change check stays small', async () => {
  const { IssuesTree, TRUNCATED_ISSUES_TEXT } = require(path.join(extensionDir, 'issues-tree.js'));
  const files = {};
  for (let i = 0; i < 6; i++) {
    files[`n${i}.md`] = '[[missing]]\n'.repeat(1000);
  }
  await withModel(files, {}, async ({ model }) => {
    const [folder] = model.folders();
    assert.strictEqual(folder.issues.length, 5000);
    assert.strictEqual(folder.issuesTruncated, true);
    const tree = new IssuesTree(model);
    try {
      const labels = tree.getChildren().map((element) => tree.getTreeItem(element).label);
      assert.ok(labels.includes(TRUNCATED_ISSUES_TEXT), labels.join(' | '));
      assert.strictEqual(TRUNCATED_ISSUES_TEXT, 'Issue list truncated at 5000');
    } finally {
      tree.dispose();
    }
    // The fingerprint that decides whether views are notified must not serialise every issue.
    assert.ok(model._lastFingerprint.length < 1000, `fingerprint of ${model._lastFingerprint.length} characters`);
  });
});

test('limits: parsing a run of large notes yields by time, so the host is never blocked long', async () => {
  const { parseNote } = require(path.join(extensionDir, 'lib/parse.js'));
  const { DEFAULT_SETTINGS } = require(path.join(extensionDir, 'lib/settings.js'));
  const heavyNote = '`a` '.repeat(120 * 1024); // ~480 KB of code spans, tens of ms to parse
  const NOTE_COUNT = 30;
  const files = {};
  for (let i = 0; i < NOTE_COUNT; i++) {
    files[`n${i}.md`] = heavyNote;
  }

  // One note is the unit of work the code cannot cut. Parsing several of them in one go is what must not happen,
  // so the allowed block is a few units measured on this machine now, not a fixed number of milliseconds.
  const unitMs = Math.max(
    ...[1, 2, 3].map(() => {
      const started = performance.now();
      parseNote({ path: 'n.md', bytes: Buffer.from(heavyNote) }, DEFAULT_SETTINGS);
      return performance.now() - started;
    })
  );

  let longest = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 1);
  try {
    await withModel(files, {}, async ({ notes }) => {
      assert.strictEqual(notes().length, NOTE_COUNT);
    });
  } finally {
    clearInterval(timer);
  }
  const allowedMs = 4 * unitMs + 100;
  console.log(`  ${NOTE_COUNT} large notes: longest block ${longest} ms, one note ${Math.round(unitMs)} ms, allowed ${Math.round(allowedMs)} ms`);
  assert.ok(longest <= allowedMs, `the event loop was blocked for ${longest} ms (one note takes ${Math.round(unitMs)} ms)`);
});

// 100 exclude globs that never match a path of `HOSTILE_SEGMENT`s, but take long to reject a deep one.
const HOSTILE_SEGMENT = 'aaaaaaaaa/';
const HOSTILE_EXCLUDE = '**' + HOSTILE_SEGMENT.repeat(24) + 'b';

function hostileExcludeModel() {
  const { ContextModel } = require(path.join(extensionDir, 'context-model.js'));
  const { normalizeSettings } = require(path.join(extensionDir, 'lib/settings.js'));
  const settings = normalizeSettings({ exclude: [...Array(99).fill(HOSTILE_EXCLUDE), 'skip-me'] });
  const pending = { files: new Set(), removed: new Set(), added: new Set(), ignoreFiles: new Set() };
  return { model: new ContextModel({}), state: { nestedPaths: ['nested'], settings, matchers: null, pending } };
}

// A yield function that really gives the event loop a turn and counts how often the code asked for one.
function countingYield() {
  const counter = {
    count: 0,
    yieldFn: async () => {
      counter.count++;
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
  return counter;
}

// Returns { longest, total } of `work`: the longest stretch the event loop could not fire a 1 ms timer.
async function measureBlocking(work) {
  const started = Date.now();
  let longest = 0;
  let last = started;
  const timer = setInterval(() => {
    const now = Date.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 1);
  try {
    await work();
  } finally {
    clearInterval(timer);
  }
  return { longest: Math.max(longest, Date.now() - last), total: Date.now() - started };
}

// Sliced work: the code yielded several times (load-independent), and no stretch is more than a fraction
// of the run (the floor keeps timer jitter on a slow machine from deciding a short run).
function assertSliced({ longest, total }, yields, label) {
  assert.ok(yields >= 5, `${label}: yielded only ${yields} times`);
  assert.ok(longest <= Math.max(total / 3, 250), `${label}: blocked the event loop for ${longest} ms of ${total} ms in total`);
}

test('limits: a watcher event is queued without glob matching, also under 100 hostile exclude globs', () => {
  const { model, state } = hostileExcludeModel();
  const deepFolder = HOSTILE_SEGMENT.repeat(100);
  // Counts glob tests instead of timing them: the watcher callback must not match a single glob.
  let globTests = 0;
  const countingGlob = { test: () => { globTests++; return false; } };
  state.matchers = { settings: state.settings, exclude: [countingGlob], include: [countingGlob] };
  try {
    for (const [name, kind] of [['image.png', 'create'], [IGNORE_FILE, 'change']]) {
      const started = Date.now();
      assert.strictEqual(model._recordPending(state, deepFolder + name, kind), true);
      const elapsed = Date.now() - started;
      assert.strictEqual(globTests, 0, `${kind} of ${name} matched globs in the watcher callback`);
      assert.ok(elapsed < 250, `${kind} of ${name}: ${elapsed} ms in the watcher callback`);
    }
  } finally {
    model.dispose();
  }
});

test('limits: the incremental update matches hostile exclude globs in slices, and the walk only the new entry', async () => {
  const { createTimeSlice } = require(path.join(extensionDir, 'lib/time-slice.js'));
  const { model, state } = hostileExcludeModel();
  const deep = HOSTILE_SEGMENT.repeat(100);
  try {
    let excluded;
    const checkSlicing = countingYield();
    const checkBlock = await measureBlocking(async () => {
      const { pause } = createTimeSlice({ yieldFn: checkSlicing.yieldFn });
      excluded = [];
      for (const candidate of [deep + 'note.md', 'a/skip-me/' + deep + 'note.md', 'nested/x.md']) {
        excluded.push(await model._isExcludedPath(state, candidate, pause));
      }
    });
    assert.deepStrictEqual(excluded, [false, true, true]);
    assertSliced(checkBlock, checkSlicing.count, 'exclude check');

    const start = HOSTILE_SEGMENT.repeat(99) + 'new';
    const children = [...Array.from({ length: 10 }, (_, i) => ({ name: `sub${i}`, type: 'dir' })), { name: 'skip-me', type: 'dir' }, { name: 'n.md', type: 'file' }];
    const listings = { [start]: children, [`${start}/sub3`]: [{ name: 'deep.md', type: 'file' }], [`${start}/skip-me`]: [{ name: 'hidden.md', type: 'file' }] };
    const source = { listDir: async (folder) => listings[folder] || [] };
    const found = [];
    const walkSlicing = countingYield();
    const walkBlock = await measureBlocking(async () => {
      const { pause } = createTimeSlice({ yieldFn: walkSlicing.yieldFn });
      assert.strictEqual(await model._walkFolder(state, source, start, found, pause), true);
    });
    assert.deepStrictEqual(found.sort(), [`${start}/n.md`, `${start}/sub3/deep.md`]);
    assertSliced(walkBlock, walkSlicing.count, 'walk');
  } finally {
    model.dispose();
  }
});

test('dispose stops the watchers and closes the graph panel', () => {
  context.subscriptions.forEach((subscription) => subscription.dispose());
  assert.ok(watchers.length > 0 && watchers.every((w) => w.disposed));
  assert.ok(panels.every((panel) => panel.disposed));
});

async function run() {
  dirs = createFixtures();
  context = { subscriptions: [], extensionUri: Uri.file(extensionDir) };
  extension = require(path.join(extensionDir, 'extension.js'));
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed++;
      console.log(`FAIL - ${name}\n${error.stack}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} smoke tests passed`);
  process.exit(failed === 0 ? 0 : 1);
}

run();
