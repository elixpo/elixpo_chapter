/* eslint-disable */
// Sanitizer for SVG markup that comes from outside the running editor: saved
// scenes, share links, public templates, imported .lixsketch files, the
// clipboard, LixScript and live collaboration all carry text, code and icon
// shapes as serialized SVG. Inserting that markup unchecked was a stored XSS
// (GHSA-3j43-x4cx-96x4).
//
// Markup is parsed with DOMParser as image/svg+xml, an inert XML document
// where nothing loads or runs, then scrubbed here before it is imported into
// the live page. Never parse untrusted markup with innerHTML on an element of
// the live document: an <img onerror> fires during that parse.

const SVG_NS = 'http://www.w3.org/2000/svg';

// Elements removed with their whole subtree. Everything else LixSketch draws
// (g, text, tspan, rect, path, circle, defs, gradients, clipPath, ...) stays.
const BLOCKED_ELEMENTS = new Set([
    'script', 'foreignobject', 'iframe', 'object', 'embed', 'applet',
    'frame', 'frameset', 'base', 'meta', 'link', 'handler', 'listener',
    // SMIL animation can rewrite href/attributes to javascript: URLs.
    'animate', 'animatemotion', 'animatetransform', 'animatecolor', 'set',
]);

const SAFE_DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)[;,]/i;

function localName(el) {
    return String(el.localName || el.nodeName || el.tagName || '').toLowerCase().replace(/^.*:/, '');
}

function attributeNames(el) {
    if (el.attributes && typeof el.attributes.length === 'number') {
        return Array.from(el.attributes, (attr) => attr.name);
    }
    if (typeof el.getAttributeNames === 'function') return el.getAttributeNames();
    return [];
}

// Strip whitespace and control characters browsers ignore inside URLs, so
// "java\tscript:" and " javascript:" are caught too.
function normalizeUrl(value) {
    return String(value ?? '').replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
}

export function isSafeHref(value, elementName = '') {
    const url = normalizeUrl(value);
    if (url === '' || url.startsWith('#')) return true;
    // <use> may only point inside the same document.
    if (elementName === 'use') return false;
    if (url.startsWith('https://') || url.startsWith('http://')) return true;
    return SAFE_DATA_IMAGE.test(url);
}

function isDangerousValue(value) {
    const url = normalizeUrl(value);
    return url.includes('javascript:') || url.includes('vbscript:') || url.includes('data:text/html');
}

function scrubAttributes(el) {
    if (typeof el.removeAttribute !== 'function') return;
    const name = localName(el);
    for (const attr of attributeNames(el)) {
        const lower = String(attr).toLowerCase();
        const value = el.getAttribute(attr);
        if (lower.startsWith('on')) { el.removeAttribute(attr); continue; }
        if (lower === 'href' || lower.endsWith(':href') || lower === 'src' || lower === 'action' || lower === 'formaction') {
            if (!isSafeHref(value, name)) el.removeAttribute(attr);
            continue;
        }
        if (lower === 'style') {
            if (isDangerousValue(value) || /expression\s*\(/i.test(String(value))) el.removeAttribute(attr);
            continue;
        }
        if (isDangerousValue(value)) el.removeAttribute(attr);
    }
}

function removeNode(node) {
    if (typeof node.remove === 'function') node.remove();
    else if (node.parentNode && typeof node.parentNode.removeChild === 'function') node.parentNode.removeChild(node);
}

/** Scrub `root` and its descendants in place. Returns `root`, or null if `root` itself is blocked. */
export function sanitizeSvgTree(root) {
    if (!root) return null;
    if (BLOCKED_ELEMENTS.has(localName(root))) return null;
    scrubAttributes(root);
    const children = Array.from(root.children || []);
    for (const child of children) {
        if (BLOCKED_ELEMENTS.has(localName(child))) removeNode(child);
        else sanitizeSvgTree(child);
    }
    return root;
}

/**
 * Parse untrusted SVG fragment markup in an inert document and return the
 * first element matching `selector`, sanitized and ready for importNode.
 * Returns null when the markup does not parse or the element is missing.
 */
export function parseSafeSvgFragment(markup, selector = 'g') {
    if (typeof markup !== 'string' || typeof DOMParser === 'undefined') return null;
    const doc = new DOMParser().parseFromString(`<svg xmlns="${SVG_NS}">${markup}</svg>`, 'image/svg+xml');
    if (typeof doc.querySelector !== 'function') return null;
    const error = doc.querySelector('parsererror');
    if (error) return null;
    return sanitizeSvgTree(doc.querySelector(selector));
}

/** Like parseSafeSvgFragment, but returns the sanitized <svg> wrapper (all top-level children). */
export function parseSafeSvgChildren(markup) {
    if (typeof markup !== 'string' || typeof DOMParser === 'undefined') return null;
    const doc = new DOMParser().parseFromString(`<svg xmlns="${SVG_NS}">${markup}</svg>`, 'image/svg+xml');
    if (typeof doc.querySelector !== 'function' || doc.querySelector('parsererror')) return null;
    return sanitizeSvgTree(doc.documentElement || doc.querySelector('svg'));
}
