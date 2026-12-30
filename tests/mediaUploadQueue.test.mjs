import assert from "node:assert/strict";
import test, { after, before, mock } from "node:test";

globalThis.window ??= new EventTarget();
if (typeof globalThis.CustomEvent === "undefined") {
    globalThis.CustomEvent = class CustomEvent extends Event {
        constructor(type, init = {}) {
            super(type, init);
            this.detail = init.detail;
        }
    };
}

const realSetTimeout = globalThis.setTimeout.bind(globalThis);
before(() => {
    globalThis.setTimeout = (fn, ms = 0, ...args) =>
        realSetTimeout(
            fn,
            ms === 0 ? 0 : Math.min(Number(ms) || 0, 20),
            ...args,
        );
});
after(() => {
    globalThis.setTimeout = realSetTimeout;
});

const loadQueue = async () =>
    import(
        `../src/utils/mediaUploadQueue.js?test=${Date.now()}-${Math.random()}`
    );

const installFetch = (impl) => {
    const calls = [];
    const fn = mock.fn(async (url, init = {}) => {
        calls.push({ url: String(url), init });
        return impl({ url: String(url), init }, calls.length - 1);
    });
    globalThis.fetch = fn;
    return { fn, calls };
};

const jsonResponse = (status, body) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });

const htmlResponse = (status, text) =>
    new Response(text, {
        status,
        headers: { "Content-Type": "text/html" },
    });

const listen = () => {
    const events = [];
    const handler = (event) => events.push(event.detail);
    window.addEventListener("lixblogs:media-upload", handler);
    return {
        events,
        stop() {
            window.removeEventListener("lixblogs:media-upload", handler);
        },
    };
};

const blob = (type = "image/webp") => new Blob(["pixels"], { type });
const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
};

test("happy path: one POST with full payload, resolves with url, emits uploading then complete", async () => {
    const warn = mock.method(console, "warn", () => {});
    const { calls } = installFetch(async () =>
        jsonResponse(200, { url: "https://cdn.example/x.webp" }),
    );
    const bus = listen();
    try {
        const { enqueueMediaUpload } = await loadQueue();
        const result = await enqueueMediaUpload(blob(), {
            id: "happy-1",
            blogId: "b1",
            orgId: "o1",
            type: "image",
        });

        assert.deepEqual(result, { url: "https://cdn.example/x.webp" });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, "/api/media/upload");
        assert.equal(calls[0].init.method, "POST");
        assert.equal(calls[0].init.headers["Content-Type"], "application/json");

        const body = JSON.parse(calls[0].init.body);
        assert.deepEqual(
            { ...body, data: typeof body.data },
            {
                data: "string",
                mimeType: "image/webp",
                type: "image",
                uploadId: "happy-1",
                blogId: "b1",
                orgId: "o1",
            },
        );
        assert.ok(body.data.length > 0);

        assert.deepEqual(
            bus.events.map((e) => e.status),
            ["uploading", "complete"],
        );
        assert.equal(bus.events[1].result.url, "https://cdn.example/x.webp");
    } finally {
        bus.stop();
        warn.mock.restore();
    }
});

test("a 415 fails after exactly one POST with server error and emits error event", async () => {
    const warn = mock.method(console, "warn", () => {});
    const { calls } = installFetch(async () =>
        jsonResponse(415, { error: "Unsupported image type" }),
    );
    const bus = listen();
    try {
        const { enqueueMediaUpload } = await loadQueue();
        await assert.rejects(
            () => enqueueMediaUpload(blob(), { id: "err-415" }),
            (error) => error.message === "Unsupported image type",
        );
        assert.equal(calls.length, 1);
        assert.deepEqual(
            bus.events.map((e) => e.status),
            ["uploading", "error"],
        );
    } finally {
        bus.stop();
        warn.mock.restore();
    }
});

test("a 400 fails after exactly one POST with server error message", async () => {
    const warn = mock.method(console, "warn", () => {});
    const { calls } = installFetch(async () =>
        jsonResponse(400, { error: "Missing image data" }),
    );
    const bus = listen();
    try {
        const { enqueueMediaUpload } = await loadQueue();
        await assert.rejects(
            () => enqueueMediaUpload(blob(), { id: "err-400" }),
            (error) => error.message === "Missing image data",
        );
        assert.equal(calls.length, 1);
        assert.deepEqual(
            bus.events.map((e) => e.status),
            ["uploading", "error"],
        );
    } finally {
        bus.stop();
        warn.mock.restore();
    }
});

test("a 503 is retried and success on the second try resolves", async () => {
    const warn = mock.method(console, "warn", () => {});
    let postCount = 0;
    const { calls } = installFetch(async ({ url }) => {
        if (url !== "/api/media/upload") return jsonResponse(404, {});
        postCount += 1;
        if (postCount === 1) return jsonResponse(503, { error: "Temporary" });
        return jsonResponse(200, { url: "https://cdn.example/retry-ok.webp" });
    });
    const bus = listen();
    try {
        const { enqueueMediaUpload } = await loadQueue();
        const result = await enqueueMediaUpload(blob(), { id: "retry-503" });

        assert.deepEqual(result, { url: "https://cdn.example/retry-ok.webp" });
        assert.equal(
            calls.filter((c) => c.url === "/api/media/upload").length,
            2,
        );
        assert.deepEqual(
            bus.events.map((e) => e.status),
            ["uploading", "complete"],
        );
    } finally {
        bus.stop();
        warn.mock.restore();
    }
});

test("a 503 is retried and success on the third try resolves", async () => {
    const warn = mock.method(console, "warn", () => {});
    let postCount = 0;
    const { calls } = installFetch(async ({ url }) => {
        if (url !== "/api/media/upload") return jsonResponse(404, {});
        postCount += 1;
        if (postCount <= 2) return jsonResponse(503, { error: "Temporary" });
        return jsonResponse(200, {
            url: "https://cdn.example/retry-third.webp",
        });
    });
    const bus = listen();
    try {
        const { enqueueMediaUpload } = await loadQueue();
        const result = await enqueueMediaUpload(blob(), {
            id: "retry-503-third",
        });

        assert.deepEqual(result, {
            url: "https://cdn.example/retry-third.webp",
        });
        assert.equal(
            calls.filter((c) => c.url === "/api/media/upload").length,
            3,
        );
        assert.deepEqual(
            bus.events.map((e) => e.status),
            ["uploading", "complete"],
        );
    } finally {
        bus.stop();
        warn.mock.restore();
    }
});

for (const status of [502, 503, 504]) {
    test(`three ${status}s reject without a final backoff`, async (t) => {
        t.mock.method(console, "warn", () => {});
        const { calls } = installFetch(async (_, index) =>
            jsonResponse(status, { error: `Temporary ${index + 1}` }),
        );
        const bus = listen();
        t.after(() => bus.stop());
        const { enqueueMediaUpload } = await loadQueue();
        const timer = t.mock.method(globalThis, "setTimeout");

        await assert.rejects(
            () => enqueueMediaUpload(blob(), { id: `retry-${status}-fail` }),
            { message: "Temporary 3" },
        );
        assert.deepEqual(
            calls.map(({ url, init }) => [url, init.method]),
            Array(3).fill(["/api/media/upload", "POST"]),
        );
        assert.deepEqual(
            timer.mock.calls.map((call) => call.arguments[1]),
            [500, 1000],
        );
        assert.deepEqual(
            bus.events.map((e) => e.status),
            ["uploading", "error"],
        );
    });
}

test("TypeError switches to polling and resolves with polled url", async () => {
    const warn = mock.method(console, "warn", () => {});
    const { calls } = installFetch(async ({ url }) => {
        if (url === "/api/media/upload") throw new TypeError("Failed to fetch");
        if (url.startsWith("/api/media/upload?uploadId=poll-ok")) {
            return jsonResponse(200, {
                url: "https://cdn.example/polled.webp",
            });
        }
        return jsonResponse(404, { error: "not found" });
    });
    const bus = listen();
    try {
        const { enqueueMediaUpload } = await loadQueue();
        const result = await enqueueMediaUpload(blob(), { id: "poll-ok" });

        assert.deepEqual(result, { url: "https://cdn.example/polled.webp" });
        assert.equal(
            calls.filter((c) => c.url === "/api/media/upload").length,
            1,
        );
        assert.ok(
            calls.some((c) =>
                c.url.includes("/api/media/upload?uploadId=poll-ok"),
            ),
        );
        assert.deepEqual(
            bus.events.map((e) => e.status),
            ["uploading", "complete"],
        );
    } finally {
        bus.stop();
        warn.mock.restore();
    }
});

test("a 403 while polling rejects at once", async () => {
    const warn = mock.method(console, "warn", () => {});
    const { calls } = installFetch(async ({ url }) => {
        if (url === "/api/media/upload") throw new TypeError("Failed to fetch");
        if (url.startsWith("/api/media/upload?uploadId=poll-403")) {
            return jsonResponse(403, { error: "Forbidden" });
        }
        return jsonResponse(404, {});
    });
    const bus = listen();
    try {
        const { enqueueMediaUpload } = await loadQueue();
        await assert.rejects(
            () => enqueueMediaUpload(blob(), { id: "poll-403" }),
            (error) => error.message === "Forbidden",
        );
        // No retry POST after non-retryable poll error
        assert.equal(
            calls.filter((c) => c.url === "/api/media/upload").length,
            1,
        );
        assert.deepEqual(
            bus.events.map((e) => e.status),
            ["uploading", "error"],
        );
    } finally {
        bus.stop();
        warn.mock.restore();
    }
});

test("completed job resolves from resumeMediaUpload without a new POST", async () => {
    const warn = mock.method(console, "warn", () => {});
    const { calls } = installFetch(async () =>
        jsonResponse(200, { url: "https://cdn.example/once.webp" }),
    );
    const bus = listen();
    try {
        const { enqueueMediaUpload, resumeMediaUpload } = await loadQueue();
        const first = await enqueueMediaUpload(blob(), { id: "resume-once" });
        const second = await resumeMediaUpload("resume-once");

        assert.deepEqual(first, { url: "https://cdn.example/once.webp" });
        assert.deepEqual(second, { url: "https://cdn.example/once.webp" });
        assert.equal(
            calls.filter((c) => c.url === "/api/media/upload").length,
            1,
        );
    } finally {
        bus.stop();
        warn.mock.restore();
    }
});

test("two resumeMediaUpload calls at the same moment share a single POST", async () => {
    const warn = mock.method(console, "warn", () => {});
    let resolvePost;
    const { calls } = installFetch(async ({ url }) => {
        if (url !== "/api/media/upload") return jsonResponse(404, {});
        return new Promise((resolve) => {
            resolvePost = resolve;
        });
    });
    const bus = listen();
    try {
        const { enqueueMediaUpload, resumeMediaUpload } = await loadQueue();
        const p1 = enqueueMediaUpload(blob(), { id: "shared-post" });
        await flush();
        await flush();
        assert.equal(
            typeof resolvePost,
            "function",
            "POST should be in flight",
        );

        const p2 = resumeMediaUpload("shared-post");
        const p3 = resumeMediaUpload("shared-post");

        resolvePost(
            jsonResponse(200, { url: "https://cdn.example/shared.webp" }),
        );
        const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

        assert.deepEqual(r1, { url: "https://cdn.example/shared.webp" });
        assert.deepEqual(r2, r1);
        assert.deepEqual(r3, r1);
        assert.equal(
            calls.filter((c) => c.url === "/api/media/upload").length,
            1,
        );
    } finally {
        bus.stop();
        warn.mock.restore();
    }
});

test("an HTML error page does not end up in the error message", async () => {
    const warn = mock.method(console, "warn", () => {});
    const { calls } = installFetch(async () =>
        htmlResponse(
            500,
            "<!doctype html><html><body>Bad Gateway</body></html>",
        ),
    );
    const bus = listen();
    try {
        const { enqueueMediaUpload } = await loadQueue();
        await assert.rejects(
            () => enqueueMediaUpload(blob(), { id: "html-err" }),
            (error) => {
                assert.equal(error.message, "Upload failed (500)");
                assert.doesNotMatch(
                    error.message,
                    /<!doctype|<html|Bad Gateway/i,
                );
                return true;
            },
        );
        assert.equal(calls.length, 1);
        assert.deepEqual(
            bus.events.map((e) => e.status),
            ["uploading", "error"],
        );
    } finally {
        bus.stop();
        warn.mock.restore();
    }
});

test("a processing POST polls the owner result without uploading again", async () => {
    const { calls } = installFetch(async ({ url }) =>
        url === "/api/media/upload"
            ? jsonResponse(202, { status: "processing" })
            : jsonResponse(200, { url: "https://cdn.example/ready.webp" }),
    );
    const { enqueueMediaUpload } = await loadQueue();
    const result = await enqueueMediaUpload(blob(), { id: "pending" });
    assert.equal(result.url, "https://cdn.example/ready.webp");
    assert.deepEqual(calls.map((call) => call.url), [
        "/api/media/upload",
        "/api/media/upload?uploadId=pending",
    ]);
});
