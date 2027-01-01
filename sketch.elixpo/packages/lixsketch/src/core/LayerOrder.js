/* eslint-disable */
/**
 * LayerOrder - Controls z-ordering of shapes on the SVG canvas.
 * Shapes are ordered by their position in window.shapes[] and their DOM order in the SVG.
 */

function getLayerElement(shape) {
    return shape.group || shape.element;
}

// A frame's background and clipped contents are separate SVG siblings.
function getClipGroup(shape, el) {
    return shape.clipGroup && shape.clipGroup.parentNode === el?.parentNode
        ? shape.clipGroup
        : null;
}

function getLayerEnd(shape) {
    const el = getLayerElement(shape);
    return getClipGroup(shape, el) || el;
}

// Preserve the order of a frame's two groups, without moving nested contents
// out of their existing parent.
function moveLayerBefore(shape, reference) {
    const el = getLayerElement(shape);
    const parent = el?.parentNode;
    if (!parent) return;
    const clipGroup = getClipGroup(shape, el);

    // insertBefore can be a no-op when the reference is the layer itself.
    // Advance past both parts of the layer before moving them together.
    while (reference && (reference === el || reference === clipGroup)) {
        reference = reference.nextSibling;
    }
    if (reference) {
        parent.insertBefore(el, reference);
        if (clipGroup) parent.insertBefore(clipGroup, reference);
    } else {
        parent.appendChild(el);
        if (clipGroup) parent.appendChild(clipGroup);
    }
}

// The global array includes shapes clipped inside frames, which are not DOM
// siblings of top-level shapes. Find the next layer at the same nesting level.
function getAdjacentLayerIndex(shapes, idx, direction) {
    const parent = getLayerElement(shapes[idx])?.parentNode;
    for (let i = idx + direction; i >= 0 && i < shapes.length; i += direction) {
        if (getLayerElement(shapes[i])?.parentNode === parent) return i;
    }
    return -1;
}

function recordLayerChange(shape, from, to, swappedWith = null) {
    if (from !== to) window.pushLayerOrderAction?.(shape, from, to, swappedWith);
}

/**
 * Undo/redo a layer change: swap the shape back with the neighbour it traded
 * places with, or else move it to `index`. Then match the DOM to `shapes`.
 */
export function applyLayerChange(shape, index, swappedWith = null) {
    const shapes = window.shapes;
    const idx = shapes ? shapes.indexOf(shape) : -1;
    if (idx < 0) return;
    const otherIdx = swappedWith ? shapes.indexOf(swappedWith) : -1;
    if (otherIdx >= 0) {
        [shapes[idx], shapes[otherIdx]] = [shapes[otherIdx], shapes[idx]];
    } else {
        shapes.splice(idx, 1);
        shapes.splice(index, 0, shape);
    }
    const nextIdx = getAdjacentLayerIndex(shapes, shapes.indexOf(shape), 1);
    moveLayerBefore(shape, nextIdx < 0 ? null : getLayerElement(shapes[nextIdx]));
}

/**
 * Move a shape one layer forward (closer to top).
 */
export function bringForward(shape) {
    const shapes = window.shapes;
    if (!shapes) return;
    const idx = shapes.indexOf(shape);
    if (idx < 0 || idx >= shapes.length - 1) return;
    const nextIdx = getAdjacentLayerIndex(shapes, idx, 1);
    if (nextIdx < 0) return;

    const nextEl = getLayerEnd(shapes[nextIdx]);
    [shapes[idx], shapes[nextIdx]] = [shapes[nextIdx], shapes[idx]];
    if (nextEl) moveLayerBefore(shape, nextEl.nextSibling);
    recordLayerChange(shape, idx, nextIdx, shapes[idx]);
}

/**
 * Move a shape one layer backward (closer to bottom).
 */
export function sendBackward(shape) {
    const shapes = window.shapes;
    if (!shapes) return;
    const idx = shapes.indexOf(shape);
    if (idx <= 0) return;
    const prevIdx = getAdjacentLayerIndex(shapes, idx, -1);
    if (prevIdx < 0) return;

    const prevEl = getLayerElement(shapes[prevIdx]);
    [shapes[idx], shapes[prevIdx]] = [shapes[prevIdx], shapes[idx]];
    if (prevEl) moveLayerBefore(shape, prevEl);
    recordLayerChange(shape, idx, prevIdx, shapes[idx]);
}

/**
 * Bring shape to the very front.
 */
export function bringToFront(shape) {
    const shapes = window.shapes;
    if (!shapes) return;
    const idx = shapes.indexOf(shape);
    if (idx < 0) return;

    shapes.splice(idx, 1);
    shapes.push(shape);
    moveLayerBefore(shape, null);
    recordLayerChange(shape, idx, shapes.length - 1);
}

/**
 * Send shape to the very back.
 */
export function sendToBack(shape) {
    const shapes = window.shapes;
    if (!shapes) return;
    const idx = shapes.indexOf(shape);
    if (idx < 0) return;

    shapes.splice(idx, 1);
    shapes.unshift(shape);

    const el = getLayerElement(shape);
    if (el?.parentNode) moveLayerBefore(shape, el.parentNode.firstChild);
    recordLayerChange(shape, idx, 0);
}

/**
 * Put a re-added shape back at its place in `shapes`: below the next shape
 * at the same nesting level, or on top when there is none.
 */
export function restoreLayerPosition(shape, shapes) {
    const nextIdx = getAdjacentLayerIndex(shapes, shapes.indexOf(shape), 1);
    if (nextIdx >= 0) moveLayerBefore(shape, getLayerElement(shapes[nextIdx]));
}

// Expose globally for React sidebar access
export function initLayerOrder() {
    window.__layerOrder = { bringForward, sendBackward, bringToFront, sendToBack };
}
