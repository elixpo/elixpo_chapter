import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

function walk(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else out.push(full);
    }
    return out;
}

function routePath(file) {
    // app/api/v1/blogs/[id]/route.js -> /api/v1/blogs/{id}
    const rel = path.relative("app", file).split(path.sep).join("/");
    return (
        "/" +
        rel
            .replace(/\/route\.js$/, "")
            .replace(/\[\.\.\.([^\]]+)\]/g, "{$1...}")
            .replace(/\[([^\]]+)\]/g, "{$1}")
    );
}

test("every v1 route path is mentioned in the API guide", () => {
    const doc = fs.readFileSync("content/docs/api.md", "utf8");
    const files = walk("app/api/v1")
        .filter((f) => f.endsWith("/route.js") || f.endsWith("\\route.js"))
        .map((f) => f.split(path.sep).join("/"));

    // integrations/* are documented in content/docs/integrations.md (see issue #655 notes)
    const routeFiles = files.filter(
        (f) => !f.includes("/api/v1/integrations/"),
    );

    const missing = [];
    for (const file of routeFiles) {
        const p = routePath(file);
        // root /api/v1 is the index; allow either the exact path or an obvious mention
        const mentioned =
            doc.includes(p) || (p === "/api/v1" && doc.includes("/api/v1"));
        if (!mentioned) missing.push(p);
    }

    assert.deepEqual(
        missing,
        [],
        `Undocumented v1 routes (add to content/docs/api.md):\n${missing.join("\n")}`,
    );
});
