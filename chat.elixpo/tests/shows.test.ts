import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { GET as readFile } from "@/app/api/shows/[id]/[file]/route";
import { GET as list, POST as publish } from "@/app/api/shows/route";
import { getShow } from "@/lib/shows";
import { articleText, checkScript, parseFeed, readJson, timeline } from "../scripts/shows/text.mjs";
import { png, startMock, wav } from "./mock-pollinations.mjs";
import { useMock, world } from "./setup";

let mock: Awaited<ReturnType<typeof startMock>>;
beforeAll(async () => {
  mock = await startMock(0);
});
afterAll(() => mock.close());
beforeEach(() => {
  useMock(mock.url);
  world.env.CRON_SECRET = "secret";
});

const episode = {
  kind: "news",
  day: "2026-12-23",
  title: "A bridge opens",
  summary: "The bridge opened on Tuesday.",
  sourceUrl: "https://example.com/bridge",
  sourceName: "Example",
  duration: 60,
  lines: [{ speaker: "Liza", text: "A bridge has opened.", start: 0 }],
  images: [
    { alt: "A bridge", start: 0 },
    { alt: "A river", start: 30 },
  ],
};
function send(change = {}, { secret = "secret", replace = false } = {}) {
  const form = new FormData();
  form.set("episode", JSON.stringify({ ...episode, ...change }));
  if (replace) form.set("replace", "true");
  form.set("audio", new Blob([new Uint8Array(wav())], { type: "audio/mpeg" }), "audio.mp3");
  for (const index of [0, 1]) form.set(`image${index}`, new Blob([new Uint8Array(png(8))], { type: "image/png" }), "i");
  return publish(
    new Request("https://chat.test/api/shows", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
      body: form,
    }),
  );
}

test("the job publishes an episode once, and its files are public", async () => {
  expect((await send({}, { secret: "wrong" })).status).toBe(401);
  expect((await send()).status).toBe(201);
  expect((await send({ title: "Again" })).status).toBe(409);
  expect((await getShow("news"))?.title).toBe("A bridge opens");
  expect((await send({ title: "Corrected" }, { replace: true })).status).toBe(201);
  expect((await getShow("news", "2026-12-23"))?.title).toBe("Corrected");

  const open = (file: string, headers = {}) =>
    readFile(new Request("https://chat.test/x", { headers }), {
      params: Promise.resolve({ id: "news-2026-12-23", file }),
    });
  const audio = await open("audio", { range: "bytes=0-3" });
  expect([audio.status, await audio.text()]).toEqual([206, "RIFF"]);
  expect((await open("1")).headers.get("content-type")).toBe("image/png");
  expect((await open("2")).status).toBe(404);

  const response = await list(new Request("https://chat.test/api/shows?kind=news"));
  expect(JSON.stringify(await response.json())).not.toContain("elixpochat/");
});

test("an episode with a bad source, day or picture count is refused", async () => {
  for (const change of [{ sourceUrl: "javascript:alert(1)" }, { day: "2026-13-45" }, { images: [] }, { lines: [] }]) {
    expect((await send(change)).status).toBe(400);
  }
  expect(await getShow("news")).toBeNull();
});

test("feeds keep the published title and link", () => {
  const xml = `<rss><channel><title>Feed</title>
    <item><title><![CDATA[Tom &amp; Ana's <b>boat</b>]]></title><link>https://example.com/a?x=1&amp;at_medium=RSS&amp;y=2</link>
      <description>&lt;p&gt;About it&lt;/p&gt;</description><pubDate>Wed, 23 Dec 2026 01:00:00 GMT</pubDate></item>
    <item><title>No link</title></item></channel></rss>`;
  expect(parseFeed(xml, "Example")).toEqual([
    {
      title: "Tom & Ana's boat",
      url: "https://example.com/a?x=1&y=2",
      source: "Example",
      about: "About it",
      at: Date.UTC(2026, 11, 23, 1),
    },
  ]);
});

test("an article is reduced to its paragraphs", () => {
  const p = (n: number) => `<p>Paragraph ${n} is long enough to be part of the article.</p>`;
  const text = articleText(`<nav><p>Menu</p></nav><script>var x="<p>"</script>${p(1)}${p(2)}${p(3)}`);
  expect(text.split("\n")).toHaveLength(3);
  expect(text).not.toContain("Menu");
});

test("a script is checked before anything is recorded", () => {
  const words = (n: number) => Array(n).fill("word").join(" ");
  const segment = (n: number) => ({ picture: "A river", lines: [{ speaker: "liza", text: words(n) }] });
  const script = (...segments: object[]) => ({ title: "T", summary: "S", segments });
  expect(checkScript(script(segment(100), segment(100)), "news").segments[0].lines[0].speaker).toBe("Liza");
  expect(() => checkScript(script(segment(200)), "news")).toThrow("2 to 5 segments");
  expect(() => checkScript(script(segment(10), segment(10)), "news")).toThrow("20 words");
  expect(() => checkScript(script(segment(100), segment(100)), "podcast")).toThrow("Speakers");
  expect(readJson('Here it is:\n```json\n{"a": 1}\n```')).toEqual({ a: 1 });
});

test("each picture starts with the first line of its segment", () => {
  const line = (text: string) => ({ speaker: "Liza", text });
  const segments = [
    { picture: "one", lines: [line("a"), line("b")] },
    { picture: "two", lines: [line("c")] },
  ];
  expect(timeline(segments, [2, 3, 4])).toEqual({
    lines: [
      { ...line("a"), start: 0 },
      { ...line("b"), start: 2 },
      { ...line("c"), start: 5 },
    ],
    images: [
      { alt: "one", start: 0 },
      { alt: "two", start: 5 },
    ],
    duration: 9,
  });
});
