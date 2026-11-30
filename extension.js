'use strict';
// VS Code entry point. Activates when the Context Map view opens or a Context Map command runs;
// nothing is scanned at VS Code start.
const vscode = require('vscode');
const { ContextModel } = require('./context-model');
const { IssuesTree } = require('./issues-tree');
const { DiagnosticsPublisher } = require('./diagnostics');
const { GraphPanel } = require('./graph-panel');

const NO_NOTES_CONTEXT = 'contextMap.noNotes';

async function pickFolderKey(model, argument) {
  if (argument && argument.kind === 'folder') {
    return argument.folder.key;
  }
  const folders = model.folders();
  if (folders.length === 1) {
    return folders[0].key;
  }
  const picked = await vscode.window.showQuickPick(
    folders.map((folder) => ({ label: folder.name, key: folder.key })),
    { placeHolder: 'Folder to scan' }
  );
  return picked ? picked.key : undefined;
}

function registerCommands(model, graphPanel) {
  return [
    vscode.commands.registerCommand('contextMap.refresh', () => model.refresh()),
    vscode.commands.registerCommand('contextMap.openGraph', () => graphPanel.show()),
    vscode.commands.registerCommand('contextMap.scanFolder', async (argument) => {
      model.start();
      if (model.folders().length === 0) {
        vscode.window.showInformationMessage('Context Map: open a folder first.');
        return;
      }
      const key = await pickFolderKey(model, argument);
      if (key) {
        model.scanFolder(key);
      }
    }),
  ];
}

// Badge, message and the "no notes" welcome state follow the model.
function createChromeUpdater(model, tree, view) {
  let lastNoNotes;
  return () => {
    const count = tree.issueCount();
    view.badge = count > 0 ? { value: count, tooltip: `${count} issue${count === 1 ? '' : 's'}` } : undefined;
    view.message = model.isScanning ? 'Scanning...' : undefined;
    const noNotes = model.hasNoNotes();
    if (noNotes !== lastNoNotes) {
      lastNoNotes = noNotes;
      Promise.resolve(vscode.commands.executeCommand('setContext', NO_NOTES_CONTEXT, noNotes)).catch(() => {});
    }
  };
}

function activate(context) {
  const output = vscode.window.createOutputChannel('Context Map');
  const model = new ContextModel({ output });
  const tree = new IssuesTree(model);
  const diagnostics = new DiagnosticsPublisher(model);
  const view = vscode.window.createTreeView('contextMap.issues', { treeDataProvider: tree, showCollapseAll: true });
  const updateChrome = createChromeUpdater(model, tree, view);
  const graphPanel = new GraphPanel({
    model,
    extensionUri: context.extensionUri,
    pickFolder: () => pickFolderKey(model),
    output,
  });

  context.subscriptions.push(
    output,
    model,
    tree,
    diagnostics,
    graphPanel,
    view,
    model.onDidChange(updateChrome),
    ...registerCommands(model, graphPanel)
  );
  model.start();
}

function deactivate() {}

module.exports = { activate, deactivate };
