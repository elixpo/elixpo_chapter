/* eslint-disable */
/**
 * Selection commands behind the Excalidraw-style keyboard shortcuts:
 * arrow-key nudge, layer order, copy/paste styles and label editing.
 *
 * Every function takes an optional `win` (defaults to the global window) so
 * the logic can be unit tested with plain objects instead of a live engine.
 */

import {
    appearanceEquals,
    applyAppearance,
    captureAppearance,
    getNextShapeOpacity,
    normalizeEdges,
    normalizeOpacity,
    setNextShapeOpacity,
    supportsEdges,
} from './ShapeAppearance.js';

const getWin = (win) => win || (typeof window !== 'undefined' ? window : {});

/** Shapes the next command acts on: the multi-selection, else the current shape. */
export function getSelectionTargets(win) {
    const w = getWin(win);
    const selected = w.multiSelection?.selectedShapes;
    if (selected && selected.size > 0) return Array.from(selected);
    const current = w.currentShape;
    return current && current.isSelected !== false ? [current] : [];
}

// ── Nudge ───────────────────────────────────────────────────────────

const NUDGE_KEYS = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1],
};

/** Arrow keys move 1px, Shift+arrow 10px (world units, like Excalidraw). */
export function nudgeDeltaForKey(key, shiftKey = false) {
    const dir = NUDGE_KEYS[key];
    if (!dir) return null;
    const step = shiftKey ? 10 : 1;
    return { dx: dir[0] * step, dy: dir[1] * step };
}

function captureState(w, shape) {
    const ms = w.multiSelection;
    if (ms && typeof ms._captureShapeState === 'function') return ms._captureShapeState(shape);
    return { x: shape.x, y: shape.y };
}

/**
 * Filter selected targets to shapes that can move independently, skipping
 * children whose parent frame is also selected (moving the frame moves them).
 */
function getMovableTargets(w) {
    const targets = getSelectionTargets(w).filter((shape) => typeof shape.move === 'function');
    if (!targets.length) return [];
    const selectedSet = new Set(targets);
    return targets.filter((shape) => !(shape.parentFrame && selectedSet.has(shape.parentFrame)));
}

/**
 * Apply per-shape `{ shape, dx, dy }` translations as one undoable batch.
 * Skips zero-delta entries so already-aligned shapes leave history clean.
 */
function applyMoves(moves, batchLabel, win) {
    const w = getWin(win);
    const nonZero = moves.filter(({ dx, dy }) => dx !== 0 || dy !== 0);
    if (!nonZero.length) return 0;

    const before = new Map(nonZero.map(({ shape }) => [shape, captureState(w, shape)]));
    const batch = typeof w.beginUndoBatch === 'function' ? w.beginUndoBatch() : null;
    for (const { shape, dx, dy } of nonZero) {
        shape.move(dx, dy);
        if (typeof shape.finalizeMove === 'function') shape.finalizeMove();
        if (typeof shape.updateAttachedArrows === 'function') shape.updateAttachedArrows();
        if (typeof w.pushTransformAction === 'function') {
            w.pushTransformAction(shape, before.get(shape), captureState(w, shape));
        }
    }
    if (batch !== null && typeof w.endUndoBatch === 'function') w.endUndoBatch(batch, batchLabel);

    const ms = w.multiSelection;
    if (ms?.selectedShapes?.size > 0 && typeof ms.updateControls === 'function') ms.updateControls();
    return nonZero.length;
}

/**
 * Move the selection by (dx, dy) as one undoable step. Children of a
 * selected frame are skipped because the frame moves them.
 * Returns the number of shapes moved.
 */
export function nudgeSelection(dx, dy, win) {
    const w = getWin(win);
    if (!dx && !dy) return 0;
    const movable = getMovableTargets(w);
    if (!movable.length) return 0;
    return applyMoves(movable.map((shape) => ({ shape, dx, dy })), 'nudge', w);
}

// ── Align & distribute ──────────────────────────────────────────────

export const ALIGN_MODES = ['left', 'center', 'right', 'top', 'middle', 'bottom'];
export const DISTRIBUTE_AXES = ['horizontal', 'vertical'];

function isValidBounds(b) {
    return Boolean(
        b &&
        Number.isFinite(b.x) &&
        Number.isFinite(b.y) &&
        Number.isFinite(b.width) &&
        Number.isFinite(b.height)
    );
}

/** Resolve world-space bounds for any shape, falling back to geometry fields when headless. */
export function getCommandShapeBounds(shape, win) {
    if (!shape) return null;
    const w = getWin(win);
    if (typeof w.multiSelection?.getShapeBounds === 'function') {
        try {
            const b = w.multiSelection.getShapeBounds(shape);
            if (isValidBounds(b)) return { x: b.x, y: b.y, width: b.width, height: b.height };
        } catch {}
    }

    if (shape.shapeName === 'circle' && Number.isFinite(shape.x) && Number.isFinite(shape.y) &&
        Number.isFinite(shape.rx) && Number.isFinite(shape.ry)) {
        return {
            x: shape.x - shape.rx,
            y: shape.y - shape.ry,
            width: shape.rx * 2,
            height: shape.ry * 2,
        };
    }

    if ((shape.shapeName === 'line' || shape.shapeName === 'arrow') &&
        shape.startPoint && shape.endPoint &&
        Number.isFinite(shape.startPoint.x) && Number.isFinite(shape.startPoint.y) &&
        Number.isFinite(shape.endPoint.x) && Number.isFinite(shape.endPoint.y)) {
        const minX = Math.min(shape.startPoint.x, shape.endPoint.x);
        const minY = Math.min(shape.startPoint.y, shape.endPoint.y);
        return {
            x: minX,
            y: minY,
            width: Math.abs(shape.endPoint.x - shape.startPoint.x),
            height: Math.abs(shape.endPoint.y - shape.startPoint.y),
        };
    }

    if (Number.isFinite(shape.x) && Number.isFinite(shape.y)) {
        const width = Number.isFinite(shape.width) ? shape.width : 0;
        const height = Number.isFinite(shape.height) ? shape.height : 0;
        return { x: shape.x, y: shape.y, width, height };
    }
    return null;
}

function unionUnitBounds(items) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const { bounds } of items) {
        minX = Math.min(minX, bounds.x);
        minY = Math.min(minY, bounds.y);
        maxX = Math.max(maxX, bounds.x + bounds.width);
        maxY = Math.max(maxY, bounds.y + bounds.height);
    }
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Group shapes by `groupId` only when the selection spans multiple groups or
 * a mix of grouped and ungrouped shapes. If every selected shape shares one
 * `groupId`, align/distribute the individual shapes within that group.
 */
function partitionAlignmentUnits(items) {
    const byGroup = new Map();
    const ungrouped = [];
    for (const item of items) {
        const gid = item.shape.groupId;
        if (gid) {
            if (!byGroup.has(gid)) byGroup.set(gid, []);
            byGroup.get(gid).push(item);
        } else {
            ungrouped.push(item);
        }
    }
    const unitCount = byGroup.size + ungrouped.length;
    if (byGroup.size > 0 && unitCount >= 2) {
        const units = [];
        const emittedGroups = new Set();
        for (const item of items) {
            const gid = item.shape.groupId;
            if (gid) {
                if (emittedGroups.has(gid)) continue;
                emittedGroups.add(gid);
                const members = byGroup.get(gid);
                units.push({ shapes: members.map((m) => m.shape), bounds: unionUnitBounds(members) });
            } else {
                units.push({ shapes: [item.shape], bounds: item.bounds });
            }
        }
        return units;
    }
    return items.map((item) => ({ shapes: [item.shape], bounds: item.bounds }));
}

function getAlignmentUnits(win) {
    const w = getWin(win);
    const items = [];
    for (const shape of getMovableTargets(w)) {
        const bounds = getCommandShapeBounds(shape, w);
        if (bounds) items.push({ shape, bounds });
    }
    return partitionAlignmentUnits(items);
}

/**
 * Align 2+ selected shapes (or groups) to a collective edge or center.
 * Mode: 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom'.
 * Returns the number of shapes moved.
 */
export function alignSelection(mode, win) {
    if (!ALIGN_MODES.includes(mode)) return 0;
    const w = getWin(win);
    const units = getAlignmentUnits(w);
    if (units.length < 2) return 0;

    const minX = Math.min(...units.map((u) => u.bounds.x));
    const maxX = Math.max(...units.map((u) => u.bounds.x + u.bounds.width));
    const minY = Math.min(...units.map((u) => u.bounds.y));
    const maxY = Math.max(...units.map((u) => u.bounds.y + u.bounds.height));
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;

    const moves = [];
    for (const unit of units) {
        const b = unit.bounds;
        let dx = 0;
        let dy = 0;
        if (mode === 'left') dx = minX - b.x;
        else if (mode === 'center') dx = centerX - (b.x + b.width / 2);
        else if (mode === 'right') dx = maxX - (b.x + b.width);
        else if (mode === 'top') dy = minY - b.y;
        else if (mode === 'middle') dy = centerY - (b.y + b.height / 2);
        else if (mode === 'bottom') dy = maxY - (b.y + b.height);

        for (const shape of unit.shapes) moves.push({ shape, dx, dy });
    }
    return applyMoves(moves, `align-${mode}`, w);
}

/**
 * Evenly distribute 3+ selected shapes (or groups) along 'horizontal' or 'vertical'
 * while keeping the outermost shapes anchored.
 * Returns the number of shapes moved.
 */
export function distributeSelection(axis, win) {
    const normalizedAxis = axis === 'x' ? 'horizontal' : axis === 'y' ? 'vertical' : axis;
    if (!DISTRIBUTE_AXES.includes(normalizedAxis)) return 0;
    const w = getWin(win);
    const units = getAlignmentUnits(w);
    if (units.length < 3) return 0;

    const isHorizontal = normalizedAxis === 'horizontal';
    const entries = units.map((unit) => {
        const start = isHorizontal ? unit.bounds.x : unit.bounds.y;
        const size = isHorizontal ? unit.bounds.width : unit.bounds.height;
        return { unit, start, size, end: start + size, center: start + size / 2 };
    });
    entries.sort((a, b) => (a.start - b.start) || (a.center - b.center));

    const first = entries[0];
    const last = entries[entries.length - 1];
    const totalSpan = last.end - first.start;
    const sumSizes = entries.reduce((acc, entry) => acc + entry.size, 0);
    const gap = (totalSpan - sumSizes) / (entries.length - 1);

    const moves = [];
    let cursor = first.start + first.size + gap;
    for (let i = 1; i < entries.length - 1; i++) {
        const entry = entries[i];
        const delta = cursor - entry.start;
        const dx = isHorizontal ? delta : 0;
        const dy = isHorizontal ? 0 : delta;
        for (const shape of entry.unit.shapes) moves.push({ shape, dx, dy });
        cursor += entry.size + gap;
    }
    return applyMoves(moves, `distribute-${normalizedAxis}`, w);
}

// ── Layer order ─────────────────────────────────────────────────────

/**
 * Excalidraw layer shortcuts:
 *   Ctrl+]        bring forward      Ctrl+Shift+]  bring to front
 *   Ctrl+[        send backward      Ctrl+Shift+[  send to back
 * Shift turns `[`/`]` into `{`/`}` on most layouts, so match `code` too.
 */
export function layerActionForShortcut(e) {
    if (!e || !(e.ctrlKey || e.metaKey) || e.altKey) return null;
    const right = e.code === 'BracketRight' || e.key === ']' || e.key === '}';
    const left = e.code === 'BracketLeft' || e.key === '[' || e.key === '{';
    if (right) return e.shiftKey ? 'bringToFront' : 'bringForward';
    if (left) return e.shiftKey ? 'sendToBack' : 'sendBackward';
    return null;
}

/**
 * Apply a layer action to every selected shape, ordered so relative
 * stacking inside the selection is preserved.
 */
export function applyLayerAction(action, win) {
    const w = getWin(win);
    const layer = w.__layerOrder;
    if (!layer || typeof layer[action] !== 'function') return 0;
    const order = Array.isArray(w.shapes) ? w.shapes : [];
    const targets = getSelectionTargets(w).filter((shape) => order.includes(shape));
    targets.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    // Moving up: handle the top-most first so shapes don't leapfrog each other.
    if (action === 'bringForward' || action === 'sendToBack') targets.reverse();
    for (const shape of targets) layer[action](shape);
    return targets.length;
}

// ── Copy / paste styles ─────────────────────────────────────────────

export const STYLE_OPTION_KEYS = [
    'stroke', 'strokeWidth', 'fill', 'fillStyle', 'strokeDasharray', 'roughness',
];

let styleClipboard = null;

/** Visual style of a shape (options subset + label/text color). */
export function extractStyle(shape) {
    if (!shape) return null;
    const style = {};
    if (shape.options) {
        for (const key of STYLE_OPTION_KEYS) {
            if (shape.options[key] !== undefined) style[key] = shape.options[key];
        }
    }
    if (shape.labelColor !== undefined) style.labelColor = shape.labelColor;
    if (shape.shapeName === 'arrow' || shape.shapeName === 'line') {
        style.startArrowhead = shape.startArrowhead || 'none';
        style.endArrowhead = shape.endArrowhead || (shape.shapeName === 'arrow' ? 'arrow' : 'none');
    }
    // Shape appearance (instance-level, see ShapeAppearance.js).
    Object.assign(style, captureAppearance(shape));
    const textEl = shape.shapeName === 'text' ? shape.group?.querySelector?.('text') : null;
    const textColor = textEl?.getAttribute?.('fill');
    if (textColor) style.textColor = textColor;
    return Object.keys(style).length ? style : null;
}

/** Apply a style captured by `extractStyle`, as an undoable options change. */
export function applyStyleToShape(shape, style, win) {
    if (!shape || !style) return false;
    const w = getWin(win);
    let changed = false;

    if (shape.options) {
        const optionChanges = {};
        for (const key of STYLE_OPTION_KEYS) {
            if (style[key] !== undefined && shape.options[key] !== style[key]) optionChanges[key] = style[key];
        }
        const isArrow = shape.shapeName === 'arrow';
        const hasHeads = isArrow || shape.shapeName === 'line';
        const headChanges = hasHeads && ((style.startArrowhead !== undefined && style.startArrowhead !== shape.startArrowhead)
            || (style.endArrowhead !== undefined && style.endArrowhead !== shape.endArrowhead));
        if (Object.keys(optionChanges).length || headChanges) {
            // Arrow snapshots carry instance state so undo restores the heads.
            const snapshot = () => (isArrow
                ? {
                    ...shape.options,
                    arrowOutlineStyle: shape.arrowOutlineStyle,
                    startArrowhead: shape.startArrowhead,
                    endArrowhead: shape.endArrowhead,
                    arrowCurved: shape.arrowCurved,
                    arrowCurveAmount: shape.arrowCurveAmount,
                }
                : hasHeads
                    ? { ...shape.options, startArrowhead: shape.startArrowhead, endArrowhead: shape.endArrowhead }
                    : { ...shape.options });
            const oldOptions = snapshot();
            shape.options = { ...shape.options, ...optionChanges };
            if (headChanges) {
                if (style.startArrowhead !== undefined) shape.startArrowhead = style.startArrowhead;
                if (style.endArrowhead !== undefined) shape.endArrowhead = style.endArrowhead;
            }
            if (typeof w.pushOptionsChangeAction === 'function') {
                w.pushOptionsChangeAction(shape, oldOptions, snapshot());
            }
            changed = true;
        }
    }
    if (style.labelColor !== undefined && shape.labelColor !== undefined && shape.labelColor !== style.labelColor) {
        shape.labelColor = style.labelColor;
        changed = true;
    }
    const color = style.textColor || style.stroke;
    if (shape.shapeName === 'text' && color) {
        const textEl = shape.group?.querySelector?.('text');
        if (textEl && textEl.getAttribute('fill') !== color) {
            textEl.setAttribute('fill', color);
            changed = true;
        }
    }
    if (changed && typeof shape.draw === 'function') shape.draw();
    if (applyAppearanceChange(shape, style, w)) changed = true;
    return changed;
}

// ── Opacity / edges ─────────────────────────────────────────────────

/**
 * Apply opacity and/or edges to one shape with its own undo step. Edges
 * only apply to shapes that support them. Returns true when it changed.
 */
export function applyAppearanceChange(shape, changes, win) {
    if (!shape || !changes) return false;
    const w = getWin(win);
    const patch = {};
    if (changes.opacity !== undefined) patch.opacity = normalizeOpacity(changes.opacity);
    if (changes.edges !== undefined && supportsEdges(shape)) patch.edges = normalizeEdges(changes.edges);
    if (!Object.keys(patch).length) return false;
    const before = captureAppearance(shape);
    if (appearanceEquals(before, { ...before, ...patch })) return false;
    applyAppearance(shape, patch);
    if (typeof w.pushAppearanceChangeAction === 'function') {
        w.pushAppearanceChangeAction(shape, before, captureAppearance(shape));
    }
    if (supportsEdges(shape) && patch.edges !== undefined && typeof shape.updateAttachedArrows === 'function') {
        shape.updateAttachedArrows();
    }
    return true;
}

/**
 * Properties panel: set opacity / edges on every selected shape as one
 * undo step. Opacity also becomes the default for the next drawn shape.
 * Returns the number of shapes changed.
 */
export function setSelectionAppearance(changes, win) {
    const w = getWin(win);
    if (changes?.opacity !== undefined) setNextShapeOpacity(changes.opacity);
    const targets = getSelectionTargets(w);
    const batch = typeof w.beginUndoBatch === 'function' ? w.beginUndoBatch() : null;
    let count = 0;
    for (const shape of targets) if (applyAppearanceChange(shape, changes, w)) count++;
    if (batch !== null && typeof w.endUndoBatch === 'function') w.endUndoBatch(batch, 'appearance');
    const ms = w.multiSelection;
    if (count && ms?.selectedShapes?.size > 0 && typeof ms.updateControls === 'function') ms.updateControls();
    return count;
}

// Slider drags preview live and commit one undo step on release.
let appearanceEdit = null;

/** Start a live edit (e.g. opacity slider pointerdown): snapshot the selection. */
export function beginAppearanceEdit(win) {
    const targets = getSelectionTargets(win);
    appearanceEdit = targets.map((shape) => [shape, captureAppearance(shape)]);
    return appearanceEdit.length;
}

/** Apply without recording undo; starts an edit if none is running. */
export function previewAppearance(changes, win) {
    if (!appearanceEdit) beginAppearanceEdit(win);
    if (changes?.opacity !== undefined) setNextShapeOpacity(changes.opacity);
    for (const [shape] of appearanceEdit) {
        const patch = {};
        if (changes.opacity !== undefined) patch.opacity = normalizeOpacity(changes.opacity);
        if (changes.edges !== undefined && supportsEdges(shape)) patch.edges = normalizeEdges(changes.edges);
        if (Object.keys(patch).length) applyAppearance(shape, patch);
    }
    return appearanceEdit.length;
}

/** Finish a live edit: one undo batch covering every changed shape. */
export function commitAppearanceEdit(win) {
    if (!appearanceEdit) return 0;
    const w = getWin(win);
    const edit = appearanceEdit;
    appearanceEdit = null;
    const batch = typeof w.beginUndoBatch === 'function' ? w.beginUndoBatch() : null;
    let count = 0;
    for (const [shape, before] of edit) {
        const after = captureAppearance(shape);
        if (appearanceEquals(before, after)) continue;
        count++;
        if (typeof w.pushAppearanceChangeAction === 'function') w.pushAppearanceChangeAction(shape, before, after);
    }
    if (batch !== null && typeof w.endUndoBatch === 'function') w.endUndoBatch(batch, 'appearance');
    return count;
}

/** Appearance shown in the panel: the first selected shape, else defaults. */
export function getSelectionAppearance(win) {
    const [first] = getSelectionTargets(win);
    if (!first) return { opacity: getNextShapeOpacity(), edges: undefined };
    return { edges: undefined, ...captureAppearance(first) };
}

export function copyStyles(win) {
    const [first] = getSelectionTargets(win);
    const style = extractStyle(first);
    if (!style) return false;
    styleClipboard = style;
    return true;
}

export function pasteStyles(win) {
    if (!styleClipboard) return 0;
    const w = getWin(win);
    const targets = getSelectionTargets(w);
    const batch = typeof w.beginUndoBatch === 'function' ? w.beginUndoBatch() : null;
    let count = 0;
    for (const shape of targets) if (applyStyleToShape(shape, styleClipboard, w)) count++;
    if (batch !== null && typeof w.endUndoBatch === 'function') w.endUndoBatch(batch, 'paste-styles');
    return count;
}

export function hasCopiedStyles() {
    return styleClipboard !== null;
}

export function resetStyleClipboard() {
    styleClipboard = null;
}

// ── Labels ──────────────────────────────────────────────────────────

/**
 * Enter on a single selected shape edits it: shapes with an embedded
 * label open the label editor, text shapes enter text edit mode.
 */
export function editSelectedLabel(win) {
    const w = getWin(win);
    const targets = getSelectionTargets(w);
    if (targets.length !== 1) return false;
    const shape = targets[0];
    if (typeof shape.startLabelEdit === 'function') {
        shape.startLabelEdit();
        return true;
    }
    if (shape.shapeName === 'text' && shape.group && typeof w.__enterTextEditMode === 'function') {
        w.__enterTextEditMode(shape.group);
        return true;
    }
    return false;
}

/** Esc: drop the multi-selection and the single selected shape. */
export function clearSelection(win) {
    const w = getWin(win);
    const ms = w.multiSelection;
    if (ms?.selectedShapes?.size > 0 && typeof ms.clearSelection === 'function') ms.clearSelection();
    const current = w.currentShape;
    if (current) {
        if (current.shapeName === 'text' && typeof w.__deselectTextElement === 'function') w.__deselectTextElement();
        else if (typeof current.removeSelection === 'function') current.removeSelection();
        w.currentShape = null;
    }
    if (typeof w.disableAllSideBars === 'function') w.disableAllSideBars();
}

export function initCanvasCommands() {
    if (typeof window === 'undefined') return;
    window.__canvasCommands = {
        getSelectionTargets: () => getSelectionTargets(window),
        nudgeSelection: (dx, dy) => nudgeSelection(dx, dy, window),
        alignSelection: (mode) => alignSelection(mode, window),
        distributeSelection: (axis) => distributeSelection(axis, window),
        applyLayerAction: (action) => applyLayerAction(action, window),
        copyStyles: () => copyStyles(window),
        pasteStyles: () => pasteStyles(window),
        hasCopiedStyles,
        editSelectedLabel: () => editSelectedLabel(window),
        clearSelection: () => clearSelection(window),
        setAppearance: (changes) => setSelectionAppearance(changes, window),
        getAppearance: () => getSelectionAppearance(window),
        beginAppearanceEdit: () => beginAppearanceEdit(window),
        previewAppearance: (changes) => previewAppearance(changes, window),
        commitAppearanceEdit: () => commitAppearanceEdit(window),
        duplicate: (options) => (typeof window.duplicateSelected === 'function' ? window.duplicateSelected(options) : []),
    };
}
