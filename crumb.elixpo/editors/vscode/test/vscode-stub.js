// A stand-in for the `vscode` module, which only exists inside the editor.
// Tests require this first, then set what they need on the returned object.

const Module = require("module");
const path = require("path");

const uri = (fsPath, scheme = "file") => ({ scheme, fsPath, path: fsPath });

const vscode = {
  Uri: { file: (fsPath) => uri(fsPath) },
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
  workspace: {
    workspaceFolders: undefined,
    getWorkspaceFolder: (target) =>
      vscode.workspace.workspaceFolders?.find((folder) => target.fsPath.startsWith(folder.uri.fsPath + path.sep)),
    getConfiguration: () => ({ get: (_key, fallback) => fallback }),
  },
  window: { activeTextEditor: undefined, showQuickPick: async () => undefined },
};

const load = Module._load;
Module._load = function (request, ...rest) {
  return request === "vscode" ? vscode : load.call(this, request, ...rest);
};

const folder = (fsPath) => ({ name: path.basename(fsPath), uri: uri(fsPath) });

module.exports = { vscode, uri, folder };
