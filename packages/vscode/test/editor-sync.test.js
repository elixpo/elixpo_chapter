const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { createEditSyncTracker, escapeHtml } = require('../src/syncHelpers');

test('escapeHtml escapes attribute and markup characters', () => {
    assert.equal(escapeHtml('a"b<c'), 'a&quot;b&lt;c');
    assert.equal(escapeHtml(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;');
    assert.equal(escapeHtml('architecture-diagram'), 'architecture-diagram');
    assert.equal(escapeHtml(null), '');
});

test('createEditSyncTracker suppresses echoes across overlapping edits', () => {
    const tracker = createEditSyncTracker();

    tracker.beginEdit('v1');
    tracker.beginEdit('v2');
    assert.equal(tracker.getPendingEdits(), 2);

    // First edit triggers document change while second is still in flight
    assert.equal(
        tracker.shouldReloadDocument({
            isSameDocument: true,
            hasContentChanges: true,
            documentText: 'v1',
        }),
        false
    );

    // First edit resolves; second is still in flight
    tracker.endEdit();
    assert.equal(tracker.getPendingEdits(), 1);
    assert.equal(
        tracker.shouldReloadDocument({
            isSameDocument: true,
            hasContentChanges: true,
            documentText: 'v2',
        }),
        false
    );

    tracker.endEdit();
    assert.equal(tracker.getPendingEdits(), 0);
});

test('createEditSyncTracker suppresses late echo after applyEdit settles and allows real external edits', () => {
    const tracker = createEditSyncTracker();

    tracker.beginEdit('v1');
    tracker.endEdit();
    // Late change event for our own write
    assert.equal(
        tracker.shouldReloadDocument({
            isSameDocument: true,
            hasContentChanges: true,
            documentText: 'v1',
        }),
        false
    );

    // Real external edit to empty file
    assert.equal(
        tracker.shouldReloadDocument({
            isSameDocument: true,
            hasContentChanges: true,
            documentText: '',
        }),
        true
    );

    // External undo back to v1 should still reload because v1 was already consumed
    assert.equal(
        tracker.shouldReloadDocument({
            isSameDocument: true,
            hasContentChanges: true,
            documentText: 'v1',
        }),
        true
    );
});

test('createEditSyncTracker ignores non-matching documents and empty change events', () => {
    const tracker = createEditSyncTracker();
    assert.equal(
        tracker.shouldReloadDocument({
            isSameDocument: false,
            hasContentChanges: true,
            documentText: 'other',
        }),
        false
    );
    assert.equal(
        tracker.shouldReloadDocument({
            isSameDocument: true,
            hasContentChanges: false,
            documentText: 'same',
        }),
        false
    );
});

function loadProviderWithMockedVscode() {
    let changeHandler = null;
    let currentText = 'lixsketch 1\nrect a at 0, 0 size 10x10';
    let saveCalls = 0;
    const deferredApplyEdits = [];
    const postedMessages = [];

    const docUri = { toString: () => 'file:///tmp/a"b<c.lixsketch', fsPath: '/tmp/a"b<c.lixsketch' };
    const document = {
        uri: docUri,
        get lineCount() {
            return Math.max(1, currentText.split('\n').length);
        },
        getText: () => currentText,
        save: async () => {
            saveCalls += 1;
            return true;
        },
    };

    const mockVscode = {
        Uri: { file: (fsPath) => ({ fsPath, toString: () => `file://${fsPath}` }) },
        Range: class Range {
            constructor(sl, sc, el, ec) {
                this.sl = sl;
                this.sc = sc;
                this.el = el;
                this.ec = ec;
            }
        },
        WorkspaceEdit: class WorkspaceEdit {
            constructor() {
                this.newText = null;
            }
            replace(_uri, _range, text) {
                this.newText = text;
            }
        },
        workspace: {
            applyEdit(edit) {
                return new Promise((resolve) => {
                    deferredApplyEdits.push(() => {
                        currentText = edit.newText;
                        if (changeHandler) {
                            changeHandler({ document, contentChanges: [{ text: edit.newText }] });
                        }
                        resolve(true);
                    });
                });
            },
            onDidChangeTextDocument(cb) {
                changeHandler = cb;
                return { dispose() {} };
            },
        },
    };

    const originalLoad = Module._load;
    const providerPath = require.resolve('../src/EditorProvider');
    delete require.cache[providerPath];
    Module._load = function (request, parent, isMain) {
        if (request === 'vscode') return mockVscode;
        return originalLoad.call(this, request, parent, isMain);
    };

    let LixSketchEditorProvider;
    try {
        ({ LixSketchEditorProvider } = require('../src/EditorProvider'));
    } finally {
        Module._load = originalLoad;
    }

    let messageHandler = null;
    const webviewPanel = {
        webview: {
            cspSource: 'vscode-webview://test',
            html: '',
            asWebviewUri: (uri) => uri.toString(),
            onDidReceiveMessage: (cb) => {
                messageHandler = cb;
            },
            postMessage: (msg) => {
                postedMessages.push(msg);
            },
        },
        onDidDispose: () => {},
    };

    const provider = new LixSketchEditorProvider({ extensionPath: '/ext' });
    provider.resolveCustomTextEditor(document, webviewPanel, {});

    return {
        webviewPanel,
        postedMessages,
        deferredApplyEdits,
        getSaveCalls: () => saveCalls,
        emitFromWebview: (msg) => messageHandler(msg),
        simulateExternalDiskChange: (nextText) => {
            currentText = nextText;
            changeHandler({ document, contentChanges: [{ text: nextText }] });
        },
    };
}

test('EditorProvider escapes canvasName in header and properties modal', () => {
    const { webviewPanel } = loadProviderWithMockedVscode();
    assert.match(webviewPanel.webview.html, /id="canvas-name" value="a&quot;b&lt;c"/);
    assert.match(webviewPanel.webview.html, /id="prop-name">a&quot;b&lt;c<\/span>/);
    assert.doesNotMatch(webviewPanel.webview.html, /value="a"b<c"/);
});

test('EditorProvider suppresses load echo on overlapping edits and reloads on external empty file', async () => {
    const harness = loadProviderWithMockedVscode();

    harness.emitFromWebview({ type: 'update', content: 'edit-1' });
    harness.emitFromWebview({ type: 'update', content: 'edit-2' });

    assert.equal(harness.deferredApplyEdits.length, 2);
    harness.deferredApplyEdits[0]();
    await Promise.resolve();
    harness.deferredApplyEdits[1]();
    await Promise.resolve();

    // Neither edit-1 nor edit-2 echoed a load back to the webview
    assert.equal(harness.postedMessages.length, 0);

    // Manual save with unchanged text skips applyEdit and calls document.save()
    harness.emitFromWebview({ type: 'manual-save', content: 'edit-2' });
    assert.equal(harness.deferredApplyEdits.length, 2);
    assert.equal(harness.getSaveCalls(), 1);

    // External change to an empty file posts a load with empty content
    harness.simulateExternalDiskChange('');
    assert.deepEqual(harness.postedMessages, [{ type: 'load', content: '' }]);
});

function createWebviewHarness() {
    const webviewSource = fs.readFileSync(
        path.join(__dirname, '../media/webview.js'),
        'utf8'
    );

    const postedMessages = [];
    const docListeners = {};
    const winListeners = {};
    const timers = new Map();
    let nextTimerId = 1;
    let mutationCallback = null;

    const saveDotClasses = new Set();
    const saveDot = {
        classList: {
            add: (c) => saveDotClasses.add(c),
            remove: (c) => saveDotClasses.delete(c),
            contains: (c) => saveDotClasses.has(c),
        },
    };
    const svgEl = {
        setAttribute() {},
        addEventListener() {},
        style: {},
    };
    const elements = {
        'freehand-canvas': svgEl,
        'save-status': saveDot,
        'save-toast': { style: {} },
    };

    const makeEl = () => ({
        style: {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        addEventListener() {},
        querySelector: () => makeEl(),
        querySelectorAll: () => [],
        getAttribute: () => '',
        getBoundingClientRect: () => ({ right: 0, top: 0 }),
        dataset: {},
    });

    const resetCalls = [];
    const loadCalls = [];
    const activeToolCalls = [];
    let currentShapes = [{ type: 'rectangle', shapeID: 'r1' }];
    let undoCalls = 0;
    let redoCalls = 0;

    const engine = {
        async init() {},
        undo() { undoCalls += 1; },
        redo() { redoCalls += 1; },
        setActiveTool(tool) {
            activeToolCalls.push(tool);
        },
        scene: {
            save() {
                return { format: 'lixsketch', version: 1, shapes: currentShapes };
            },
            load(sceneData) {
                loadCalls.push(sceneData);
                currentShapes = sceneData.shapes || [];
            },
            reset(opts) {
                resetCalls.push(opts);
                currentShapes = [];
            },
        },
    };

    const context = {
        console,
        acquireVsCodeApi: () => ({
            postMessage: (msg) => postedMessages.push(msg),
        }),
        LixSketch: {
            createSketchEngine: () => engine,
            sceneToLixSketch: (s) => `lixsketch 1\n# shapes=${s.shapes.length}`,
            sceneFromFileText: (text) => {
                if (text.startsWith('{')) return { scene: JSON.parse(text), kind: 'json', warnings: [] };
                return { scene: { format: 'lixsketch', version: 1, shapes: [] }, kind: 'lixsketch', warnings: [] };
            },
        },
        MutationObserver: class {
            constructor(cb) {
                mutationCallback = cb;
            }
            observe() {}
        },
        MessageEvent: class {
            constructor(_type, init) {
                Object.assign(this, init);
            }
        },
        document: {
            getElementById: (id) => elements[id] || null,
            querySelectorAll: () => [],
            querySelector: () => null,
            addEventListener: (type, cb) => {
                docListeners[type] = docListeners[type] || [];
                docListeners[type].push(cb);
            },
            removeEventListener() {},
        },
        setTimeout: (fn, ms) => {
            const id = nextTimerId++;
            timers.set(id, { fn, ms });
            return id;
        },
        clearTimeout: (id) => {
            timers.delete(id);
        },
    };
    context.window = {
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener: (type, cb) => {
            winListeners[type] = winListeners[type] || [];
            winListeners[type].push(cb);
        },
        dispatchEvent: (ev) => {
            for (const cb of winListeners.message || []) cb(ev);
        },
    };

    vm.runInNewContext(webviewSource, context);

    function dispatchKeydown(event) {
        for (const cb of docListeners.keydown || []) cb(event);
    }

    return {
        postedMessages,
        saveDotClasses,
        resetCalls,
        loadCalls,
        timers,
        triggerMutation: () => mutationCallback && mutationCallback([]),
        triggerCtrlS: () => {
            for (const cb of docListeners.keydown || []) {
                cb({
                    ctrlKey: true,
                    metaKey: false,
                    key: 's',
                    target: { tagName: 'DIV', isContentEditable: false },
                    preventDefault() {},
                });
            }
        },
        sendLoad: (content) => {
            for (const cb of winListeners.message || []) {
                cb({ data: { type: 'load', content } });
            }
        },
        flushAutoSaveTimers: () => {
            for (const [id, entry] of [...timers.entries()]) {
                if (entry.ms === 800) {
                    timers.delete(id);
                    entry.fn();
                }
            }
        },
        getShapes: () => currentShapes,
        dispatchKeydown,
        getUndoCalls: () => undoCalls,
        getRedoCalls: () => redoCalls,
    };
}

test('webview clears canvas on empty file or 0-shape scene and cancels pending auto-save', async () => {
    const h = createWebviewHarness();
    await new Promise((resolve) => setImmediate(resolve));

    // Pending auto-save exists before disk becomes empty
    h.triggerMutation();
    assert.equal(h.saveDotClasses.has('unsaved'), true);

    // File emptied on disk
    h.sendLoad('');
    assert.equal(h.resetCalls.length, 1);
    assert.deepEqual(h.getShapes(), []);
    assert.equal(h.saveDotClasses.has('unsaved'), false);

    // Flushing timers must NOT write old shapes back
    h.flushAutoSaveTimers();
    assert.deepEqual(
        h.postedMessages.filter((m) => m.type === 'update'),
        []
    );

    // Empty valid scene (0 shapes) also loads and clears existing shapes
    h.loadCalls.length = 0;
    h.sendLoad('lixsketch 1\n');
    assert.equal(h.loadCalls.length, 1);
    assert.deepEqual(h.loadCalls[0].shapes, []);
});

test('webview Ctrl+S cancels pending auto-save so document stays clean', async () => {
    const h = createWebviewHarness();
    await new Promise((resolve) => setImmediate(resolve));

    h.triggerMutation();
    assert.equal(h.saveDotClasses.has('unsaved'), true);

    h.triggerCtrlS();
    assert.equal(h.saveDotClasses.has('unsaved'), false);

    h.flushAutoSaveTimers();
    assert.deepEqual(
        h.postedMessages.filter((m) => m.type === 'manual-save').length,
        1
    );
    assert.deepEqual(
        h.postedMessages.filter((m) => m.type === 'update').length,
        0
    );
});

test('webview delegates undo and redo shortcuts to the core engine handler', async () => {
    const h = createWebviewHarness();
    await new Promise((resolve) => setImmediate(resolve));

    const events = [
        { key: 'z' },
        { key: 'Z', shiftKey: true },
        { key: 'y' },
    ].map((overrides) => ({
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        target: { tagName: 'DIV', isContentEditable: false },
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        ...overrides,
    }));

    for (const keyEvent of events) h.dispatchKeydown(keyEvent);

    assert.equal(h.getUndoCalls(), 0);
    assert.equal(h.getRedoCalls(), 0);
    assert.equal(events.some((keyEvent) => keyEvent.defaultPrevented), false);
});
