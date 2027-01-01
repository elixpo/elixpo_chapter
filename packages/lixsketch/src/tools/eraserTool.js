/* eslint-disable */
// Eraser tool - extracted from eraserTool.js
// Depends on globals: svg, isEraserToolActive
import { createEraserTrail, updateEraserTrail, fadeOutEraserTrail, forceCleanupEraserTrail, getIsErasing, setIsErasing, getTargetedElements } from '../core/EraserTrail.js';
import { multiSelection } from '../core/Selection.js';

function getEraserCursorSVG() {
  const isLight = document.documentElement.dataset.canvasTheme === 'light' || document.body?.classList.contains('theme-light');
  const fill = isLight ? '#31283f' : '#f5effb';
  const stroke = isLight ? '#ffffff' : '#31283f';
  return `data:image/svg+xml;base64,${btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><circle cx="10" cy="10" r="7" fill="${fill}" stroke="${stroke}" stroke-width="2"/></svg>`)}`;
}

// Expose force cleanup on window so SketchEngine can call it on tool switch
window.forceCleanupEraserTrail = forceCleanupEraserTrail;

// Walk up from any element to the shape it belongs to. Shapes inside a frame
// are nested in the frame's clip group, so a direct child of svg is not enough.
function findShapeElement(element) {
    let current = element;
    while (current && current !== svg) {
        const node = current;
        if (window.shapes?.some(s => (s.group || s.element) === node)) return node;
        current = current.parentNode;
    }
    return null;
}

// --- Function to highlight elements under the eraser ---
function handleElementHighlight(clientX, clientY) {
  if (!getIsErasing()) return;
  const targetedElements = getTargetedElements();

  const element = document.elementFromPoint(clientX, clientY);
  if (!element || element === svg) return;

  const elementToHighlight = findShapeElement(element);

  // Skip the eraser trail paths and any pointer-events:none elements
  if (!elementToHighlight) return;
  if (elementToHighlight.style.pointerEvents === 'none') return;

  if (!targetedElements.has(elementToHighlight)) {
      targetedElements.add(elementToHighlight);
      elementToHighlight.setAttribute("data-original-opacity", elementToHighlight.style.opacity || "1");
      elementToHighlight.dataset.storedOpacity = elementToHighlight.getAttribute("data-original-opacity");
      elementToHighlight.style.opacity = "0.3";
  }
}

function removeHighlight() {
  const targetedElements = getTargetedElements();
  targetedElements.forEach(element => {
      element.style.opacity = element.getAttribute("data-original-opacity") || "1";
  });
  targetedElements.clear();
}

function removeTargetedElements() {
    const erased = Array.from(getTargetedElements());
    if (erased.length === 0) return;

    // Restore the opacity first so undo brings the shapes back fully visible.
    removeHighlight();

    // Same path as the Delete key: undo, frames and attached arrows included.
    multiSelection.clearSelection();
    window.shapes
        .filter(s => erased.includes(s.group || s.element))
        .forEach(s => multiSelection.selectedShapes.add(s));
    window.deleteSelectedShapes({ confirmReset: false });
}

// --- Event Listeners ---
svg.addEventListener("pointerdown", (e) => {
  if (isEraserToolActive) {
    setIsErasing(true);
    createEraserTrail(e.clientX, e.clientY);
    handleElementHighlight(e.clientX, e.clientY);
  }
});

svg.addEventListener("pointermove", (e) => {
  if (isEraserToolActive) {
      svg.style.cursor = `url(${getEraserCursorSVG()}) 10 10, auto`;
  }
  if (!getIsErasing()) return;
  const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
  events.forEach((point) => updateEraserTrail(point.clientX, point.clientY));
  handleElementHighlight(e.clientX, e.clientY);
});

svg.addEventListener("pointerup", () => {
  if (!getIsErasing()) return;
  setIsErasing(false);
  removeTargetedElements();
  fadeOutEraserTrail();
  svg.style.cursor = "default";
});

svg.addEventListener("pointerleave", (e) => {
  if (!getIsErasing()) return;
  setIsErasing(false);
  removeTargetedElements();
  fadeOutEraserTrail();
  svg.style.cursor = "default";
});
