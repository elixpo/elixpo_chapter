/**
 * Position and rotation of text/code groups, whose transform is
 * `translate(x, y) rotate(angle, cx, cy)` around the centre of their content.
 *
 * The consolidated matrix cannot be used for x/y: its e/f also contain the
 * offset caused by rotating around (cx, cy).
 */

const NUMBER = '[-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[-+]?\\d+)?';

function readArgs(transform, name) {
    const match = transform.match(new RegExp(`${name}\\(([^)]*)\\)`));
    return match ? (match[1].match(new RegExp(NUMBER, 'gi')) || []).map(Number) : null;
}

/** How far rotating by `angle` degrees around `pivot` moves the origin. */
function pivotOffset(angle, pivot) {
    const rad = angle * Math.PI / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    return {
        x: pivot.x - (pivot.x * cos - pivot.y * sin),
        y: pivot.y - (pivot.x * sin + pivot.y * cos),
    };
}

function contentCenter(group, fallback = { x: 0, y: 0 }) {
    const content = group.querySelector('text') || group.querySelector('foreignObject');
    if (!content) return fallback;
    let bbox;
    try { bbox = content.getBBox(); } catch { return fallback; } // not rendered
    return { x: bbox.x + bbox.width / 2, y: bbox.y + bbox.height / 2 };
}

/**
 * Read { x, y, rotation }, expressed around the content's centre whatever
 * pivot was stored. Also accepts the `matrix(...)` form that
 * `transform.baseVal.consolidate()` can leave behind.
 */
export function readGroupPlacement(group) {
    const transform = group.getAttribute('transform') || '';
    let x;
    let y;
    let rotation = 0;
    let stored = { x: 0, y: 0 };

    const matrix = readArgs(transform, 'matrix');
    if (matrix && matrix.length === 6) {
        rotation = Math.atan2(matrix[1], matrix[0]) * 180 / Math.PI;
        [x, y] = [matrix[4], matrix[5]];
    } else {
        const translate = readArgs(transform, 'translate');
        const rotate = readArgs(transform, 'rotate');
        x = translate ? translate[0] : parseFloat(group.getAttribute('data-x')) || 0;
        y = translate ? translate[1] || 0 : parseFloat(group.getAttribute('data-y')) || 0;
        if (rotate) {
            rotation = rotate[0] || 0;
            stored = { x: rotate[1] || 0, y: rotate[2] || 0 };
        }
    }
    if (!rotation) return { x, y, rotation: 0 };

    const center = contentCenter(group, stored);
    if (center.x === stored.x && center.y === stored.y) return { x, y, rotation };
    const from = pivotOffset(rotation, stored);
    const to = pivotOffset(rotation, center);
    return { x: x + from.x - to.x, y: y + from.y - to.y, rotation };
}

/** Place the group at (x, y), rotated around its content's centre. */
export function writeGroupPlacement(group, { x, y, rotation = 0 }) {
    const center = contentCenter(group);
    group.setAttribute('transform', `translate(${x}, ${y}) rotate(${rotation}, ${center.x}, ${center.y})`);
    group.setAttribute('data-x', x);
    group.setAttribute('data-y', y);
}
