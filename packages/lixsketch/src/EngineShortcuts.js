/* eslint-disable */
/**
 * Engine-local keyboard shortcuts.
 *
 * These are the shortcuts that operate purely on engine state (tool switching,
 * shape deletion, selection, grouping, space-to-pan, escape-deselect). They
 * intentionally do NOT include product-level shortcuts (cloud save, modal
 * toggles, theme switches) — those belong to the consumer app.
 *
 * Usage:
 *   import { installEngineShortcuts } from '@elixpo/lixsketch';
 *   const uninstall = installEngineShortcuts(engine);
 *   // later:
 *   uninstall();
 *
 * Hosts can pass `options.onToast(message, tone)` to surface group/ungroup
 * confirmations, and `options.skipWhen(event)` to suppress shortcuts in
 * specific contexts (e.g. when the host's overlay is focused).
 */

import {
    applyLayerAction,
    clearSelection,
    copyStyles,
    editSelectedLabel,
    layerActionForShortcut,
    nudgeDeltaForKey,
    nudgeSelection,
    pasteStyles,
} from './core/CanvasCommands.js';

// NB: tool names are inlined as string literals below (rather than imported
// from `./index.js`) to avoid a module-init cycle. EngineShortcuts.js and
// index.js import each other; if SHORTCUT_MAP read TOOLS.PAN at the top
// level, it would evaluate before index.js had populated TOOLS, throwing
// "TOOLS is undefined" once esbuild splits this into a chunk.
//
// The values still match TOOLS.* exactly. If you change one, change both.
export const SHORTCUT_MAP = {
    h: 'pan',
    v: 'select',
    1: 'select',
    r: 'rectangle',
    2: 'rectangle',
    o: 'circle',
    4: 'circle',
    a: 'arrow',
    5: 'arrow',
    l: 'line',
    6: 'line',
    p: 'freehand',
    7: 'freehand',
    t: 'text',
    8: 'text',
    9: 'image',
    e: 'eraser',
    0: 'eraser',
    i: 'icon',
    f: 'frame',
    k: 'laser',
    d: 'draw-shape',
    b: 'paint-bucket',
    s: 'lasso',
    w: 'web-embed',
};

// Mirror of TOOLS used inside this module's function bodies. Local copy
// avoids the same module-init cycle while still letting callers compare
// engine state against named constants instead of magic strings.
const TOOLS = {
    SELECT: 'select',
    PAN: 'pan',
    RECTANGLE: 'rectangle',
    CIRCLE: 'circle',
    LINE: 'line',
    ARROW: 'arrow',
    FREEHAND: 'freehand',
    TEXT: 'text',
    CODE: 'code',
    ERASER: 'eraser',
    LASER: 'laser',
    IMAGE: 'image',
    FRAME: 'frame',
    ICON: 'icon',
    DRAW_SHAPE: 'draw-shape',
    PAINT_BUCKET: 'paint-bucket',
    LASSO: 'lasso',
    WEB_EMBED: 'web-embed',
};

/**
 * True when the event target is a field where the browser owns the keyboard:
 * the native undo stack must win over the canvas history there.
 */
const NON_TEXT_INPUT_TYPES = new Set([
    'button', 'checkbox', 'color', 'file', 'hidden', 'image',
    'radio', 'range', 'reset', 'submit',
]);

const CONTROL_SELECTOR = 'button, a[href], summary, [role="button"], [role="menuitem"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="option"]';

// The control that got focus from a mouse or touch press, if any. The browser's
// `:focus-visible` cannot tell: Chrome turns it on at the next key press.
let pointerControl = null;

const controlOf = (target) => (typeof target?.closest === 'function' ? target.closest(CONTROL_SELECTOR) : null);

/** Track how controls get focus. Returns a cleanup function. */
export function trackPointerFocus() {
    const onPointerDown = (e) => { pointerControl = controlOf(e.target); };
    const onKeyDown = (e) => { if (e.key === 'Tab') pointerControl = null; };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
        pointerControl = null;
    };
}

/**
 * True when Space should activate the focused control. A toolbar button that
 * was only clicked does not count, so holding Space still pans after picking
 * a tool.
 */
export function isKeyboardFocusedControl(target) {
    const control = controlOf(target);
    return !!control && control !== pointerControl;
}

export function isTypingTarget(target) {
    if (!target) return false;
    const tag = (target.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') {
        // Only text-entry inputs own native undo. Sliders, checkboxes and
        // colour pickers must leave canvas shortcuts available.
        return !NON_TEXT_INPUT_TYPES.has((target.type || 'text').toLowerCase());
    }
    if (target.isContentEditable) return true;
    return false;
}

let modalOpenChecker = null;

/**
 * Internal bridge used by the React layer so engine shortcuts defer to
 * active React UI modals without pulling React or Zustand into core code.
 */
export function registerModalOpenChecker(fn) {
    modalOpenChecker = typeof fn === 'function' ? fn : null;
}

export function isBlockingModalOpen() {
    if (typeof modalOpenChecker === 'function' && modalOpenChecker()) return true;
    if (typeof document !== 'undefined' && document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')) {
        return true;
    }
    return false;
}

/**
 * Install engine-local keyboard shortcuts on `document`.
 *
 * @param {object} engine - The SketchEngine instance (must have `setActiveTool`).
 * @param {object} [options]
 * @param {function} [options.onToast] - (message, { tone }) => void; called
 *        for group/ungroup confirmations. No-op by default.
 * @param {function} [options.skipWhen] - (event) => boolean; return true to
 *        skip shortcut handling for an event. Use to defer to your own
 *        editor overlays. Default skips inputs/contenteditable only.
 * @param {function} [options.setActiveTool] - (tool) => void; override how
 *        tool switching is dispatched. Useful when the consumer has its
 *        own state store driving the engine — calling this keeps the UI
 *        in sync without polling. Defaults to engine.setActiveTool.
 * @returns {function} uninstall function
 */
export function installEngineShortcuts(engine, options = {}) {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
        return () => { };
    }

    const onToast = typeof options.onToast === 'function' ? options.onToast : () => { };
    const skipWhen = typeof options.skipWhen === 'function' ? options.skipWhen : null;
    const customSetTool = typeof options.setActiveTool === 'function' ? options.setActiveTool : null;

    function setTool(tool) {
        if (customSetTool) { customSetTool(tool); return; }
        if (engine?.setActiveTool) engine.setActiveTool(tool);
    }

    function getActiveTool() {
        return engine?.activeTool || engine?.getActiveTool?.() || null;
    }

    function handleKeyDown(e) {
        const key = (e.key || '').toLowerCase();

        // Always check ctrl/cmd shortcuts first — they should fire even when
        // selection is empty, but skip when the user is typing.
        const isMod = e.ctrlKey || e.metaKey;

        // Own the standard browser zoom keys while the canvas engine is
        // active. This keeps the surrounding page at 100% and zooms the
        // infinite canvas from its center instead. Handle both the main
        // keyboard and numpad variants, across Ctrl and Cmd platforms.
        if (isMod) {
            const zoomDirection = (key === '+' || key === '=' || e.code === 'NumpadAdd')
                ? 1
                : (key === '-' || e.code === 'NumpadSubtract')
                    ? -1
                    : 0;
            if (zoomDirection !== 0) {
                if (!e.defaultPrevented) {
                    e.preventDefault();
                    if (typeof window.zoomFromCenter === 'function') {
                        window.zoomFromCenter(zoomDirection);
                    }
                }
                return;
            }
            if (key === '0' || e.code === 'Numpad0') {
                if (!e.defaultPrevented) {
                    e.preventDefault();
                    if (typeof window.zoomReset === 'function') window.zoomReset();
                }
                return;
            }
        }

        if (isTypingTarget(e.target)) return;
        if (document.querySelector('.text-edit-overlay:not(.hidden)')) return;
        if (isBlockingModalOpen()) return;
        if (skipWhen && skipWhen(e)) return;

        if (isMod) {
            if (key === 'a' && !e.shiftKey) {
                e.preventDefault();
                setTool(TOOLS.SELECT);
                if (window.multiSelection && Array.isArray(window.shapes)) {
                    window.multiSelection.clearSelection();
                    window.shapes.forEach((shape) => window.multiSelection.addShape(shape));
                }
                return;
            }
            if (key === 'g' && !e.shiftKey) {
                e.preventDefault();
                const grouped = window.__canvasCommands?.groupSelection();
                if (grouped) onToast(`Grouped ${grouped} shapes`, { tone: 'success' });
                return;
            }
            if (key === 'g' && e.shiftKey) {
                e.preventDefault();
                const ungrouped = window.__canvasCommands?.ungroupSelection();
                if (ungrouped) onToast(`Ungrouped ${ungrouped} shapes`, { tone: 'success' });
                return;
            }
            if (key === 'x' && !e.shiftKey && !e.altKey) {
                if (window.cutSelected?.()) e.preventDefault();
                return;
            }
            // Ctrl+D = duplicate with a small offset (also blocks the bookmark dialog).
            if (key === 'd' && !e.shiftKey && !e.altKey) {
                e.preventDefault();
                if (typeof window.duplicateSelected === 'function') window.duplicateSelected();
                return;
            }
            const layerAction = layerActionForShortcut(e);
            if (layerAction) {
                e.preventDefault();
                applyLayerAction(layerAction, window);
                return;
            }
            // Ctrl+Alt+C / Ctrl+Alt+V = copy / paste styles.
            if (e.altKey && e.code === 'KeyC') { e.preventDefault(); copyStyles(window); return; }
            if (e.altKey && e.code === 'KeyV') { e.preventDefault(); pasteStyles(window); return; }
            return; // Other Ctrl combos are app-level; let the consumer handle them.
        }

        // Shift+1 = Fit to content, Shift+2 = zoom to selection
        if (e.shiftKey && !e.altKey && (key === '1' || key === '!' || e.code === 'Digit1')) {
            e.preventDefault();
            if (typeof window.zoomFit === 'function') window.zoomFit();
            return;
        }
        if (e.shiftKey && !e.altKey && (key === '2' || key === '@' || e.code === 'Digit2')) {
            e.preventDefault();
            if (typeof window.zoomToSelection === 'function') window.zoomToSelection();
            return;
        }

        const onControl = typeof e.target?.closest === 'function'
            && e.target.closest('button, a, select, [role="menu"], [role="menuitem"], [role="tablist"], [role="tab"]');

        // Arrow keys nudge the selection (Shift = 10px).
        const nudge = !e.altKey && !onControl ? nudgeDeltaForKey(e.key, e.shiftKey) : null;
        if (nudge) {
            if (nudgeSelection(nudge.dx, nudge.dy, window)) e.preventDefault();
            return;
        }

        // Enter edits the selected shape's label / text.
        if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !onControl) {
            if (editSelectedLabel(window)) e.preventDefault();
            return;
        }

        // Delete / Backspace — remove selected shapes.
        if (e.key === 'Delete' || e.key === 'Backspace') {
            e.preventDefault();

            if (window.multiSelection?.selectedShapes?.size > 0) {
                if (typeof window.deleteSelectedShapes === 'function') {
                    window.deleteSelectedShapes();
                }
                return;
            }

            if (window.currentShape) {
                const shape = window.currentShape;
                const shapes = window.shapes;
                const isFrame = shape.shapeName === 'frame';
                const isDiagramFrame = isFrame && !!shape._diagramType;

                // Issue #24 bug #7: regular frame → orphan children +
                // snapshot for undo (mirrors deleteSelectedShapes).
                let childSnapshot = null;
                if (isFrame && !isDiagramFrame) {
                    childSnapshot = [...(shape.containedShapes || [])];
                    for (const child of childSnapshot) {
                        if (!child || child === shape) continue;
                        const el = child.group || child.element;
                        if (el) {
                            if (shape.clipGroup && el.parentNode === shape.clipGroup) {
                                shape.clipGroup.removeChild(el);
                            }
                            if (window.svg && el.parentNode !== window.svg) window.svg.appendChild(el);
                        }
                        child.parentFrame = null;
                        delete child.isBeingMovedByFrame;
                    }
                }

                let idx = -1;
                if (shapes) {
                    idx = shapes.indexOf(shape);
                    if (idx !== -1) shapes.splice(idx, 1);
                }
                if (typeof window.cleanupAttachments === 'function') {
                    window.cleanupAttachments(shape);
                }
                if (shape.parentFrame && typeof shape.parentFrame.removeShapeFromFrame === 'function') {
                    shape.parentFrame.removeShapeFromFrame(shape);
                }

                if (isFrame && !isDiagramFrame) {
                    shape.containedShapes = [];
                    if (shape.group && shape.group.parentNode) shape.group.parentNode.removeChild(shape.group);
                    if (shape.clipGroup && shape.clipGroup.parentNode) shape.clipGroup.parentNode.removeChild(shape.clipGroup);
                    if (shape.clipPath && shape.clipPath.parentNode) shape.clipPath.parentNode.removeChild(shape.clipPath);
                } else {
                    const el = shape.group || shape.element;
                    if (el && el.parentNode) el.parentNode.removeChild(el);
                }

                if (typeof window.pushDeleteAction === 'function') {
                    if (childSnapshot) window.pushDeleteAction(shape, { childSnapshot, shapeIndex: idx });
                    else window.pushDeleteAction(shape, { shapeIndex: idx });
                }
                window.currentShape = null;
                if (typeof window.disableAllSideBars === 'function') {
                    window.disableAllSideBars();
                }
            }
            return;
        }

        // Tool-switching shortcuts (no modifier).
        if (!e.shiftKey && !e.altKey) {
            const tool = SHORTCUT_MAP[key];
            if (tool) {
                e.preventDefault();
                setTool(tool);
                return;
            }

            if (e.key === 'Escape') {
                // Engine-level deselect; consumer handles modal-close ordering.
                clearSelection(window);
                if (getActiveTool() && getActiveTool() !== TOOLS.SELECT) setTool(TOOLS.SELECT);
                return;
            }
        }
    }

    // Space held = temporary pan. Releasing restores the previous tool.
    let spaceHeld = false;
    let toolBeforeSpace = null;

    function handleSpaceDown(e) {
        if (e.code !== 'Space' || spaceHeld) return;
        if (isTypingTarget(e.target) || isKeyboardFocusedControl(e.target)) return;
        if (isBlockingModalOpen()) return;
        if (skipWhen && skipWhen(e)) return;
        e.preventDefault();
        spaceHeld = true;
        window.__spacePanActive = true;
        const active = getActiveTool();
        if (active && active !== TOOLS.PAN) {
            toolBeforeSpace = active;
            setTool(TOOLS.PAN);
        }
    }

    function handleKeyUp(e) {
        if (e.code === 'Space' && spaceHeld) {
            spaceHeld = false;
            window.__spacePanActive = false;
            if (toolBeforeSpace) {
                setTool(toolBeforeSpace);
                toolBeforeSpace = null;
            }
        }
    }

    function handleWindowBlur() {
        spaceHeld = false;
        window.__spacePanActive = false;
        if (toolBeforeSpace) {
            setTool(toolBeforeSpace);
            toolBeforeSpace = null;
        }
    }

    // Block browser zoom on Ctrl+wheel — engine's ZoomPan handles real zoom.
    function handleWheel(e) {
        if (e.ctrlKey || e.metaKey) e.preventDefault();
    }

    const stopTrackingPointerFocus = trackPointerFocus();
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('keydown', handleSpaceDown);
    document.addEventListener('keyup', handleKeyUp);
    document.addEventListener('wheel', handleWheel, { passive: false });
    window.addEventListener('blur', handleWindowBlur);

    return function uninstall() {
        stopTrackingPointerFocus();
        document.removeEventListener('keydown', handleKeyDown);
        document.removeEventListener('keydown', handleSpaceDown);
        document.removeEventListener('keyup', handleKeyUp);
        document.removeEventListener('wheel', handleWheel);
        window.removeEventListener('blur', handleWindowBlur);
        window.__spacePanActive = false;
    };
}
