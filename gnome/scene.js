// Validate the fields used by the asynchronous Shell repaint callback.
const coordinate = v => Number.isFinite(v) && Math.abs(v) <= 65536;
const point = p => coordinate(p?.x) && coordinate(p?.y);
const size = s => coordinate(s?.width) && s.width >= 1 && coordinate(s.height) && s.height >= 1;
const color = v => typeof v === 'string' && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(v);

function validShape(s, canvases) {
    if (!Array.isArray(s?.points) || !s.points.length || s.points.length > 8192 ||
        !s.points.every(point) || !color(s.stroke) || !color(s.fill) ||
        !Number.isFinite(s.width) || s.width <= 0 || s.width > 256 ||
        (s.canvas !== undefined && !canvases.has(s.canvas)))
        return false;

    if (s.text !== undefined)
        return (s.kind === 'label' || s.kind === 'platter') && typeof s.text === 'string' &&
            s.text.length > 0 && s.text.length <= 8192 && !s.text.includes('\0') &&
            Number.isFinite(s.size) && s.size > 0 && s.size <= 256;

    switch (s.kind) {
    case 'arc': case 'circle':
        return coordinate(s.radius) && s.radius > 0 && coordinate(s.start) && coordinate(s.end);
    case 'polyline': case 'eraser':
        return true;
    case 'line': case 'box': case 'fill': case 'rect': case 'platter':
        return s.points.length === 2;
    default:
        return false;
    }
}

export function parseScene(json) {
    let scene;
    try {
        scene = JSON.parse(json);
    } catch {
        return null;
    }
    if (!size(scene) || !Array.isArray(scene.canvases) || !Array.isArray(scene.shapes) ||
        scene.shapes.length > 1024)
        return null;
    const ids = new Set();
    for (const c of scene.canvases) {
        if (!point(c) || !size(c) || typeof c.id !== 'string' || !c.id || ids.has(c.id))
            return null;
        ids.add(c.id);
    }
    return scene.shapes.every(s => validShape(s, ids)) ? scene : null;
}
