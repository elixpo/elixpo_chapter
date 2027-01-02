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

    if (shape.shapeName === 'freehandStroke' && Array.isArray(shape.points) && shape.points.length > 0) {
        const ox = shape._moveOffsetX || 0;
        const oy = shape._moveOffsetY || 0;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const p of shape.points) {
            minX = Math.min(minX, p[0] + ox);
            minY = Math.min(minY, p[1] + oy);
            maxX = Math.max(maxX, p[0] + ox);
            maxY = Math.max(maxY, p[1] + oy);
        }
        return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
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
 * Apply a layer action to every selected shape as one undoable step, ordered
 * so relative stacking inside the selection is preserved.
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
    const batch = typeof w.beginUndoBatch === 'function' ? w.beginUndoBatch() : null;
    for (const shape of targets) layer[action](shape);
    if (batch !== null && typeof w.endUndoBatch === 'function') w.endUndoBatch(batch, 'layer-order');
    return targets.length;
}

// ── Group / ungroup ─────────────────────────────────────────────────

function setGroupId(targets, groupId, w) {
    const changes = targets.map((shape) => ({
        shape,
        oldGroupId: shape.groupId || null,
        newGroupId: groupId,
    }));
    for (const shape of targets) shape.groupId = groupId;
    if (typeof w.pushGroupChangeAction === 'function') w.pushGroupChangeAction(changes);
    if (typeof w.multiSelection?.updateControls === 'function') w.multiSelection.updateControls();
    return targets.length;
}

/**
 * Put every shape of the multi-selection in one new group, so clicking one
 * selects them all. Returns the number of shapes grouped (0 for fewer than 2).
 */
export function groupSelection(win) {
    const w = getWin(win);
    const targets = Array.from(w.multiSelection?.selectedShapes || []);
    if (targets.length < 2) return 0;
    const groupId = `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    return setGroupId(targets, groupId, w);
}

/**
 * Dissolve every group the selection touches, including group-mates that are
 * not selected. Returns the number of shapes ungrouped.
 */
export function ungroupSelection(win) {
    const w = getWin(win);
    const selected = w.multiSelection?.selectedShapes;
    const targets = selected?.size > 0 ? Array.from(selected) : [w.currentShape].filter(Boolean);
    const groupIds = new Set(targets.map((shape) => shape.groupId).filter(Boolean));
    if (!groupIds.size || !Array.isArray(w.shapes)) return 0;
    return setGroupId(w.shapes.filter((shape) => groupIds.has(shape.groupId)), null, w);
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
        const oldLabel = { labelColor: shape.labelColor };
        shape.labelColor = style.labelColor;
        if (typeof w.pushLabelChangeAction === 'function') {
            w.pushLabelChangeAction(shape, oldLabel, { labelColor: style.labelColor });
        }
        changed = true;
    }
    const color = style.textColor || style.stroke;
    if (shape.shapeName === 'text' && color) {
        const textEl = shape.group?.querySelector?.('text');
        const oldColor = textEl?.getAttribute('fill');
        if (textEl && oldColor !== color) {
            textEl.setAttribute('fill', color);
            if (typeof w.pushOptionsChangeAction === 'function') {
                // Same action shape as the text tool's color picker.
                w.pushOptionsChangeAction(
                    { type: 'text', element: shape.group, shapeName: 'text' },
                    { color: oldColor },
                    { color },
                );
            }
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

// ── Flip geometry ───────────────────────────────────────────────────

function captureFlipState(shape, w) {
    if (typeof w.multiSelection?._captureShapeState === 'function') {
        const base = w.multiSelection._captureShapeState(shape);
        if (shape.shapeName === 'line') {
            return {
                ...base,
                startPoint: { ...shape.startPoint },
                endPoint: { ...shape.endPoint },
                controlPoint: shape.controlPoint ? { ...shape.controlPoint } : null,
                isCurved: !!shape.isCurved,
            };
        }
        if (shape.shapeName === 'arrow') {
            return {
                ...base,
                startPoint: { ...shape.startPoint },
                endPoint: { ...shape.endPoint },
                controlPoint1: shape.controlPoint1 ? { ...shape.controlPoint1 } : null,
                controlPoint2: shape.controlPoint2 ? { ...shape.controlPoint2 } : null,
                ...(typeof shape.getAttachmentState === 'function' ? { attachments: shape.getAttachmentState() } : {}),
            };
        }
        if (shape.shapeName === 'freehandStroke' && Array.isArray(shape.points)) {
            return {
                ...base,
                points: shape.points.map((p) => (Array.isArray(p) ? [...p] : p)),
                rotation: shape.rotation || 0,
            };
        }
        return base;
    }
    if (shape.shapeName === 'line' || shape.shapeName === 'arrow') {
        return {
            startPoint: { ...shape.startPoint },
            endPoint: { ...shape.endPoint },
            ...(shape.controlPoint ? { controlPoint: { ...shape.controlPoint } } : {}),
            ...(shape.controlPoint1 ? { controlPoint1: { ...shape.controlPoint1 } } : {}),
            ...(shape.controlPoint2 ? { controlPoint2: { ...shape.controlPoint2 } } : {}),
            ...(shape.shapeName === 'line' ? { isCurved: !!shape.isCurved } : {}),
            ...(shape.shapeName === 'arrow' && typeof shape.getAttachmentState === 'function'
                ? { attachments: shape.getAttachmentState() }
                : {}),
        };
    }
    if (shape.shapeName === 'freehandStroke' && Array.isArray(shape.points)) {
        return {
            x: shape.x,
            y: shape.y,
            width: shape.width,
            height: shape.height,
            rotation: shape.rotation || 0,
            points: shape.points.map((p) => (Array.isArray(p) ? [...p] : p)),
        };
    }
    return { x: shape.x, y: shape.y, width: shape.width, height: shape.height, rotation: shape.rotation || 0 };
}

function mirrorPoint(pt, axis, center) {
    if (!pt) return;
    if (axis === 'h') pt.x = 2 * center.x - pt.x;
    else pt.y = 2 * center.y - pt.y;
}

function mirrorArrowAttachment(att, axis, w) {
    if (!att?.shape) return;
    const isH = axis === 'h';
    if (isH) {
        if (att.side === 'left') att.side = 'right';
        else if (att.side === 'right') att.side = 'left';
    } else {
        if (att.side === 'top') att.side = 'bottom';
        else if (att.side === 'bottom') att.side = 'top';
    }

    if (!att.offset) return;
    if (att.side === 'perimeter' && typeof att.offset.angle === 'number') {
        att.offset.angle = isH ? Math.PI - att.offset.angle : -att.offset.angle;
        return;
    }
    const b = getCommandShapeBounds(att.shape, w);
    if (!b) return;
    if (isH && (att.side === 'top' || att.side === 'bottom') && typeof att.offset.x === 'number') {
        att.offset.x = b.width - att.offset.x;
    } else if (!isH && (att.side === 'left' || att.side === 'right') && typeof att.offset.y === 'number') {
        att.offset.y = b.height - att.offset.y;
    }
}

function flipArrowGeometry(arrow, axis, center, flippedShapes, w) {
    const startBoundToFlipped = Boolean(arrow.attachedToStart?.shape && flippedShapes.has(arrow.attachedToStart.shape));
    const endBoundToFlipped = Boolean(arrow.attachedToEnd?.shape && flippedShapes.has(arrow.attachedToEnd.shape));

    if (startBoundToFlipped) {
        mirrorArrowAttachment(arrow.attachedToStart, axis, w);
    } else if (!arrow.attachedToStart) {
        mirrorPoint(arrow.startPoint, axis, center);
    }

    if (endBoundToFlipped) {
        mirrorArrowAttachment(arrow.attachedToEnd, axis, w);
    } else if (!arrow.attachedToEnd) {
        mirrorPoint(arrow.endPoint, axis, center);
    }

    if (!(startBoundToFlipped || endBoundToFlipped) || !arrow.arrowCurved) {
        if (arrow.controlPoint1) mirrorPoint(arrow.controlPoint1, axis, center);
        if (arrow.controlPoint2) mirrorPoint(arrow.controlPoint2, axis, center);
    }

    if (typeof arrow.updateAttachments === 'function') {
        arrow.updateAttachments();
    } else if (typeof arrow.calculateAttachedPoint === 'function') {
        if (arrow.attachedToStart?.shape) arrow.startPoint = arrow.calculateAttachedPoint(arrow.attachedToStart);
        if (arrow.attachedToEnd?.shape) arrow.endPoint = arrow.calculateAttachedPoint(arrow.attachedToEnd);
    }
    if (typeof arrow.draw === 'function') arrow.draw();
    return true;
}

function flipSingleShapeGeometry(shape, axis, center, flippedShapes, w) {
    if (!shape) return false;
    const isH = axis === 'h';

    if (shape.shapeName === 'arrow') {
        return flipArrowGeometry(shape, axis, center, flippedShapes, w);
    }

    if (shape.shapeName === 'line') {
        mirrorPoint(shape.startPoint, axis, center);
        mirrorPoint(shape.endPoint, axis, center);
        if (shape.controlPoint) mirrorPoint(shape.controlPoint, axis, center);
        if (typeof shape.draw === 'function') shape.draw();
        return true;
    }

    if (shape.shapeName === 'freehandStroke' && Array.isArray(shape.points)) {
        if (typeof shape.finalizeMove === 'function') shape.finalizeMove();
        shape.points = shape.points.map((p) => {
            const nx = isH ? 2 * center.x - p[0] : p[0];
            const ny = isH ? p[1] : 2 * center.y - p[1];
            return p.length > 2 ? [nx, ny, p[2]] : [nx, ny];
        });
        if (typeof shape.rotation === 'number' && shape.rotation !== 0) {
            shape.rotation = -shape.rotation;
        }
        if (typeof shape.updateBoundingBox === 'function') shape.updateBoundingBox();
        if (typeof shape.draw === 'function') shape.draw();
        return true;
    }

    if (shape.shapeName === 'frame') {
        const b = getCommandShapeBounds(shape, w);
        if (!b) return false;
        const cx = b.x + b.width / 2;
        const cy = b.y + b.height / 2;
        const dx = isH ? (2 * center.x - cx) - cx : 0;
        const dy = isH ? 0 : (2 * center.y - cy) - cy;
        shape.x += dx;
        shape.y += dy;
        if (typeof shape.rotation === 'number' && shape.rotation !== 0) {
            shape.rotation = -shape.rotation;
        }
        for (const child of shape.containedShapes || []) {
            if (!child || child === shape) continue;
            child.isBeingMovedByFrame = true;
            flipSingleShapeGeometry(child, axis, center, flippedShapes, w);
            delete child.isBeingMovedByFrame;
        }
        if (typeof shape.draw === 'function') shape.draw();
        if (typeof shape.updateClipPath === 'function') shape.updateClipPath();
        return true;
    }

    const b = getCommandShapeBounds(shape, w);
    if (!b) return false;
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;
    const dx = isH ? (2 * center.x - cx) - cx : 0;
    const dy = isH ? 0 : (2 * center.y - cy) - cy;
    if ((dx !== 0 || dy !== 0) && typeof shape.move === 'function') {
        shape.move(dx, dy);
        if (typeof shape.finalizeMove === 'function') shape.finalizeMove();
    }
    if (typeof shape.rotation === 'number' && shape.rotation !== 0) {
        shape.rotation = -shape.rotation;
        if (typeof shape.draw === 'function') shape.draw();
    }
    return true;
}

function collectFlippedShapes(targets) {
    const flipped = new Set();
    for (const shape of targets) {
        flipped.add(shape);
        if (shape.shapeName === 'frame' && Array.isArray(shape.containedShapes)) {
            for (const child of shape.containedShapes) {
                if (child) flipped.add(child);
            }
        }
    }
    return flipped;
}

/**
 * Mirror selected shape(s) across the selection bounding-box center without
 * appending raw SVG `scale(-1, 1)` transforms (preserves labels, persistence,
 * bound arrow connections, and undo/redo). Axis: 'h' | 'horizontal' | 'v' | 'vertical'.
 */
export function flipSelection(axis, win, explicitTargets = null) {
    const normalized = axis === 'horizontal' ? 'h' : axis === 'vertical' ? 'v' : axis;
    if (normalized !== 'h' && normalized !== 'v') return 0;

    const w = getWin(win);
    const selectedTargets = getSelectionTargets(w);
    const allTargets = selectedTargets.length
        ? selectedTargets
        : (Array.isArray(explicitTargets) ? explicitTargets.filter(Boolean) : []);
    if (!allTargets.length) return 0;
    const selectedSet = new Set(allTargets);
    const targets = allTargets.filter((shape) => !(shape.parentFrame && selectedSet.has(shape.parentFrame)));

    const boundsList = targets.map((shape) => getCommandShapeBounds(shape, w)).filter(Boolean);
    if (!boundsList.length) return 0;

    const minX = Math.min(...boundsList.map((b) => b.x));
    const maxX = Math.max(...boundsList.map((b) => b.x + b.width));
    const minY = Math.min(...boundsList.map((b) => b.y));
    const maxY = Math.max(...boundsList.map((b) => b.y + b.height));
    const center = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };

    const flippedShapes = collectFlippedShapes(targets);
    const beforeStates = new Map(targets.map((shape) => [shape, captureFlipState(shape, w)]));

    // Flip non-arrow shapes first so bound arrows in the selection can swap their
    // attachment sides and recompute endpoints against final shape positions.
    const nonArrows = targets.filter((shape) => shape.shapeName !== 'arrow');
    const arrows = targets.filter((shape) => shape.shapeName === 'arrow');
    const ordered = [...nonArrows, ...arrows];

    const batch = typeof w.beginUndoBatch === 'function' ? w.beginUndoBatch() : null;
    let flipped = 0;
    for (const shape of ordered) {
        if (flipSingleShapeGeometry(shape, normalized, center, flippedShapes, w)) {
            flipped++;
        }
    }
    for (const shape of nonArrows) {
        if (typeof shape.updateAttachedArrows === 'function') shape.updateAttachedArrows();
    }
    if (typeof w.pushTransformAction === 'function') {
        for (const shape of targets) {
            w.pushTransformAction(shape, beforeStates.get(shape), captureFlipState(shape, w));
        }
    }
    if (batch !== null && typeof w.endUndoBatch === 'function') {
        w.endUndoBatch(batch, `flip-${normalized}`);
    }

    const ms = w.multiSelection;
    if (ms?.selectedShapes?.size > 0 && typeof ms.updateControls === 'function') ms.updateControls();
    return flipped;
}

/**
 * Delete a single shape consistently across keyboard shortcuts and context menus.
 * Preserves regular-frame child snapshots (including nested sub-frames), outer
 * parent-frame membership for undo/redo, diagram-frame teardown, and attachments.
 */
export function deleteSingleShape(shape, win) {
    const w = getWin(win);
    if (!shape) return false;

    const shapes = w.shapes;
    const isFrame = shape.shapeName === 'frame';
    const isDiagramFrame = isFrame && !!shape._diagramType;

    // Capture stacking order and outer frame membership before detaching.
    const idx = Array.isArray(shapes) ? shapes.indexOf(shape) : -1;
    const parentFrame = shape.parentFrame || null;
    const frameIndex = parentFrame && Array.isArray(parentFrame.containedShapes)
        ? parentFrame.containedShapes.indexOf(shape)
        : -1;

    // Issue #24 bug #7: regular (non-diagram) frames orphan children back to
    // the SVG root and keep child references in childSnapshot for undo/redo.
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
                if (w.svg && el.parentNode !== w.svg) w.svg.appendChild(el);
            }
            if (child.shapeName === 'frame' && child.clipGroup) {
                if (shape.clipGroup && child.clipGroup.parentNode === shape.clipGroup) {
                    shape.clipGroup.removeChild(child.clipGroup);
                }
                if (w.svg && child.clipGroup.parentNode !== w.svg) w.svg.appendChild(child.clipGroup);
            }
            child.parentFrame = null;
            delete child.isBeingMovedByFrame;
        }
        shape.containedShapes = [];
    }

    if (typeof w.cleanupAttachments === 'function') {
        w.cleanupAttachments(shape);
    }
    if (parentFrame && typeof parentFrame.removeShapeFromFrame === 'function') {
        parentFrame.removeShapeFromFrame(shape);
    }

    if (isFrame && !isDiagramFrame) {
        if (shape.group && shape.group.parentNode) shape.group.parentNode.removeChild(shape.group);
        if (shape.clipGroup && shape.clipGroup.parentNode) shape.clipGroup.parentNode.removeChild(shape.clipGroup);
        if (shape.clipPath && shape.clipPath.parentNode) shape.clipPath.parentNode.removeChild(shape.clipPath);
    } else if (isDiagramFrame && typeof shape.destroy === 'function') {
        shape.destroy();
    } else {
        const el = shape.group || shape.element;
        if (el && el.parentNode) el.parentNode.removeChild(el);
        if (isDiagramFrame) {
            if (shape.clipGroup && shape.clipGroup.parentNode) shape.clipGroup.parentNode.removeChild(shape.clipGroup);
            if (shape.clipPath && shape.clipPath.parentNode) shape.clipPath.parentNode.removeChild(shape.clipPath);
        }
    }

    if (Array.isArray(shapes)) {
        const currentIdx = shapes.indexOf(shape);
        if (currentIdx !== -1) shapes.splice(currentIdx, 1);
    }

    if (typeof w.pushDeleteAction === 'function') {
        w.pushDeleteAction(shape, {
            shapeIndex: idx,
            ...(childSnapshot ? { childSnapshot } : {}),
            ...(parentFrame ? { parentFrame, ...(frameIndex >= 0 ? { frameIndex } : {}) } : {}),
        });
    }

    if (w.currentShape === shape) w.currentShape = null;
    if (typeof w.disableAllSideBars === 'function') w.disableAllSideBars();
    return true;
}

export function initCanvasCommands() {
    if (typeof window === 'undefined') return;
    window.__canvasCommands = {
        getSelectionTargets: () => getSelectionTargets(window),
        nudgeSelection: (dx, dy) => nudgeSelection(dx, dy, window),
        alignSelection: (mode) => alignSelection(mode, window),
        distributeSelection: (axis) => distributeSelection(axis, window),
        applyLayerAction: (action) => applyLayerAction(action, window),
        groupSelection: () => groupSelection(window),
        ungroupSelection: () => ungroupSelection(window),
        copyStyles: () => copyStyles(window),
        pasteStyles: () => pasteStyles(window),
        hasCopiedStyles,
        editSelectedLabel: () => editSelectedLabel(window),
        clearSelection: () => clearSelection(window),
        flipSelection: (axis, targets) => flipSelection(axis, window, targets),
        setAppearance: (changes) => setSelectionAppearance(changes, window),
        getAppearance: () => getSelectionAppearance(window),
        beginAppearanceEdit: () => beginAppearanceEdit(window),
        previewAppearance: (changes) => previewAppearance(changes, window),
        commitAppearanceEdit: () => commitAppearanceEdit(window),
        deleteSingleShape: (shape) => deleteSingleShape(shape || window.currentShape, window),
        duplicate: (options) => (typeof window.duplicateSelected === 'function' ? window.duplicateSelected(options) : []),
    };
}
