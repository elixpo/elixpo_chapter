const TAG_INVALID_RE = /[\u0000-\u001f\u007f<>]/;
const MAX_TAG_LENGTH = 50;

export function normalizeTopicTag(value) {
    if (typeof value !== "string") return "";
    let decoded = value;
    try {
        decoded = decodeURIComponent(value);
    } catch {
        return "";
    }
    const tag = decoded.trim().replace(/^#/, "").toLowerCase();
    if (!tag || tag.length > MAX_TAG_LENGTH || TAG_INVALID_RE.test(tag))
        return "";
    return tag;
}

export function normalizeTopicTags(values, { limit = 20 } = {}) {
    const out = [];
    const seen = new Set();
    for (const value of Array.isArray(values) ? values : []) {
        const tag = normalizeTopicTag(String(value ?? ""));
        if (!tag || seen.has(tag)) continue;
        seen.add(tag);
        out.push(tag);
        if (out.length >= limit) break;
    }
    return out;
}

export function matchesTopicTag(candidate, requested) {
    const a = normalizeTopicTag(candidate);
    const b = normalizeTopicTag(requested);
    return Boolean(a && b && a === b);
}
