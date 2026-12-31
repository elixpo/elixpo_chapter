import assert from "node:assert/strict";
import test from "node:test";
import {
    matchesTopicTag,
    normalizeTopicTag,
    normalizeTopicTags,
} from "../lib/topicFilters.js";

test("normalizeTopicTag decodes, trims, strips hash, and lowercases", () => {
    assert.equal(normalizeTopicTag("  #Next%2ejs  "), "next.js");
    assert.equal(normalizeTopicTag("C++"), "c++");
    assert.equal(normalizeTopicTag("%2Fapi%2Fv1"), "/api/v1");
    assert.equal(normalizeTopicTag("  JavaScript  "), "javascript");
    assert.equal(normalizeTopicTag("#Web-Dev"), "web-dev");
});

test("normalizeTopicTag rejects malformed or unsafe values", () => {
    assert.equal(normalizeTopicTag("%"), "");
    assert.equal(normalizeTopicTag("%E0%A4%A"), "");
    assert.equal(normalizeTopicTag("<script>"), "");
    assert.equal(normalizeTopicTag("tag<1>"), "");
    assert.equal(normalizeTopicTag("   "), "");
    assert.equal(normalizeTopicTag("#"), "");
    assert.equal(normalizeTopicTag("a".repeat(51)), "");
    assert.equal(normalizeTopicTag("line\nbreak"), "");
});

test("normalizeTopicTag accepts max-length and boundary-safe values", () => {
    const fifty = "a".repeat(50);
    assert.equal(normalizeTopicTag(fifty), fifty);
    assert.equal(normalizeTopicTag(` #${fifty} `), fifty);
    assert.equal(normalizeTopicTag("a-b_c.d+e"), "a-b_c.d+e");
});

test("normalizeTopicTags dedupes normalized values and respects limit", () => {
    assert.deepEqual(
        normalizeTopicTags(
            ["AI", "#ai", "Next.js", "next%2ejs", "web", "extra"],
            { limit: 3 },
        ),
        ["ai", "next.js", "web"],
    );
});

test("normalizeTopicTags ignores invalid entries and keeps order", () => {
    assert.deepEqual(
        normalizeTopicTags(
            ["", "  ", "%", "<bad>", "Rust", "#rust", "Go", "go"],
            { limit: 10 },
        ),
        ["rust", "go"],
    );
});

test("normalizeTopicTags handles non-array input", () => {
    assert.deepEqual(normalizeTopicTags(null), []);
    assert.deepEqual(normalizeTopicTags(undefined), []);
    assert.deepEqual(normalizeTopicTags("rust"), []);
});

test("matchesTopicTag compares normalized topic values", () => {
    assert.equal(matchesTopicTag("Next.js", "#next%2ejs"), true);
    assert.equal(matchesTopicTag("nextjs", "next.js"), false);
    assert.equal(matchesTopicTag("%", "next.js"), false);
    assert.equal(matchesTopicTag("AI", "ai"), true);
});
