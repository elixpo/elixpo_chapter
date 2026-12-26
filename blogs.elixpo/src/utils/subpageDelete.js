// Helper for sub-page deletion. If the sub-page has authored content (a
// non-empty doc, or a canvas with shapes), prompt the user before deleting
// so they don't blow away work by accidentally clicking the trash button.

const inlineText = (nodes) => {
    if (!Array.isArray(nodes)) return "";
    let out = "";
    for (const node of nodes) {
        if (typeof node === "string") out += node;
        else if (node && typeof node === "object") {
            if (typeof node.text === "string") out += node.text;
            else out += inlineText(node.content);
        }
    }
    return out;
};

const tableHasText = (content) =>
    (content?.rows || []).some((row) =>
        (row?.cells || []).some((cell) => {
            const text = inlineText(
                Array.isArray(cell) ? cell : cell?.content,
            ).trim();
            return text.length > 0;
        }),
    );

const blockHasContent = (block) => {
    if (!block) return false;
    if (block.props) {
        if (block.props.diagram) return true; // mermaid
        if (block.props.latex) return true; // equation
        if (block.props.url) return true; // image / pdf
        if (block.props.subpageId) return true; // tabs / canvas chip
        if (block.props.tabs && block.props.tabs !== "[]") return true;
    }
    const content = block.content;
    if (content?.type === "tableContent") {
        if (tableHasText(content)) return true;
    } else if (inlineText(content).trim().length > 0) {
        return true;
    }
    return (
        Array.isArray(block.children) && block.children.some(blockHasContent)
    );
};

export function docHasContent(content) {
    if (!content) return false;
    let blocks = content;
    if (typeof content === "string") {
        try {
            blocks = JSON.parse(content);
        } catch {
            return content.trim().length > 4;
        }
    }
    if (!Array.isArray(blocks)) return false;
    return blocks.some(blockHasContent);
}

export function canvasHasContent(content) {
    if (!content) return false;
    let scene = content;
    if (typeof content === "string") {
        try {
            scene = JSON.parse(content);
        } catch {
            return false;
        }
    }
    return Array.isArray(scene?.shapes) && scene.shapes.length > 0;
}

/**
 * Fetch the sub-page, decide whether it has content, and ask the user to
 * confirm if so. Resolves true when the caller should proceed with DELETE,
 * false when the user backed out.
 *
 * Network failures are treated as "go ahead" — better to allow the user to
 * remove a stale chip than block them on a transient error.
 */
export async function confirmSubpageDelete(
    subpageId,
    { fallbackKind = "doc" } = {},
) {
    if (!subpageId) return true;
    try {
        const res = await fetch(`/api/subpages?id=${subpageId}`);
        if (!res.ok) return true;
        const data = await res.json();
        const kind = data.kind || fallbackKind;
        const has =
            kind === "canvas"
                ? canvasHasContent(data.content)
                : docHasContent(data.content);
        if (!has) return true;
        const label = kind === "canvas" ? "canvas" : "sub-page";
        const title = data.title ? `“${data.title}”` : `this ${label}`;
        return window.confirm(
            `${title} has content. Delete the ${label} permanently? This cannot be undone.`,
        );
    } catch {
        return true;
    }
}
