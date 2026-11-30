'use strict';
// Issues view: [folder ->] rule (count) -> note -> issue. Clicking an issue opens the note at its line.
const vscode = require('vscode');
const { RULE_LABELS, TRUNCATED_ISSUES_TEXT, partialScanText, plural, groupByRule } = require('./lib/issues-text');
const { MAX_ISSUES_PER_FOLDER, MAX_EXPANDED_NOTES } = require('./lib/limits');
const { uriForPath } = require('./vscode-file-source');

const SEVERITY_ICONS = {
  error: ['error', 'problemsErrorIcon.foreground'],
  warning: ['warning', 'problemsWarningIcon.foreground'],
  information: ['info', 'problemsInfoIcon.foreground'],
};

const EXPAND_YIELD_EVERY = 20;

class IssuesTree {
  constructor(model) {
    this._model = model;
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._emitter.event;
    this._folders = null;
    this._elements = new Map();
    this._subscription = model.onDidChange(() => {
      this._folders = null;
      this._elements = new Map();
      this._emitter.fire();
    });
  }

  dispose() {
    this._subscription.dispose();
    this._emitter.dispose();
  }

  issueCount() {
    return this._model.issueCount();
  }

  getChildren(element) {
    if (!element) {
      return this._rootChildren();
    }
    switch (element.kind) {
      case 'folder':
        return this._folderChildren(element.folder, element);
      case 'rule':
        return element.group.notes.map((note) => this._noteElement(element, note));
      case 'note':
        return element.note.issues.map((issue, index) => this._issueElement(element, issue, index));
      default:
        return [];
    }
  }

  // Needed by TreeView.reveal. Elements are cached per snapshot, so the same object comes back every time.
  getParent(element) {
    return element.parent;
  }

  // The scanned folders with their rule groups, as shown in the tree.
  folders() {
    return this._snapshot();
  }

  // Opens every rule group and then the note rows below them, in tree order, at most MAX_EXPANDED_NOTES notes.
  // One reveal per element with a yield every EXPAND_YIELD_EVERY, so a large tree never blocks the host.
  // Stops when the tree changes under it. Returns { expandedNotes, totalNotes }.
  async expandAll(view) {
    const snapshot = this._snapshot();
    const ruleElements = [];
    for (const folder of snapshot) {
      const parent = snapshot.length === 1 ? undefined : this._folderElement(folder);
      for (const element of this._folderChildren(folder, parent)) {
        if (element.kind === 'rule') {
          ruleElements.push(element);
        }
      }
    }
    const noteElements = ruleElements
      .filter((rule) => rule.group.rule !== 'folderWithoutIndex')
      .flatMap((rule) => this.getChildren(rule));
    const targets = [...ruleElements, ...noteElements.slice(0, MAX_EXPANDED_NOTES)];
    let revealed = 0;
    for (const element of targets) {
      if (this._folders !== snapshot) {
        break;
      }
      try {
        await view.reveal(element, { select: false, focus: false, expand: true });
      } catch (error) {
        break;
      }
      revealed++;
      if (revealed % EXPAND_YIELD_EVERY === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    return {
      expandedNotes: Math.max(0, revealed - ruleElements.length),
      totalNotes: noteElements.length,
    };
  }

  getTreeItem(element) {
    switch (element.kind) {
      case 'folder':
        return this._folderItem(element);
      case 'rule':
        return this._ruleItem(element);
      case 'note':
        return this._noteItem(element);
      case 'issue':
        return this._issueItem(element);
      case 'banner':
        return this._bannerItem(element);
      case 'truncated':
        return this._truncatedItem(element);
      default:
        return this._emptyItem(element);
    }
  }

  // ---------- elements ----------

  _snapshot() {
    if (this._folders === null) {
      this._folders = this._model.folders().map((folder) => ({ ...folder, groups: groupByRule(folder.issues) }));
    }
    return this._folders;
  }

  _rootChildren() {
    const folders = this._snapshot();
    if (folders.length === 1) {
      return this._folderChildren(folders[0], undefined);
    }
    return folders.map((folder) => this._folderElement(folder));
  }

  _cached(id, create) {
    if (!this._elements.has(id)) {
      this._elements.set(id, create());
    }
    return this._elements.get(id);
  }

  _folderElement(folder) {
    return this._cached(`folder:${folder.key}`, () => ({ kind: 'folder', folder, parent: undefined }));
  }

  // `parent` is the folder element, or undefined when the single folder is not shown as a row.
  _folderChildren(folder, parent) {
    if (!folder.scanned) {
      return [];
    }
    const children = [];
    if (!folder.complete) {
      children.push(this._cached(`banner:${folder.key}`, () => ({ kind: 'banner', folder, parent })));
    }
    if (folder.issuesTruncated) {
      children.push(this._cached(`truncated:${folder.key}`, () => ({ kind: 'truncated', folder, parent })));
    }
    for (const group of folder.groups) {
      children.push(this._cached(`rule:${folder.key}:${group.rule}`, () => ({ kind: 'rule', folder, group, parent })));
    }
    if (folder.groups.length === 0 && folder.noteCount > 0) {
      children.push(this._cached(`empty:${folder.key}`, () => ({ kind: 'empty', folder, parent })));
    }
    return children;
  }

  _noteElement(ruleElement, note) {
    const { folder, group } = ruleElement;
    return this._cached(`note:${folder.key}:${group.rule}:${note.path}`, () => ({ kind: 'note', folder, rule: group.rule, note, parent: ruleElement }));
  }

  _issueElement(noteElement, issue, index) {
    const { folder, rule, note } = noteElement;
    return this._cached(`issue:${folder.key}:${rule}:${note.path}:${index}`, () => ({ kind: 'issue', parent: noteElement, issue, index }));
  }

  // ---------- tree items ----------

  _folderItem({ folder }) {
    const item = new vscode.TreeItem(folder.name, vscode.TreeItemCollapsibleState.Expanded);
    item.id = `folder:${folder.key}`;
    item.iconPath = vscode.ThemeIcon.Folder;
    item.description = folder.issues.length === 0 ? '' : plural(folder.issues.length, 'issue');
    item.contextValue = 'contextMapFolder';
    return item;
  }

  _ruleItem({ folder, group }) {
    const item = new vscode.TreeItem(`${RULE_LABELS[group.rule]} (${group.count})`, vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `rule:${folder.key}:${group.rule}`;
    item.contextValue = 'contextMapRule';
    return item;
  }

  _noteItem({ folder, rule, note }) {
    const uri = uriForPath(folder.uri, note.path);
    if (rule === 'folderWithoutIndex') {
      return this._folderWithoutIndexItem(folder, note, uri);
    }
    const item = new vscode.TreeItem(note.path, vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `note:${folder.key}:${rule}:${note.path}`;
    item.resourceUri = uri;
    item.iconPath = vscode.ThemeIcon.File;
    item.description = String(note.issues.length);
    item.contextValue = 'contextMapNote';
    return item;
  }

  // The folder is the leaf: there is no file to open, so a click reveals it in Explorer.
  _folderWithoutIndexItem(folder, note, uri) {
    const item = new vscode.TreeItem(note.path === '' ? folder.name : note.path, vscode.TreeItemCollapsibleState.None);
    item.id = `note:${folder.key}:folderWithoutIndex:${note.path}`;
    item.iconPath = vscode.ThemeIcon.Folder;
    item.description = note.issues[0].message;
    item.command = { command: 'revealInExplorer', title: 'Reveal in Explorer', arguments: [uri] };
    item.contextValue = 'contextMapFolderIssue';
    return item;
  }

  _issueItem({ parent, issue, index }) {
    const { folder, rule } = parent;
    const item = new vscode.TreeItem(issue.message, vscode.TreeItemCollapsibleState.None);
    item.id = `issue:${folder.key}:${rule}:${issue.path}:${issue.line}:${index}`;
    item.description = `line ${issue.line}`;
    item.tooltip = `${issue.path}:${issue.line}\n${issue.message}`;
    const [icon, color] = SEVERITY_ICONS[issue.severity] || SEVERITY_ICONS.information;
    item.iconPath = new vscode.ThemeIcon(icon, new vscode.ThemeColor(color));
    const line = issue.line - 1;
    item.command = {
      command: 'vscode.open',
      title: 'Open Note',
      arguments: [uriForPath(folder.uri, issue.path), { selection: new vscode.Range(line, 0, line, 0) }],
    };
    item.contextValue = 'contextMapIssue';
    return item;
  }

  _bannerItem({ folder }) {
    const text = partialScanText(folder.maxFiles);
    const item = new vscode.TreeItem(text, vscode.TreeItemCollapsibleState.None);
    item.id = `banner:${folder.key}`;
    item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
    item.tooltip = text;
    item.command = { command: 'workbench.action.openSettings', title: 'Open Settings', arguments: ['contextMap.maxFiles'] };
    return item;
  }

  _truncatedItem({ folder }) {
    const item = new vscode.TreeItem(TRUNCATED_ISSUES_TEXT, vscode.TreeItemCollapsibleState.None);
    item.id = `truncated:${folder.key}`;
    item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
    item.tooltip = `Only the first ${MAX_ISSUES_PER_FOLDER} issues of this folder are listed, in rule order; fix them or switch off a rule to see the rest`;
    return item;
  }

  _emptyItem({ folder }) {
    const item = new vscode.TreeItem(`No issues in ${plural(folder.noteCount, 'note')}`, vscode.TreeItemCollapsibleState.None);
    item.id = `empty:${folder.key}`;
    item.iconPath = new vscode.ThemeIcon('check');
    return item;
  }
}

module.exports = { IssuesTree, RULE_LABELS, TRUNCATED_ISSUES_TEXT, partialScanText, groupByRule };
