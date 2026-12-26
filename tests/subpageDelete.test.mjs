import assert from "node:assert/strict";
import test from "node:test";
import {
    canvasHasContent,
    confirmSubpageDelete,
    docHasContent,
} from "../src/utils/subpageDelete.js";

test("docHasContent: empty doc is false", () => {
    assert.equal(docHasContent([]), false);
    assert.equal(docHasContent(null), false);
    assert.equal(docHasContent(undefined), false);
});

test("docHasContent: paragraph with text is true", () => {
    const blocks = [
        { type: "paragraph", content: [{ type: "text", text: "Hello world" }] },
    ];
    assert.equal(docHasContent(blocks), true);
});

test("docHasContent: table with text is true (no TypeError on object content)", () => {
    const blocks = [
        {
            type: "table",
            content: {
                type: "tableContent",
                rows: [{ cells: [[{ type: "text", text: "Cell A" }], []] }],
            },
        },
    ];
    assert.equal(docHasContent(blocks), true);
});

test("docHasContent: empty table is false", () => {
    const blocks = [
        {
            type: "table",
            content: {
                type: "tableContent",
                rows: [
                    { cells: [[{ type: "text", text: "   " }], []] },
                    { cells: [[], []] },
                ],
            },
        },
    ];
    assert.equal(docHasContent(blocks), false);
});

test("docHasContent: nested child text counts as content", () => {
    const blocks = [
        {
            type: "bulletListItem",
            content: [],
            children: [
                {
                    type: "bulletListItem",
                    content: [{ type: "text", text: "nested text" }],
                    children: [],
                },
            ],
        },
    ];
    assert.equal(docHasContent(blocks), true);
});

test("docHasContent: mermaid/equation/image props count as content", () => {
    assert.equal(
        docHasContent([
            {
                type: "mermaid",
                props: { diagram: "graph TD;A-->B" },
                content: [],
            },
        ]),
        true,
    );
    assert.equal(
        docHasContent([
            { type: "equation", props: { latex: "E=mc^2" }, content: [] },
        ]),
        true,
    );
    assert.equal(
        docHasContent([
            {
                type: "image",
                props: { url: "https://example.com/a.png" },
                content: [],
            },
        ]),
        true,
    );
});

test("docHasContent: JSON string and non-JSON string", () => {
    const json = JSON.stringify([
        { type: "paragraph", content: [{ type: "text", text: "hi" }] },
    ]);
    assert.equal(docHasContent(json), true);
    // non-JSON string longer than 4 chars is treated as content (legacy fallback)
    assert.equal(docHasContent("plain text content"), true);
    assert.equal(docHasContent("[]"), false);
});

test("canvasHasContent: with and without shapes", () => {
    assert.equal(canvasHasContent({ shapes: [{ id: "1" }] }), true);
    assert.equal(canvasHasContent({ shapes: [] }), false);
    assert.equal(canvasHasContent(null), false);
});

test("confirmSubpageDelete: doc whose first block is a table with text asks for confirmation", async () => {
    const originalFetch = globalThis.fetch;
    const originalWindow = globalThis.window;
    const calls = [];
    globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({
            kind: "doc",
            title: "My page",
            content: [
                {
                    type: "table",
                    content: {
                        type: "tableContent",
                        rows: [
                            {
                                cells: [
                                    [{ type: "text", text: "has content" }],
                                ],
                            },
                        ],
                    },
                },
            ],
        }),
    });
    globalThis.window = {
        confirm: (msg) => {
            calls.push(msg);
            return false;
        },
    };

    try {
        const result = await confirmSubpageDelete("abc123");
        assert.equal(result, false);
        assert.equal(calls.length, 1);
        assert.match(calls[0], /has content/);
        assert.match(calls[0], /My page/);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.window = originalWindow;
    }
});

test("confirmSubpageDelete: network failure resolves true", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
        throw new Error("network down");
    };
    try {
        const result = await confirmSubpageDelete("abc123");
        assert.equal(result, true);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("confirmSubpageDelete: non-ok response resolves true", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 404 });
    try {
        const result = await confirmSubpageDelete("abc123");
        assert.equal(result, true);
    } finally {
        globalThis.fetch = originalFetch;
    }
});
