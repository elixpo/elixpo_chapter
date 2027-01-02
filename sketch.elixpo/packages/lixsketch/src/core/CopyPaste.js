/* eslint-disable */
// Centralized Copy/Paste system for ALL shape types
// Supports single and multi-selection copy/paste
// Pastes at mouse pointer position with offset to prevent stacking

import { parseSafeSvgFragment, sanitizeSvgTree } from './SafeMarkup.js';
import { beginUndoBatch, endUndoBatch, pushCreateAction } from './UndoRedo.js';
import { Rectangle } from '../shapes/Rectangle.js';
import { Circle } from '../shapes/Circle.js';
import { Line } from '../shapes/Line.js';
import { Arrow } from '../shapes/Arrow.js';
import { FreehandStroke } from '../shapes/FreehandStroke.js';
import { Frame } from '../shapes/Frame.js';
import { TextShape } from '../shapes/TextShape.js';
import { writeGroupPlacement } from '../shapes/groupPlacement.js';
import { CodeShape } from '../shapes/CodeShape.js';
import { ImageShape } from '../shapes/ImageShape.js';
import { isAllowedImage, isAllowedImageDataUrl } from '../utils/allowedImageTypes.js';
import { compressImage } from '../utils/imageCompressor.js';
import { IconShape } from '../shapes/IconShape.js';
import { applyContainerLabel, serializeContainerLabel } from './ShapeLabelState.js';
import { applySerializedAppearance, serializeAppearance } from './ShapeAppearance.js';
import { readArrowheads, readLineArrowheads, serializeLineArrowheads } from './ArrowHeads.js';
import { setArrowBinding, shapeOptions } from './SceneSerializer.js';

// Clipboard storage
let clipboard = null; // { shapes: [...clonedData], centerX, centerY }
let pasteCount = 0;   // Increments per paste to offset repeated pastes

// Last known mouse position in SVG coordinates
let lastMouseSVG = { x: 0, y: 0 };

function getSVGElement() {
    return document.getElementById('freehand-canvas');
}

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

function parseSVGGroup(markup) {
    // Clipboard data can come from another site. Parse it in an inert XML
    // document and sanitize it; never via innerHTML on a live element,
    // where an <img onerror> would fire during the parse.
    const group = parseSafeSvgFragment(markup, 'g');
    if (!group) return null;
    const svgEl = getSVGElement();
    const doc = svgEl?.ownerDocument || document;
    return doc.importNode(group, true);
}

function getSVGCoordsFromMouse(e) {
    const svgEl = getSVGElement();
    if (!svgEl) return { x: 0, y: 0 };
    const viewBox = svgEl.viewBox.baseVal;
    const rect = svgEl.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;
    const svgX = viewBox.x + (mouseX / rect.width) * viewBox.width;
    const svgY = viewBox.y + (mouseY / rect.height) * viewBox.height;
    return { x: svgX, y: svgY };
}

function cloneOptions(options) {
    return options ? JSON.parse(JSON.stringify(options)) : {};
}

function createCopyContext(roots = []) {
    const idByShape = new WeakMap();
    let nextId = 1;
    const registerTree = (shape, visited = new Set()) => {
        if (!shape || visited.has(shape)) return;
        visited.add(shape);
        if (!idByShape.has(shape)) {
            idByShape.set(shape, `copy-${nextId++}`);
        }
        if (shape.shapeName === 'frame' && Array.isArray(shape.containedShapes)) {
            for (const child of shape.containedShapes) {
                registerTree(child, visited);
            }
        }
    };
    for (const root of roots) {
        registerTree(root);
    }
    return { idByShape };
}

function serializeCopyBinding(attachment, legacyRef, context) {
    const target = attachment?.shape || legacyRef;
    if (!target || !context?.idByShape) return null;
    const copyId = context.idByShape.get(target);
    if (!copyId) return null;
    return {
        copyId,
        side: attachment?.side ?? null,
        offset: attachment?.offset ? { ...attachment.offset } : null,
    };
}

// ============================================================
// SERIALIZE: Extract copyable data from a shape
// ============================================================
export function serializeShape(shape, visited = new Set(), context = null) {
    const copyContext = context || createCopyContext([shape]);
    const data = serializeShapeGeometry(shape, visited, copyContext);
    if (!data) return null;
    const copyId = copyContext.idByShape.get(shape);
    if (copyId) data.copyId = copyId;
    // Opacity / edges ride along with every shape (defaults omitted).
    return { ...data, groupId: shape.groupId || null, ...serializeAppearance(shape) };
}

function serializeShapeGeometry(shape, visited, context) {
    if (!shape || visited.has(shape)) return null;
    visited.add(shape);
    switch (shape.shapeName) {
        case 'rectangle':
            return {
                type: 'rectangle',
                x: shape.x,
                y: shape.y,
                width: shape.width,
                height: shape.height,
                ...serializeContainerLabel(shape),
                rotation: shape.rotation,
                options: shapeOptions(shape)
            };

        case 'circle':
            return {
                type: 'circle',
                x: shape.x,
                y: shape.y,
                rx: shape.rx,
                ry: shape.ry,
                ...serializeContainerLabel(shape),
                rotation: shape.rotation,
                options: shapeOptions(shape)
            };

        case 'line':
            return {
                type: 'line',
                startPoint: { x: shape.startPoint.x, y: shape.startPoint.y },
                endPoint: { x: shape.endPoint.x, y: shape.endPoint.y },
                controlPoint: shape.controlPoint ? { x: shape.controlPoint.x, y: shape.controlPoint.y } : null,
                isCurved: shape.isCurved || false,
                options: shapeOptions(shape),
                ...serializeLineArrowheads(shape),
            };

        case 'arrow': {
            const data = {
                type: 'arrow',
                startPoint: { x: shape.startPoint.x, y: shape.startPoint.y },
                endPoint: { x: shape.endPoint.x, y: shape.endPoint.y },
                controlPoint1: shape.controlPoint1 ? { x: shape.controlPoint1.x, y: shape.controlPoint1.y } : null,
                controlPoint2: shape.controlPoint2 ? { x: shape.controlPoint2.x, y: shape.controlPoint2.y } : null,
                options: shapeOptions(shape),
                arrowOutlineStyle: shape.arrowOutlineStyle,
                startArrowhead: shape.startArrowhead || 'none',
                endArrowhead: shape.endArrowhead || 'arrow',
                arrowCurved: shape.arrowCurved,
                arrowCurveAmount: shape.arrowCurveAmount
            };
            const startBinding = serializeCopyBinding(shape.attachedToStart, shape.startAttachment, context);
            const endBinding = serializeCopyBinding(shape.attachedToEnd, shape.endAttachment, context);
            if (startBinding) data.startBinding = startBinding;
            if (endBinding) data.endBinding = endBinding;
            return data;
        }

        case 'freehandStroke':
            return {
                type: 'freehandStroke',
                points: JSON.parse(JSON.stringify(shape.points)),
                rotation: shape.rotation,
                options: cloneOptions(shape.options)
            };

        case 'frame':
            return {
                type: 'frame',
                x: shape.x,
                y: shape.y,
                width: shape.width,
                height: shape.height,
                rotation: shape.rotation,
                frameName: shape.frameName,
                frameType: shape._frameType || null,
                webEmbedURL: shape._webEmbedURL || null,
                imageURL: shape._frameImageURL || null,
                imageFit: shape._frameImageFit || 'cover',
                diagramType: shape._diagramType || null,
                fillStyle: shape.fillStyle,
                fillColor: shape.fillColor,
                gridSize: shape.gridSize,
                gridColor: shape.gridColor,
                options: cloneOptions(shape.options),
                children: (shape.containedShapes || [])
                    .map(child => serializeShape(child, visited, context))
                    .filter(Boolean),
            };

        case 'text': {
            const group = shape.group;
            const textEl = group.querySelector('text');
            return {
                type: 'text',
                x: shape.x,
                y: shape.y,
                rotation: shape.rotation,
                groupHTML: group.cloneNode(true).outerHTML
            };
        }

        case 'code': {
            const group = shape.group;
            return {
                type: 'code',
                x: shape.x,
                y: shape.y,
                rotation: shape.rotation,
                groupHTML: group.cloneNode(true).outerHTML
            };
        }

        case 'image': {
            const el = shape.element;
            return {
                type: 'image',
                x: shape.x,
                y: shape.y,
                width: shape.width,
                height: shape.height,
                rotation: shape.rotation,
                href: el.getAttribute('href') || el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '',
                storageProvider: el.getAttribute('data-storage-provider') || null,
                storageCloudName: el.getAttribute('data-storage-cloud-name') || null,
                aiGenerated: el.getAttribute('data-ai-generated') === 'true',
                aiModel: el.getAttribute('data-ai-model') || null,
                frameType: shape._frameType || null,
                graphData: shape._frameType === 'graph' && shape._graphData
                    ? cloneOptions(shape._graphData)
                    : null
            };
        }

        case 'icon': {
            const el = shape.element;
            return {
                type: 'icon',
                x: shape.x,
                y: shape.y,
                width: shape.width,
                height: shape.height,
                rotation: shape.rotation,
                elementHTML: el.cloneNode(true).outerHTML,
                viewboxWidth: parseFloat(el.getAttribute('data-viewbox-width')) || 24,
                viewboxHeight: parseFloat(el.getAttribute('data-viewbox-height')) || 24
            };
        }

        default:
            console.warn('Copy not supported for shape type:', shape.shapeName);
            return null;
    }
}

export function getCopyRoots(selectedShapes) {
    const selectedSet = new Set(selectedShapes);
    return selectedShapes.filter(shape => {
        let parent = shape?.parentFrame;
        while (parent) {
            if (selectedSet.has(parent)) return false;
            parent = parent.parentFrame;
        }
        return true;
    });
}

// ============================================================
// Get bounding center of a serialized shape
// ============================================================
function getShapeCenter(data) {
    switch (data.type) {
        case 'rectangle':
        case 'frame':
            return { x: data.x + data.width / 2, y: data.y + data.height / 2 };
        case 'circle':
            return { x: data.x, y: data.y };
        case 'line':
            return {
                x: (data.startPoint.x + data.endPoint.x) / 2,
                y: (data.startPoint.y + data.endPoint.y) / 2
            };
        case 'arrow':
            return {
                x: (data.startPoint.x + data.endPoint.x) / 2,
                y: (data.startPoint.y + data.endPoint.y) / 2
            };
        case 'freehandStroke': {
            if (!data.points.length) return { x: 0, y: 0 };
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            data.points.forEach(p => {
                if (p[0] < minX) minX = p[0];
                if (p[1] < minY) minY = p[1];
                if (p[0] > maxX) maxX = p[0];
                if (p[1] > maxY) maxY = p[1];
            });
            return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
        }
        case 'text':
        case 'code':
            return { x: data.x, y: data.y };
        case 'image':
        case 'icon':
            return { x: data.x + data.width / 2, y: data.y + data.height / 2 };
        default:
            return { x: 0, y: 0 };
    }
}

// ============================================================
// DESERIALIZE: Create a new shape from copied data at offset
// ============================================================
function createShapeFromData(data, offsetX, offsetY) {
    const shape = createShapeGeometryFromData(data, offsetX, offsetY);
    if (shape) applySerializedAppearance(shape, data);
    return shape;
}

function createShapeGeometryFromData(data, offsetX, offsetY) {
    const svgEl = getSVGElement();
    if (!svgEl) return null;

    switch (data.type) {
        case 'rectangle': {
            const newRect = new Rectangle(
                data.x + offsetX,
                data.y + offsetY,
                data.width,
                data.height,
                cloneOptions(data.options)
            );
            applyContainerLabel(newRect, data);
            newRect.rotation = data.rotation;
            newRect.draw();
            return newRect;
        }

        case 'circle': {
            const newCircle = new Circle(
                data.x + offsetX,
                data.y + offsetY,
                data.rx,
                data.ry,
                cloneOptions(data.options)
            );
            applyContainerLabel(newCircle, data);
            newCircle.rotation = data.rotation;
            newCircle.draw();
            return newCircle;
        }

        case 'line': {
            const newLine = new Line(
                { x: data.startPoint.x + offsetX, y: data.startPoint.y + offsetY },
                { x: data.endPoint.x + offsetX, y: data.endPoint.y + offsetY },
                { ...cloneOptions(data.options), ...readLineArrowheads(data) }
            );
            if (data.isCurved && data.controlPoint) {
                newLine.isCurved = true;
                newLine.controlPoint = { x: data.controlPoint.x + offsetX, y: data.controlPoint.y + offsetY };
            }
            newLine.draw();
            return newLine;
        }

        case 'arrow': {
            const opts = {
                ...cloneOptions(data.options),
                arrowOutlineStyle: data.arrowOutlineStyle,
                ...readArrowheads(data),
                arrowCurved: data.arrowCurved,
                arrowCurveAmount: data.arrowCurveAmount,
                controlPoint1: data.controlPoint1 ? { x: data.controlPoint1.x + offsetX, y: data.controlPoint1.y + offsetY } : null,
                controlPoint2: data.controlPoint2 ? { x: data.controlPoint2.x + offsetX, y: data.controlPoint2.y + offsetY } : null
            };
            const newArrow = new Arrow(
                { x: data.startPoint.x + offsetX, y: data.startPoint.y + offsetY },
                { x: data.endPoint.x + offsetX, y: data.endPoint.y + offsetY },
                opts
            );
            return newArrow;
        }

        case 'freehandStroke': {
            const offsetPoints = data.points.map(p => [
                p[0] + offsetX,
                p[1] + offsetY,
                p[2] || 0.5
            ]);
            const newStroke = new FreehandStroke(offsetPoints, cloneOptions(data.options));
            newStroke.rotation = data.rotation;
            newStroke.draw();
            return newStroke;
        }

        case 'frame': {
            const newFrame = new Frame(
                data.x + offsetX,
                data.y + offsetY,
                data.width,
                data.height,
                {
                    ...cloneOptions(data.options),
                    frameName: data.frameName,
                    rotation: data.rotation,
                    frameType: data.frameType,
                    webEmbedURL: data.webEmbedURL,
                    fillStyle: data.fillStyle,
                    fillColor: data.fillColor,
                    gridSize: data.gridSize,
                    gridColor: data.gridColor,
                }
            );
            newFrame.rotation = data.rotation;
            if (data.diagramType) newFrame._diagramType = data.diagramType;
            if (data.imageURL) newFrame.setImageFromURL(data.imageURL, data.imageFit);
            return newFrame;
        }

        case 'text': {
            // Parse the cloned markup in the SVG namespace before inserting it
            const clonedGroup = parseSVGGroup(data.groupHTML);
            if (!clonedGroup) return null;

            // Generate new unique ID
            const newID = `text-${String(Date.now()).slice(0, 8)}-${Math.floor(Math.random() * 10000)}`;
            clonedGroup.setAttribute('id', newID);
            const textChild = clonedGroup.querySelector('text');
            if (textChild) textChild.setAttribute('id', `${newID}-text`);

            // Update position
            const newX = data.x + offsetX;
            const newY = data.y + offsetY;

            // Appended first: the rotation pivot needs the rendered bounds.
            svgEl.appendChild(clonedGroup);
            writeGroupPlacement(clonedGroup, { x: newX, y: newY, rotation: data.rotation || 0 });

            const textShape = new TextShape(clonedGroup);
            return textShape;
        }

        case 'code': {
            const clonedGroup = parseSVGGroup(data.groupHTML);
            if (!clonedGroup) return null;

            const newID = `code-${String(Date.now()).slice(0, 8)}-${Math.floor(Math.random() * 10000)}`;
            clonedGroup.setAttribute('id', newID);
            const codeChild = clonedGroup.querySelector('text');
            if (codeChild) codeChild.setAttribute('id', `${newID}-code`);

            const newX = data.x + offsetX;
            const newY = data.y + offsetY;

            svgEl.appendChild(clonedGroup);
            writeGroupPlacement(clonedGroup, { x: newX, y: newY, rotation: data.rotation || 0 });

            const codeShape = new CodeShape(clonedGroup);
            return codeShape;
        }

        case 'image': {
            const imgEl = document.createElementNS('http://www.w3.org/2000/svg', 'image');
            const newX = data.x + offsetX;
            const newY = data.y + offsetY;
            imgEl.setAttribute('x', newX);
            imgEl.setAttribute('y', newY);
            imgEl.setAttribute('width', data.width);
            imgEl.setAttribute('height', data.height);
            imgEl.setAttribute('href', data.href);
            imgEl.setAttribute('data-shape-x', newX);
            imgEl.setAttribute('data-shape-y', newY);
            imgEl.setAttribute('data-shape-width', data.width);
            imgEl.setAttribute('data-shape-height', data.height);
            imgEl.setAttribute('preserveAspectRatio', 'none');
            imgEl.setAttribute('style', 'cursor: pointer;');
            if (data.storageProvider) imgEl.setAttribute('data-storage-provider', data.storageProvider);
            if (data.storageCloudName) imgEl.setAttribute('data-storage-cloud-name', data.storageCloudName);
            if (data.aiGenerated) imgEl.setAttribute('data-ai-generated', 'true');
            if (data.aiModel) imgEl.setAttribute('data-ai-model', data.aiModel);

            // ImageShape constructor moves element into a group and appends to svg
            svgEl.appendChild(imgEl);
            const imageShape = new ImageShape(imgEl);
            imageShape.rotation = data.rotation;
            if (data.frameType === 'graph' && data.graphData) {
                if (typeof window.__hydrateGraphShape === 'function') {
                    window.__hydrateGraphShape(imageShape, data.graphData);
                } else {
                    imageShape._frameType = 'graph';
                    imageShape._graphData = cloneOptions(data.graphData);
                    imageShape.element.setAttribute('data-graph-shape', 'true');
                }
            }
            return imageShape;
        }

        case 'icon': {
            // Parse inside an SVG document. Parsing a copied <g> through an
            // HTML <div> creates it in the HTML namespace, so it can be added
            // to shapes[] but the SVG renderer will not paint it.
            const parser = new DOMParser();
            const parsed = parser.parseFromString(
                `<svg xmlns="http://www.w3.org/2000/svg">${data.elementHTML}</svg>`,
                'image/svg+xml'
            );
            const parsedGroup = parsed.querySelector('g');
            if (!parsedGroup || parsed.querySelector('parsererror') || !sanitizeSvgTree(parsedGroup)) return null;
            const clonedEl = svgEl.ownerDocument.importNode(parsedGroup, true);

            const newX = data.x + offsetX;
            const newY = data.y + offsetY;
            const newID = `icon-${String(Date.now()).slice(0, 8)}-${Math.floor(Math.random() * 10000)}`;
            clonedEl.setAttribute('id', newID);
            clonedEl.setAttribute('x', newX);
            clonedEl.setAttribute('y', newY);
            clonedEl.setAttribute('data-shape-x', newX);
            clonedEl.setAttribute('data-shape-y', newY);
            clonedEl.setAttribute('data-shape-width', data.width);
            clonedEl.setAttribute('data-shape-height', data.height);
            clonedEl.setAttribute('data-shape-rotation', data.rotation);
            clonedEl.setAttribute('data-viewbox-width', data.viewboxWidth);
            clonedEl.setAttribute('data-viewbox-height', data.viewboxHeight);

            // Recalculate transform
            const scale = data.width / Math.max(data.viewboxWidth, data.viewboxHeight);
            const localCenterX = data.width / 2 / scale;
            const localCenterY = data.height / 2 / scale;
            clonedEl.setAttribute('transform', `translate(${newX}, ${newY}) scale(${scale}) rotate(${data.rotation}, ${localCenterX}, ${localCenterY})`);

            svgEl.appendChild(clonedEl);

            const iconShape = new IconShape(clonedEl);
            return iconShape;
        }

        default:
            return null;
    }
}

// ============================================================
// COPY: Serialize currently selected shapes
// ============================================================
function getSelectedShapesForCopy() {
    // Check multi-selection first
    if (window.multiSelection && window.multiSelection.selectedShapes && window.multiSelection.selectedShapes.size > 0) {
        return [...window.multiSelection.selectedShapes];
    }
    // Fall back to single currentShape
    if (typeof currentShape !== 'undefined' && currentShape && currentShape.isSelected) {
        return [currentShape];
    }
    return [];
}

/** Serialize the current selection into a clipboard-shaped payload (or null). */
function collectSelectionData() {
    // If both a frame and one of its children are selected, serialize the
    // child only through the frame. This preserves ownership without creating
    // a second loose duplicate beside the pasted frame.
    const copyRoots = getCopyRoots(getSelectedShapesForCopy());
    const context = createCopyContext(copyRoots);
    const shapesToCopy = copyRoots.map(shape => serializeShape(shape, new Set(), context)).filter(Boolean);

    if (shapesToCopy.length === 0) return null;

    // Calculate center of all copied shapes
    let totalX = 0, totalY = 0;
    shapesToCopy.forEach(d => {
        const c = getShapeCenter(d);
        totalX += c.x;
        totalY += c.y;
    });
    return {
        shapes: shapesToCopy,
        centerX: totalX / shapesToCopy.length,
        centerY: totalY / shapesToCopy.length,
    };
}

function copySelected() {
    const data = collectSelectionData();
    if (!data) return false;
    clipboard = data;
    pasteCount = 0;
    return true;
}

/** Shapes a cut removes: a frame is copied with its contents, so they go too. */
function getCutTargets(roots) {
    const targets = new Set();
    const add = (shape) => {
        if (!shape || targets.has(shape)) return;
        targets.add(shape);
        // Deleting a diagram frame already removes what is inside it.
        if (shape.shapeName === 'frame' && !shape._diagramType) (shape.containedShapes || []).forEach(add);
    };
    roots.forEach(add);
    return [...targets];
}

/**
 * Copy the selection, then delete it. Nothing is deleted unless all of it
 * reached the clipboard. Returns whether the selection was copied.
 */
function cutSelected() {
    const roots = getCopyRoots(getSelectedShapesForCopy());
    const data = collectSelectionData();
    if (!data || data.shapes.length !== roots.length) return false;
    clipboard = data;
    pasteCount = 0;

    const targets = getCutTargets(roots);
    const remove = () => {
        window.multiSelection.clearSelection();
        targets.forEach(shape => window.multiSelection.selectedShapes.add(shape));
        // No "reset canvas" prompt when cutting everything: it can be pasted back.
        window.deleteSelectedShapes({ confirmReset: false });
    };
    // Shapes linked to a document block ask for confirmation first.
    if (!window.__requestLinkedShapeDeletion?.(targets, remove)) remove();
    return true;
}

// ============================================================
// PASTE: Create new shapes from clipboard at mouse position
// ============================================================
function pasteClipboard() {
    if (!clipboard || clipboard.shapes.length === 0) return false;

    pasteCount++;
    const baseOffset = 20 * pasteCount;

    // Calculate paste position: center the group on the mouse pointer
    const targetX = lastMouseSVG.x;
    const targetY = lastMouseSVG.y;
    const groupOffsetX = targetX - clipboard.centerX + baseOffset;
    const groupOffsetY = targetY - clipboard.centerY + baseOffset;

    placeShapeData(clipboard.shapes, groupOffsetX, groupOffsetY, 'clipboard-paste');
    return true;
}

/**
 * Duplicate the current selection without touching the clipboard.
 * Ctrl+D uses the default 10px offset (Excalidraw behaviour); Alt+drag
 * duplicates in place (offset 0) and then drags the new copies.
 * Returns the created shapes (empty when nothing is selected).
 */
function duplicateSelected({ offsetX = 10, offsetY = 10 } = {}) {
    const data = collectSelectionData();
    if (!data) return [];
    return placeShapeData(data.shapes, offsetX, offsetY, 'duplicate');
}

/** Create shapes from serialized data, then select them. */
function placeShapeData(shapeDataList, groupOffsetX, groupOffsetY, undoLabel) {
    // Deselect all currently selected shapes
    if (typeof shapes !== 'undefined' && Array.isArray(shapes)) {
        shapes.forEach(s => {
            if (s.isSelected && typeof s.removeSelection === 'function') {
                s.removeSelection();
                s.isSelected = false;
            }
        });
    }
    if (window.multiSelection) {
        window.multiSelection.clearSelection();
    }
    if (typeof currentShape !== 'undefined') {
        currentShape = null;
    }
    if (typeof disableAllSideBars === 'function') {
        disableAllSideBars();
    }

    const pastedShapes = [];
    const createdByCopyId = new Map();
    const groupIdMap = new Map();
    const pendingBindings = [];
    const undoBatch = beginUndoBatch();

    const pasteShapeTree = (data, parentFrame = null) => {
        const newShape = createShapeFromData(data, groupOffsetX, groupOffsetY);
        if (!newShape) return null;
        if (data.groupId) {
            let newGroupId = groupIdMap.get(data.groupId);

            if (!newGroupId) {
                newGroupId = `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
                groupIdMap.set(data.groupId, newGroupId);
            }

            newShape.groupId = newGroupId;
        }
        if (data.copyId) createdByCopyId.set(data.copyId, newShape);
        if (data.type === 'arrow' && (data.startBinding || data.endBinding)) {
            pendingBindings.push({
                arrow: newShape,
                startBinding: data.startBinding || null,
                endBinding: data.endBinding || null,
            });
        }
        if (typeof shapes !== 'undefined' && Array.isArray(shapes)) shapes.push(newShape);
        if (parentFrame?.addShapeToFrame) parentFrame.addShapeToFrame(newShape);

        if (data.type === 'frame') {
            pushCreateAction(newShape, { frameCreation: true, containedShapes: [] });
            for (const childData of data.children || []) pasteShapeTree(childData, newShape);
        } else {
            pushCreateAction(newShape);
        }
        return newShape;
    };

    shapeDataList.forEach(data => {
        const newShape = pasteShapeTree(data);
        if (newShape) pastedShapes.push(newShape);
    });

    for (const { arrow, startBinding, endBinding } of pendingBindings) {
        const startTarget = startBinding?.copyId ? createdByCopyId.get(startBinding.copyId) : null;
        const endTarget = endBinding?.copyId ? createdByCopyId.get(endBinding.copyId) : null;
        if (startTarget) setArrowBinding(arrow, true, startTarget, startBinding);
        if (endTarget) setArrowBinding(arrow, false, endTarget, endBinding);
    }

    endUndoBatch(undoBatch, undoLabel);

    // Select the pasted shapes
    if (pastedShapes.length === 1) {
        const s = pastedShapes[0];
        s.isSelected = true;
        currentShape = s;
        if (typeof s.addAnchors === 'function') {
            s.addAnchors();
        } else if (typeof s.selectShape === 'function') {
            s.selectShape();
        }
    } else if (pastedShapes.length > 1 && window.multiSelection) {
        pastedShapes.forEach(s => {
            window.multiSelection.addShape(s);
        });
        window.multiSelection.updateControls();
    }

    return pastedShapes;
}

// ============================================================
// KEYBOARD HANDLER: Ctrl+C / Ctrl+V
// ============================================================
function handleCopyPasteKeydown(e) {
    // Don't intercept if user is typing in an input/textarea/contenteditable
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || e.target.isContentEditable) return;

    // Ctrl+Alt+C / V copy and paste styles, not shapes.
    if (e.altKey) return;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        if (copySelected()) {
            e.preventDefault();
        }
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        if (pasteClipboard()) {
            e.preventDefault();
        }
    }
}

// Track mouse position for paste placement
function handleMouseMoveForPaste(e) {
    const svgEl = getSVGElement();
    if (!svgEl) return;
    const viewBox = svgEl.viewBox.baseVal;
    const rect = svgEl.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;
    lastMouseSVG.x = viewBox.x + (mouseX / rect.width) * viewBox.width;
    lastMouseSVG.y = viewBox.y + (mouseY / rect.height) * viewBox.height;
}

// ============================================================
// PASTE IMAGE FROM CLIPBOARD (external images, screenshots)
// ============================================================
function handlePasteEvent(e) {
    // Don't intercept if user is typing
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || e.target.isContentEditable) return;

    const items = e.clipboardData?.items;
    if (!items) return;

    for (const item of items) {
        if (item.type.startsWith('image/')) {
            e.preventDefault();
            const blob = item.getAsFile();
            if (!blob) return;

            // Validate against the canonical allowlist — clipboard sources
            // can include animated GIFs / HEIC / TIFF / arbitrary mime types.
            if (!isAllowedImage(blob)) {
                console.warn('[CopyPaste] Rejected pasted image type:', blob.type);
                return;
            }

            const reader = new FileReader();
            reader.onload = async (ev) => {
                const rawDataUrl = ev.target.result;
                const isSvg = (blob.type || '').toLowerCase() === 'image/svg+xml';
                let placedDataUrl = rawDataUrl;
                let placedSize = blob.size;
                if (!isSvg) {
                    try {
                        const compressed = await compressImage(rawDataUrl);
                        if (compressed?.dataUrl) {
                            placedDataUrl = compressed.dataUrl;
                            placedSize = compressed.compressedSize || placedSize;
                        }
                    } catch (err) {
                        console.warn('[CopyPaste] Pre-placement compression failed, using raw:', err);
                    }
                }
                const limit = Number(window.__roomImageLimitBytes) || 2 * 1024 * 1024;
                const personalStorage = window.__personalCloudinary?.connected && window.__personalCloudinary?.useForUploads;
                if (!personalStorage && (window.__roomImageBytesUsed || 0) + placedSize > limit) {
                    alert(`Workspace image limit reached (${Math.round(limit / (1024 * 1024))} MB).`);
                    return;
                }
                placeImageFromDataUrl(placedDataUrl, placedSize);
            };
            reader.readAsDataURL(blob);
            return; // only handle first image
        }
    }
}

function placeImageFromDataUrl(dataUrl, sizeBytes = 0) {
    const svgEl = getSVGElement();
    if (!svgEl || !window.ImageShape) return;

    const img = new Image();
    img.onload = () => {
        const aspectRatio = img.height / img.width;
        const displayW = Math.min(400, img.width);
        const displayH = displayW * aspectRatio;

        // Place at center of current viewport
        const vb = svgEl.viewBox.baseVal;
        const cx = vb.x + vb.width / 2;
        const cy = vb.y + vb.height / 2;

        const imgEl = document.createElementNS('http://www.w3.org/2000/svg', 'image');
        imgEl.setAttribute('href', dataUrl);
        imgEl.setAttribute('x', cx - displayW / 2);
        imgEl.setAttribute('y', cy - displayH / 2);
        imgEl.setAttribute('width', displayW);
        imgEl.setAttribute('height', displayH);
        imgEl.setAttribute('data-shape-x', cx - displayW / 2);
        imgEl.setAttribute('data-shape-y', cy - displayH / 2);
        imgEl.setAttribute('data-shape-width', displayW);
        imgEl.setAttribute('data-shape-height', displayH);
        imgEl.setAttribute('type', 'image');
        imgEl.setAttribute('preserveAspectRatio', 'none');
        imgEl.__fileSize = sizeBytes;
        imgEl.setAttribute('data-file-size', String(sizeBytes));
        window.__roomImageBytesUsed = (window.__roomImageBytesUsed || 0) + sizeBytes;

        svgEl.appendChild(imgEl);
        const imageShape = new ImageShape(imgEl);
        if (window.shapes) window.shapes.push(imageShape);
        if (window.pushCreateAction) window.pushCreateAction(imageShape);

        // Compress and upload to Cloudinary
        if (window.uploadImageToCloudinary) {
            window.uploadImageToCloudinary(imageShape);
        }

        console.log('[CopyPaste] Pasted image from clipboard');
    };
    img.src = dataUrl;
}

// ============================================================
// INIT: Set up event listeners
// ============================================================
function initCopyPaste() {
    document.addEventListener('keydown', handleCopyPasteKeydown);
    document.addEventListener('pointermove', handleMouseMoveForPaste);
    document.addEventListener('paste', handlePasteEvent);

    // Expose for context menu
    window.copySelected = copySelected;
    window.cutSelected = cutSelected;
    window.pasteClipboard = pasteClipboard;
    window.duplicateSelected = duplicateSelected;
}

export { initCopyPaste, copySelected, cutSelected, pasteClipboard, duplicateSelected, collectSelectionData, placeShapeData };
