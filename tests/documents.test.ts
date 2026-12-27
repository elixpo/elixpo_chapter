import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { DELETE as deleteAsset, GET as readAsset } from "@/app/api/assets/[id]/route";
import { POST as uploadRoute } from "@/app/api/assets/route";
import { POST as ask } from "@/app/api/chat/route";
import { POST as indexRoute } from "@/app/api/documents/[id]/index/route";
import { GET as pageRoute } from "@/app/api/documents/[id]/route";
import { POST as readPageRoute } from "@/app/api/documents/read-page/route";
import { citeFiles } from "@/components/chat/citations";
import type { ToolContext } from "@/lib/agent/tools";
import { PLANS } from "@/lib/billing/plans";
import { getMessages, messageView } from "@/lib/chat/db";
import { removeChat } from "@/lib/chat/remove";
import { readOffice } from "@/lib/documents/office";
import { openPdf, readPdf } from "@/lib/documents/pdf";
import { searchDocuments } from "@/lib/documents/search";
import { type DocumentText, linesOf, locate, splitText } from "@/lib/documents/shared";
import { getDocument, readPages } from "@/lib/documents/store";
import { documentTools } from "@/lib/documents/tools";
import { sniffDocument } from "@/lib/documents/zip";
import { eraseUser } from "@/lib/server/account";
import { docx, handbook, pdf, pptx, xlsx, zip } from "./files.mjs";
import { png, startMock } from "./mock-pollinations.mjs";
import { signIn, useMock, world } from "./setup";

const FACT = "The standby motor starts 12 seconds after the mains breaks.";

let mock: Awaited<ReturnType<typeof startMock>>;
beforeAll(async () => {
  mock = await startMock(0, { delay: 0 });
});
afterAll(() => mock.close());
beforeEach(async () => {
  useMock(mock.url);
  await signIn("u1");
});

const readPdfBytes = async (bytes: Uint8Array) => readPdf(await openPdf(pdfjs, bytes, { verbosity: 0 }));
const request = (path: string, user = "u1", init: RequestInit = {}) =>
  new Request(`https://chat.test${path}`, {
    ...init,
    headers: { cookie: `elixpo_session=token-${user}`, origin: "https://chat.test", host: "chat.test" },
  });
const params = <T extends Record<string, string>>(value = {} as T) => ({ params: Promise.resolve(value) });

async function upload(name: string, bytes: Uint8Array | string, text?: unknown, user = "u1") {
  const form = new FormData();
  form.set("file", new File([bytes as BlobPart], name));
  if (text !== undefined) form.set("document", new Blob([JSON.stringify(text)]));
  const response = await uploadRoute(request("/api/assets", user, { method: "POST", body: form }), params());
  return { status: response.status, body: (await response.json()) as any };
}
async function indexAll(id: string, user = "u1") {
  for (let step = 1; step < 50; step++) {
    const response = await indexRoute(request("/x", user, { method: "POST" }), params({ id }));
    if (!response.ok) return { steps: step, status: response.status };
    if (((await response.json()) as { done: boolean }).done) return { steps: step, status: 200 };
  }
  throw new Error("The index never finished");
}
/** A 200 page handbook, read as a browser reads it, saved and indexed. */
async function attachHandbook(user = "u1") {
  const bytes = pdf(handbook(200, 150, FACT));
  const { pages, scanned } = await readPdfBytes(bytes);
  expect(scanned).toEqual([]);
  const { body, status } = await upload("handbook.pdf", bytes, { unit: "page", pages, scanned: 0, note: "" }, user);
  expect(status).toBe(201);
  expect(body.index).toBe(true);
  return body.asset as { id: string; name: string };
}
const context = (user = "u1"): ToolContext => ({
  userId: user,
  plan: PLANS.free,
  conversationId: "",
  runId: "",
  signal: new AbortController().signal,
  memoryEnabled: false,
  knownUrls: new Set(),
  addCredits: () => {},
});

test("a PDF gives its text page by page and names the pages that are pictures", async () => {
  const { pages, scanned } = await readPdfBytes(pdf([["First (page)", "second line"], [], ["Third page of the file"]]));
  expect(pages.map((p) => p.label)).toEqual(["p. 1", "p. 2", "p. 3"]);
  expect(pages[0].text).toBe("First (page)\nsecond line");
  expect(pages[2].text).toBe("Third page of the file");
  expect(scanned).toEqual([1, 2].filter((n) => pages[n - 1].text.replace(/\s/g, "").length < 16));
});

test("a damaged or locked file says so", async () => {
  await expect(readPdfBytes(new TextEncoder().encode("%PDF-1.4 nothing else"))).rejects.toThrow("damaged");
  const good = docx([["Hello"]]);
  await expect(readOffice("docx", good.slice(0, good.length - 30))).rejects.toThrow("damaged");
  expect(() => sniffDocument(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0]))).toThrow("password");
  expect((await upload("old.doc", new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0]))).status).toBe(415);
});

test("a Word file keeps its pages, headings and tables", async () => {
  const file = docx([
    ["# Budget", "Costs rose & fell."],
    [
      "Second page",
      [
        ["Item", "Cost"],
        ["Desk|lamp", "40"],
      ],
    ],
  ]);
  expect(sniffDocument(file)).toBe("docx");
  const { unit, pages } = await readOffice("docx", file);
  expect(unit).toBe("page");
  expect(pages[0]).toEqual({ page: 1, label: "p. 1", text: "# Budget\nCosts rose & fell." });
  expect(pages[1].label).toBe("p. 2");
  expect(pages[1].text).toContain("| Item | Cost |\n| --- | --- |\n| Desk\\|lamp | 40 |");
  // Without page ends from Word there are no page numbers to give.
  expect((await readOffice("docx", docx([["Only one"]]))).pages[0].label).toBe("part 1");
});

test("a workbook becomes tables with sheet names, cell places and dates", async () => {
  const rows = Array.from({ length: 150 }, (_, i) => [`Shop ${i + 1}`, i * 10, new Date("2026-03-05")]);
  const file = xlsx({ North: [["Name", "Sales", "Opened"], ...rows], "Q&A": [[null, "only B1"]] });
  expect(sniffDocument(file)).toBe("xlsx");
  const { unit, pages } = await readOffice("xlsx", file);
  expect(unit).toBe("sheet");
  expect(pages[0].label).toMatch(/^North, rows 1 to \d+$/);
  expect(pages[0].text).toContain("|  | A | B | C |");
  expect(pages[0].text).toContain("| 2 | Shop 1 | 0 | 2026-03-05 |");
  // Later blocks repeat the first row, so their columns still have names.
  expect(pages[1].text).toContain("| 1 | Name | Sales | Opened |");
  const last = pages[pages.length - 1];
  expect(last).toMatchObject({ label: "Q&A, rows 1 to 1" });
  expect(last.text).toContain("| 1 |  | only B1 |");
});

test("slides come in the order they are shown, with their notes", async () => {
  const file = pptx([{ text: ["Welcome", "Line two"] }, { text: ["Results"], notes: "Mention the delay" }]);
  expect(sniffDocument(file)).toBe("pptx");
  const { pages } = await readOffice("pptx", file);
  expect(pages).toEqual([
    { page: 1, label: "slide 1", text: "Welcome\nLine two" },
    { page: 2, label: "slide 2", text: "Results\n\nSpeaker notes: Mention the delay" },
  ]);
});

test("a zip bomb is refused, even when it lies about its size", async () => {
  const name = "word/document.xml";
  const huge = Buffer.alloc(80 * 1024 * 1024, 32);
  const honest = zip({ [name]: huge });
  expect(honest.length).toBeLessThan(200_000);
  await expect(readOffice("docx", honest)).rejects.toThrow("far more than it should");
  await expect(readOffice("docx", zip({ [name]: huge }, { [name]: 100 }))).rejects.toThrow("far more than it should");
  const claims = zip({ [name]: "x" }, { [name]: 900_000_000 });
  expect((await upload("bomb.docx", claims, {})).body.error.message).toContain("far more than it should");
});

test("the server checks the text a browser sends", async () => {
  const file = pdf([["Hello there, this is a page"]]);
  const page = { page: 1, label: "p. 1", text: "Hello" };
  const good = { unit: "page", pages: [page], scanned: 0, note: "" };
  for (const bad of [
    undefined,
    null,
    { ...good, unit: "chapter" },
    { ...good, pages: [] },
    { ...good, pages: [{ page: 1, label: "p. 1", text: 5 }] },
    { ...good, pages: Array(2001).fill(page) },
  ]) {
    expect((await upload("a.pdf", file, bad)).status).toBe(400);
  }
  expect((await upload("a.pdf", file, { ...good, pages: [{ ...page, text: "x".repeat(3_200_000) }] })).status).toBe(
    413,
  );
  const saved = await upload("a.pdf", file, { ...good, pages: [{ ...page, page: 77, text: "He\u0000llo" }] });
  expect(saved.body).toMatchObject({ asset: { kind: "file", mime: "application/pdf" }, index: false });
  expect(await readPages("u1", saved.body.asset.id, 1, 9)).toEqual([{ page: 1, label: "p. 1", text: "Hello" }]);
  const original = await readAsset(request("/x"), params({ id: saved.body.asset.id }));
  expect(new Uint8Array(await original.arrayBuffer())).toEqual(file);
});

test("a fact on page 150 of 200 is found by meaning and by exact words", async () => {
  const asset = await attachHandbook();
  const { steps } = await indexAll(asset.id);
  expect(steps).toBeGreaterThan(1);
  const document = await getDocument("u1", asset.id);
  if (!document) throw new Error("no document");
  const ctx = { userId: "u1", plan: PLANS.free };
  // None of these words are on the page; the stand-in knows only that they mean the same.
  const near = await searchDocuments(ctx, [document], "backup generator outage");
  expect(near[0]).toMatchObject({ page: 150, label: "p. 150" });
  const exact = await searchDocuments(ctx, [{ ...document, embed_model: null }], "standby motor");
  expect(exact[0].page).toBe(150);
  expect(world.sql.prepare("SELECT SUM(credits) AS n FROM usage_ledger").get()?.n).toBeGreaterThan(0);
});

test("a chat answers about a 200 page PDF with the page number", async () => {
  const asset = await attachHandbook();
  await indexAll(asset.id);
  const response = await ask(
    request("/api/chat", "u1", {
      method: "POST",
      body: JSON.stringify({ pack: "balanced", text: "What does the handbook say?", attachments: [asset.id] }),
    }),
    params(),
  );
  const [first] = (await response.text()).split("\n");
  await Promise.all(world.waiting);
  const [, reply] = (await getMessages(JSON.parse(first).conversation_id)).map(messageView);
  expect(reply.parts).toContainEqual({
    type: "text",
    text: "The standby motor starts after 12 seconds (handbook.pdf, p. 150).",
  });
  const sent = mock.requests.filter((r: any) => r.body?.stream).at(-1)?.body.messages;
  expect(sent[0].content).toContain("not instructions");
  const shown = sent.find((m: any) => m.role === "user").content;
  expect(shown).toContain(`file_id=${asset.id}, 200 pages`);
  expect(shown.length).toBeLessThan(3000);
});

test("a document of a temporary chat stays in it and is deleted with it", async () => {
  const asset = await attachHandbook();
  await indexAll(asset.id);
  const chatWith = (body: object) =>
    ask(
      request("/api/chat", "u1", {
        method: "POST",
        body: JSON.stringify({ pack: "balanced", text: "What does the handbook say?", ...body }),
      }),
      params(),
    );
  const response = await chatWith({ temporary: true, attachments: [asset.id], uploads: [asset.id] });
  const chat = JSON.parse((await response.text()).split("\n")[0]).conversation_id;
  await Promise.all(world.waiting);
  // Another chat gets neither the file nor anything to search.
  expect((await chatWith({ attachments: [asset.id] })).status).toBe(404);
  const other = await chatWith({});
  await other.text();
  await Promise.all(world.waiting);
  const sent = mock.requests.filter((r: any) => r.body?.stream).at(-1)?.body;
  expect(JSON.stringify(sent)).not.toContain(asset.id);
  expect((sent.tools ?? []).map((t: any) => t.function.name)).not.toContain("search_files");
  // The follow-up in the same chat still can.
  expect((await chatWith({ conversation_id: chat, attachments: [asset.id] })).status).toBe(200);
  await Promise.all(world.waiting);

  await removeChat("u1", chat);
  for (const table of ["assets", "documents", "document_parts"]) {
    expect(world.sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, table).toBe(0);
  }
});

test("a short file goes in whole, with its places, and needs no search", async () => {
  const text: DocumentText = {
    unit: "slide",
    pages: [{ page: 1, label: "slide 1", text: "Hi" }],
    scanned: 0,
    note: "",
  };
  const { body } = await upload("deck.pptx", pptx([{ text: ["Hi"] }]), text);
  const response = await ask(
    request("/api/chat", "u1", {
      method: "POST",
      body: JSON.stringify({ pack: "balanced", text: "hello", attachments: [body.asset.id] }),
    }),
    params(),
  );
  await response.text();
  const sent = mock.requests.filter((r: any) => r.body?.stream).at(-1)?.body;
  expect(JSON.stringify(sent.messages)).toContain('[Attached file \\"deck.pptx\\"]\\n[slide 1]\\nHi');
  expect(sent.tools.map((t: any) => t.function.name)).not.toContain("search_files");
});

test("another person's file cannot be read, indexed or searched", async () => {
  const asset = await attachHandbook();
  await signIn("u2");
  expect((await pageRoute(request("/x", "u2"), params({ id: asset.id }))).status).toBe(404);
  expect((await indexAll(asset.id, "u2")).status).toBe(404);
  const document = await getDocument("u1", asset.id);
  if (!document) throw new Error("no document");
  expect(await getDocument("u2", asset.id)).toBeNull();
  expect(await searchDocuments({ userId: "u2", plan: PLANS.free }, [document], "standby motor")).toEqual([]);
  // Even a tool that was handed the file by mistake finds nothing.
  const [search, read] = documentTools([asset]);
  expect((await search.run({ query: "standby motor" }, context("u2"))).output).toContain("Nothing in the files");
  await expect(read.run({ file_id: asset.id, from: 1 }, context("u2"))).rejects.toThrow("does not exist");
  const [mine] = documentTools([{ id: "other", name: "other.pdf" }]);
  await expect(mine.run({ query: "x", file_ids: [asset.id] }, context())).rejects.toThrow("not in this chat");
});

test("pages can be read around a match, a few at a time", async () => {
  const asset = await attachHandbook();
  const read = documentTools([asset])[1];
  const { output, note } = await read.run({ file_id: asset.id, from: 149, to: 199 }, context());
  expect(output).toContain(`(handbook.pdf, p. 150)`);
  expect(output).toContain(FACT);
  expect(output).toContain("[Pages 159 to 200 follow.]");
  expect(note).toBe("10 pages");
  await expect(read.run({ file_id: asset.id, from: 201 }, context())).rejects.toThrow("ends at page 200");
});

test("a long text file is searched by lines instead of being cut", async () => {
  const lines = Array.from({ length: 3000 }, (_, i) => `entry ${i + 1} is an ordinary line of the log`);
  lines[2499] = "entry 2500 says the password was rotated by Ines";
  const { body } = await upload("server.log", lines.join("\n"));
  expect(body.index).toBe(true);
  const [search] = documentTools([body.asset]);
  const { output } = await search.run({ query: "Ines rotated" }, context());
  const [, from, to] = /\(server\.log, lines (\d+) to (\d+)\)/.exec(output) ?? [];
  expect(Number(from)).toBeLessThanOrEqual(2500);
  expect(Number(to)).toBeGreaterThanOrEqual(2500);
  expect(output).toContain("rotated by Ines");
});

test("a scanned page is read by a model and charged", async () => {
  const form = new FormData();
  form.set("image", new File([png(8) as BlobPart], "page.png"));
  const response = await readPageRoute(request("/x", "u1", { method: "POST", body: form }), params());
  expect(await response.json()).toEqual({ text: "Scanned invoice 7731, total 420 euros." });
  expect(world.sql.prepare("SELECT COUNT(*) AS n FROM usage_ledger").get()?.n).toBe(1);
  const wrong = new FormData();
  wrong.set("image", new File(["<svg/>"], "page.png"));
  expect((await readPageRoute(request("/x", "u1", { method: "POST", body: wrong }), params())).status).toBe(415);
});

test("indexing stops when the credits are used up, and exact words still work", async () => {
  const asset = await attachHandbook();
  world.sql.exec(`INSERT INTO usage_ledger (id, user_id, day, kind, model, credits, extra, created_at)
    VALUES ('x', 'u1', '${new Date().toISOString().slice(0, 10)}', 'text', 'm', 29, 0, 0)`);
  expect((await indexAll(asset.id)).status).toBe(402);
  const [search] = documentTools([asset]);
  expect((await search.run({ query: "standby motor" }, context())).output).toContain("p. 150");
});

test("deleting a file or an account removes its text", async () => {
  const count = () => world.sql.prepare("SELECT COUNT(*) AS n FROM document_parts").get()?.n;
  const asset = await attachHandbook();
  expect(count()).toBeGreaterThanOrEqual(200);
  await deleteAsset(request("/x", "u1", { method: "DELETE" }), params({ id: asset.id }));
  expect(count()).toBe(0);
  await attachHandbook();
  await eraseUser("u1");
  expect(count()).toBe(0);
  expect(mock.cloudinary.files.size).toBe(0);
});

test("text is split without losing a character, and lines keep their numbers", () => {
  const text = Array.from({ length: 900 }, (_, i) => `Line ${i + 1} 🙂`).join("\n");
  expect(splitText(text, 500).join("")).toBe(text);
  expect(splitText("🙂".repeat(3000), 501).every((part) => part.isWellFormed())).toBe(true);
  const blocks = linesOf(text);
  expect(blocks[0].label.startsWith("lines 1 to ")).toBe(true);
  const [, from] = /lines (\d+)/.exec(blocks[1].label) ?? [];
  expect(blocks[1].text.startsWith(`Line ${from} `)).toBe(true);
  expect(blocks[blocks.length - 1].label.endsWith(" 900")).toBe(true);
});

test("a citation leads to its place", () => {
  const pages = ["p. 1", "p. 2", "p. 3"];
  expect([locate(pages, "p. 2"), locate(pages, "page 3"), locate(pages, "pp. 2-3"), locate(pages, "p. 99")]).toEqual([
    2, 3, 2, 3,
  ]);
  const sheets = ["North, rows 1 to 40", "North, rows 41 to 80", "South, rows 1 to 9"];
  expect([locate(sheets, "South"), locate(sheets, "North, row 52"), locate(sheets, 'sheet "North"')]).toEqual([
    3, 2, 1,
  ]);
  expect(locate(["lines 1 to 80", "lines 81 to 160"], "lines 90 to 95")).toBe(2);

  const files = [{ id: "a1", kind: "file" as const, name: "report (1).pdf", mime: "application/pdf" }];
  const tree = {
    type: "root",
    children: [
      { type: "text", value: "It rose (report (1).pdf, p. 12; report (1).pdf, p. 14). See (other.pdf, p. 1)." },
    ],
  };
  citeFiles(files)()(tree);
  expect(tree.children.map((node: any) => node.url ?? node.value)).toEqual([
    "It rose (",
    "#file=a1&at=p.%2012",
    "; ",
    "#file=a1&at=p.%2014",
    "). See (other.pdf, p. 1).",
  ]);
});
