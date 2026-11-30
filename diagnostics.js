'use strict';
// Problems panel: one DiagnosticCollection mirroring the enabled rules. folderWithoutIndex is left out
// because a folder has no file to attach a diagnostic to.
const vscode = require('vscode');
const { uriForPath } = require('./vscode-file-source');

const SEVERITIES = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  information: vscode.DiagnosticSeverity.Information,
};

function toDiagnostic(issue) {
  const line = issue.line - 1;
  const diagnostic = new vscode.Diagnostic(new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER), issue.message, SEVERITIES[issue.severity]);
  diagnostic.source = 'context-map';
  diagnostic.code = issue.rule;
  return diagnostic;
}

class DiagnosticsPublisher {
  constructor(model) {
    this._model = model;
    this._collection = vscode.languages.createDiagnosticCollection('context-map');
    this._subscription = model.onDidChange(() => this.update());
  }

  update() {
    const byUri = new Map();
    for (const folder of this._model.folders()) {
      for (const issue of folder.issues) {
        if (issue.rule === 'folderWithoutIndex') {
          continue;
        }
        const uri = uriForPath(folder.uri, issue.path);
        const entry = byUri.get(uri.toString()) || { uri, diagnostics: [] };
        entry.diagnostics.push(toDiagnostic(issue));
        byUri.set(uri.toString(), entry);
      }
    }
    this._collection.clear();
    for (const { uri, diagnostics } of byUri.values()) {
      this._collection.set(uri, diagnostics);
    }
  }

  dispose() {
    this._subscription.dispose();
    this._collection.dispose();
  }
}

module.exports = { DiagnosticsPublisher };
