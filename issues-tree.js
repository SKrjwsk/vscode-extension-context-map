'use strict';
// Issues view: [folder ->] rule (count) -> note -> issue. Clicking an issue opens the note at its line.
const vscode = require('vscode');
const { RULE_NAMES } = require('./lib/settings');
const { MAX_ISSUES_PER_FOLDER } = require('./lib/limits');
const { uriForPath } = require('./vscode-file-source');

const RULE_LABELS = {
  deadLink: 'Dead links',
  ambiguousWikilink: 'Ambiguous wikilinks',
  fileWarning: 'File warnings',
  missingDescription: 'Missing descriptions',
  orphan: 'Orphan notes',
  folderWithoutIndex: 'Folders without index note',
  requiredFields: 'Missing required fields',
};

const SEVERITY_ICONS = {
  error: ['error', 'problemsErrorIcon.foreground'],
  warning: ['warning', 'problemsWarningIcon.foreground'],
  information: ['info', 'problemsInfoIcon.foreground'],
};

function partialScanText(maxFiles) {
  return `Limit of ${maxFiles} notes reached; raise contextMap.maxFiles or narrow contextMap.include/exclude`;
}

const TRUNCATED_ISSUES_TEXT = `Issue list truncated at ${MAX_ISSUES_PER_FOLDER}`;

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

// Groups the issues of one folder by rule, then by note path; issues of a note are ordered by line.
function groupByRule(issues) {
  const byRule = new Map();
  for (const issue of issues) {
    if (!byRule.has(issue.rule)) {
      byRule.set(issue.rule, new Map());
    }
    const byPath = byRule.get(issue.rule);
    if (!byPath.has(issue.path)) {
      byPath.set(issue.path, []);
    }
    byPath.get(issue.path).push(issue);
  }
  return RULE_NAMES.filter((rule) => byRule.has(rule)).map((rule) => {
    const byPath = byRule.get(rule);
    const notes = [...byPath.keys()].sort().map((path) => ({
      path,
      issues: byPath.get(path).sort((a, b) => a.line - b.line),
    }));
    return { rule, count: notes.reduce((sum, note) => sum + note.issues.length, 0), notes };
  });
}

class IssuesTree {
  constructor(model) {
    this._model = model;
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._emitter.event;
    this._folders = null;
    this._subscription = model.onDidChange(() => {
      this._folders = null;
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
        return this._folderChildren(element.folder);
      case 'rule':
        return element.group.notes.map((note) => this._noteElement(element, note));
      case 'note':
        return element.note.issues.map((issue, index) => ({ kind: 'issue', parent: element, issue, index }));
      default:
        return [];
    }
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
      return this._folderChildren(folders[0]);
    }
    return folders.map((folder) => ({ kind: 'folder', folder }));
  }

  _folderChildren(folder) {
    if (!folder.scanned) {
      return [];
    }
    const children = [];
    if (!folder.complete) {
      children.push({ kind: 'banner', folder });
    }
    if (folder.issuesTruncated) {
      children.push({ kind: 'truncated', folder });
    }
    for (const group of folder.groups) {
      children.push({ kind: 'rule', folder, group });
    }
    if (folder.groups.length === 0 && folder.noteCount > 0) {
      children.push({ kind: 'empty', folder });
    }
    return children;
  }

  _noteElement(ruleElement, note) {
    return { kind: 'note', folder: ruleElement.folder, rule: ruleElement.group.rule, note };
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
