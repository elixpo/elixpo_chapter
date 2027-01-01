/* eslint-disable */

import { multiSelection } from '../core/Selection.js';
import { boundsPoints, pointInPolygon } from './lassoGeometry.js';

const MAX_POINTS = 192;
const MIN_SAMPLE_PX = 4;
let points = [];
let preview = null;
let drawing = false;

function coords(e) {
    const vb = svg.viewBox.baseVal;
    const rect = svg.getBoundingClientRect();
    return { x: vb.x + ((e.clientX - rect.left) / rect.width) * vb.width, y: vb.y + ((e.clientY - rect.top) / rect.height) * vb.height };
}

function getBox(shape) {
    try {
        return shape.group?.getBBox?.();
    } catch {
        return undefined;
    }
}

function cleanup() {
    preview?.remove(); preview = null; points = []; drawing = false;
}

export function handleLassoDown(e) {
    if (!window.isLassoToolActive) return;
    cleanup(); multiSelection.clearSelection(); drawing = true; points = [coords(e)];
    preview = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    preview.setAttribute('fill', 'rgba(139, 118, 214, .10)'); preview.setAttribute('stroke', '#a78bfa');
    preview.setAttribute('stroke-dasharray', '5 4'); preview.setAttribute('vector-effect', 'non-scaling-stroke');
    preview.style.pointerEvents = 'none'; svg.appendChild(preview);
}

export function handleLassoMove(e) {
    if (!drawing) return;
    const p = coords(e), last = points[points.length - 1];
    const min = MIN_SAMPLE_PX / (window.currentZoom || 1);
    if (Math.hypot(p.x - last.x, p.y - last.y) < min) return;
    if (points.length < MAX_POINTS) points.push(p); else points[points.length - 1] = p;
    preview?.setAttribute('d', `M ${points.map((v) => `${v.x} ${v.y}`).join(' L ')} Z`);
}

export function handleLassoUp() {
    if (!drawing) return;
    const polygon = points.slice(); cleanup();
    // Switching tools clears selection state. Do that before applying the
    // lasso result so the newly selected shapes survive the tool transition.
    window.__sketchStoreApi?.setActiveTool('select', { afterDraw: true });
    if (polygon.length >= 3 && Array.isArray(window.shapes)) {
        const selected = window.shapes.filter((shape) => boundsPoints(shape, getBox).every((p) => pointInPolygon(p, polygon)));
        const filtered = selected.filter((shape) => !shape.parentFrame || !selected.includes(shape.parentFrame));
        window.currentShape = filtered.length === 1 ? filtered[0] : null;
        // Stroke anchors live inside the rotated SVG group, so they follow the ink.
        if (window.currentShape?.shapeName === 'freehandStroke') {
            window.currentShape.selectStroke();
            return;
        }
        // Apply the batch once; addShape() rebuilds controls per item and becomes
        // unnecessarily quadratic for a large lasso selection.
        filtered.forEach((shape) => { multiSelection.selectedShapes.add(shape); shape.isSelected = true; });
        if (filtered.length) multiSelection.updateControls();
    }
}

export function cancelLasso() { cleanup(); }
window.__cancelLasso = cancelLasso;
