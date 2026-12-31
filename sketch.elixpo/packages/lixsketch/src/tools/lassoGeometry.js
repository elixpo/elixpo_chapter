export function pointInPolygon(point, polygon) {
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const a = polygon[i], b = polygon[j];
        if ((a.y > point.y) === (b.y > point.y)) continue;
        const crossingX = a.x + (b.x - a.x) * (point.y - a.y) / (b.y - a.y);
        if (point.x < crossingX) inside = !inside;
    }
    return inside;
}

function rotatePoints(points, degrees, cx, cy) {
    if (!degrees) return points;
    const angle = degrees * Math.PI / 180;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    return points.map(({ x, y }) => ({
        x: cx + (x - cx) * cos - (y - cy) * sin,
        y: cy + (x - cx) * sin + (y - cy) * cos,
    }));
}

function strokeSamples(points, rotation) {
    const step = Math.max(1, Math.ceil(points.length / 16));
    const samples = [];
    for (let i = 0; i < points.length; i += step) {
        const [x, y] = points[i];
        samples.push({ x, y });
    }
    if (!rotation || !points.length) return samples;

    // FreehandStroke.draw() uses the full stroke bounds. Symmetric padding
    // for stroke width leaves their center unchanged.
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of points) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
    }
    return rotatePoints(samples, rotation, (minX + maxX) / 2, (minY + maxY) / 2);
}

export function boundsPoints(shape, getBox) {
    if ((shape.shapeName === 'line' || shape.shapeName === 'arrow') && shape.startPoint && shape.endPoint) {
        return [shape.startPoint, shape.endPoint];
    }
    const rotation = Number(shape.rotation) || 0;
    if (shape.shapeName === 'freehandStroke' && Array.isArray(shape.points)) {
        return strokeSamples(shape.points, rotation);
    }

    let x = shape.x || 0, y = shape.y || 0, width = shape.width || 0, height = shape.height || 0;
    if (shape.shapeName === 'circle') {
        x = shape.x - shape.rx;
        y = shape.y - shape.ry;
        width = shape.rx * 2;
        height = shape.ry * 2;
    }
    if (!width || !height) {
        const box = getBox?.(shape);
        if (box) ({ x, y, width, height } = box);
    }
    const cx = x + width / 2, cy = y + height / 2;
    return rotatePoints([
        { x, y }, { x: x + width, y }, { x: x + width, y: y + height },
        { x, y: y + height }, { x: cx, y: cy },
    ], rotation, cx, cy);
}
