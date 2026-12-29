const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { vscode, uri, folder } = require("./vscode-stub");
const { FolderChoice } = require("../out/folder");

const one = path.resolve("/work/one");
const two = path.resolve("/work/two");

function setup(folders, activeFile, pickIndex) {
  const saved = new Map();
  const asked = [];
  vscode.workspace.workspaceFolders = folders.map(folder);
  vscode.window.activeTextEditor = activeFile ? { document: { uri: uri(activeFile) } } : undefined;
  vscode.window.showQuickPick = async (items) => {
    asked.push(items.map((item) => item.description));
    return pickIndex === undefined ? undefined : items[pickIndex];
  };
  const state = { get: (key) => saved.get(key), update: async (key, value) => saved.set(key, value) };
  return { choice: new FolderChoice(state), asked };
}

test("no folder means home, and one folder is never asked about", async () => {
  assert.equal(await setup([]).choice.choose(), os.homedir());
  const { choice, asked } = setup([one], path.join(two, "a.rs"));
  assert.equal(await choice.choose(), one);
  assert.equal(asked.length, 0);
});

test("asks once, with the active editor's folder first, and remembers", async () => {
  const { choice, asked } = setup([one, two], path.join(two, "a.rs"), 1);
  assert.equal(await choice.choose(), one);
  assert.equal(await choice.choose(), one);
  assert.deepEqual(asked, [[two, one]]);
});

test("dismissing uses the default and asks again next time", async () => {
  const { choice, asked } = setup([one, two], path.join(two, "a.rs"));
  assert.equal(await choice.choose(), two);
  assert.equal(await choice.choose(), two);
  assert.equal(asked.length, 2);
});

test("forgets a folder that was removed from the workspace", async () => {
  const { choice } = setup([one, two], undefined, 1);
  assert.equal(await choice.choose(), two);
  vscode.workspace.workspaceFolders = [folder(one)];
  assert.equal(choice.current(), one);
});
