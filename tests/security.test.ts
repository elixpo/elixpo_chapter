import { afterEach, expect, test, vi } from "vitest";
import { publicUrl, readPage } from "@/lib/agent/web";
import { safeNext } from "@/lib/auth/accounts";
import { ftsQuery } from "@/lib/chat/db";
import { hmacSha256Hex, verifyWebhook } from "@/lib/server/crypto";
import { parseRange } from "@/lib/server/storage";
import { checkUpload } from "@/lib/server/uploads";

afterEach(() => vi.unstubAllGlobals());
const bytes = (value: string) => Uint8Array.from(value, (c) => c.charCodeAt(0));

test.each([
  "http://localhost/",
  "http://127.0.0.1/",
  "http://2130706433/",
  "http://0x7f.1/",
  "http://[::1]/",
  "http://169.254.169.254/latest/meta-data",
  "http://db.internal/",
  "http://user:pass@example.com/",
  "http://example.com:8080/",
  "http://localhost./",
  "file:///etc/passwd",
  "javascript:alert(1)",
])("the page reader refuses %s", (url) => {
  expect(() => publicUrl(url)).toThrow();
});

test("a redirect to a private address is refused", async () => {
  const fetcher = vi.fn(
    async () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }),
  );
  vi.stubGlobal("fetch", fetcher);
  await expect(readPage("https://example.com/", new AbortController().signal)).rejects.toThrow("Only public");
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("sign-in returns only to this site", () => {
  expect(safeNext("/projects/1?x=2")).toBe("/projects/1?x=2");
  for (const bad of ["//evil.com", "/\\evil.com", "https://evil.com", "/a\n", null])
    expect(safeNext(bad)).toBe("/chat/new");
});

test("an upload is typed by its contents", () => {
  expect(checkUpload("a.txt", "text/plain", bytes("\x89PNG\r\n\x1a\n1234")).mime).toBe("image/png");
  expect(checkUpload("page.html", "text/html", bytes("<script>1</script>")).mime).toBe("text/plain");
  expect(() => checkUpload("a.png", "image/png", bytes("\x7fELF binary"))).toThrow();
  expect(() => checkUpload("a.svg", "image/svg+xml", bytes("<svg/>"))).toThrow();
  expect(() => checkUpload("a.txt", "text/plain", new Uint8Array())).toThrow("empty");
});

test("webhook signatures: valid, rotated, altered and old", async () => {
  const now = 1_800_000_000;
  const good = await hmacSha256Hex("secret", `${now}.{}`);
  const check = (header: string, body = "{}", at = now) => verifyWebhook("secret", String(now), header, body, at);
  expect(await check(`sha256=${good}`)).toBe(true);
  expect(await check(`sha256=${"0".repeat(64)}, sha256=${good}`)).toBe(true);
  expect(await check(`sha256=${good}`, "{ }")).toBe(false);
  expect(await check(`sha256=${good}`, "{}", now + 301)).toBe(false);
  expect(await verifyWebhook("secret", null, null, "{}")).toBe(false);
});

test("search text cannot inject query operators", () => {
  expect(() => ftsQuery('a" OR * NEAR(')).not.toThrow();
  expect(ftsQuery('"')).toBe("");
});

test("byte ranges", () => {
  expect(parseRange(null, 10)).toBeNull();
  expect(parseRange("bytes=0-", 10)).toEqual({ offset: 0, length: 10 });
  expect(parseRange("bytes=2-4", 10)).toEqual({ offset: 2, length: 3 });
  expect(parseRange("bytes=-3", 10)).toEqual({ offset: 7, length: 3 });
  expect(parseRange("bytes=10-", 10)).toBe("invalid");
});
