import { parseParts } from "@/lib/chat/db";
import { readFile, run, textOf, writeFile } from "@/lib/sandbox/client";
import { discard, openSandbox, type SandboxRow } from "@/lib/sandbox/lifecycle";
import { PYTHON_RUNNER } from "@/lib/sandbox/python-runner";
import { getDb, getEnv } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { type AssetRow, assetRef, openAsset, saveAsset } from "@/lib/server/storage";
import { checkUpload } from "@/lib/server/uploads";
import type { AgentEvent } from "./events";
import type { Tool, ToolContext } from "./tools";

const MB = 1024 * 1024;
const MAX_CODE = 60_000;
const IN = { files: 20, bytes: 25 * MB };
const OUT = { files: 8, bytes: 10 * MB };
/** How long the sandbox waits for the next run before its variables are gone. */
const LEASE_SECONDS = 300;
/** The most that waiting time costs: 300 seconds of 2 processors and 2 GB. */
const RUN_CREDITS = 3;

/** A file name that is safe in a folder and unlike the ones taken. */
export function fileName(name: string, taken: Set<string>): string {
  const clean =
    name
      .split(/[\\/]/)
      .pop()!
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .replace(/^\.+/, "")
      .slice(-120) || "file";
  const dot = clean.lastIndexOf(".");
  const [stem, end] = dot > 0 ? [clean.slice(0, dot), clean.slice(dot)] : [clean, ""];
  let free = clean;
  for (let n = 2; taken.has(free.toLowerCase()); n++) free = `${stem}-${n}${end}`;
  taken.add(free.toLowerCase());
  return free;
}

/** Everything attached to or made in this chat, and the files of its project. */
async function chatFiles(ctx: ToolContext): Promise<AssetRow[]> {
  const db = await getDb();
  const { results: messages } = await db
    .prepare(
      "SELECT * FROM messages WHERE conversation_id = ? AND hidden = 0 AND parts IS NOT NULL ORDER BY created_at DESC LIMIT 200",
    )
    .bind(ctx.conversationId)
    .all<any>();
  const ids = messages.flatMap((row) => parseParts(row).flatMap((p) => (p.type === "asset" ? [p.asset.id] : [])));
  const { results } = await db
    .prepare(
      `SELECT * FROM assets WHERE user_id = ?1 AND kind <> 'video' AND size <= ?2
         AND (conversation_id = ?3 OR id IN (SELECT value FROM json_each(?4))
           OR (?5 IS NOT NULL AND project_id = ?5 AND origin = 'upload'))
       ORDER BY created_at DESC LIMIT ?6`,
    )
    .bind(ctx.userId, IN.bytes, ctx.conversationId, JSON.stringify([...new Set(ids)]), ctx.projectId ?? null, IN.files)
    .all<AssetRow>();
  return results.reverse();
}

interface Placed {
  id: string;
  name: string;
}

const remember = async (row: SandboxRow, placed: Placed[]) => {
  row.files = JSON.stringify(placed);
  await (await getDb()).prepare("UPDATE sandboxes SET files = ? WHERE id = ?").bind(row.files, row.id).run();
};

interface Cell {
  ok: boolean;
  output: string;
  files: { path: string; size: number }[];
  lost?: boolean;
  fresh?: boolean;
}

/** The runner's answer comes from the sandbox, so nothing about it is taken for granted. */
export function parseCell(text: string): Cell | null {
  try {
    const raw = JSON.parse(text.trim().split("\n").pop() ?? "");
    if (typeof raw?.output !== "string") return null;
    const files = (Array.isArray(raw.files) ? raw.files : []).filter(
      (file: any) =>
        typeof file?.path === "string" &&
        Number.isFinite(file.size) &&
        !file.path.startsWith("/") &&
        !file.path.split("/").includes(".."),
    );
    return {
      ok: raw.ok === true,
      output: raw.output.slice(0, 26_000),
      files,
      lost: raw.lost === true,
      fresh: raw.fresh === true,
    };
  } catch {
    return null;
  }
}

const AUDIO: Record<string, string> = { mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg" };

export const pythonTool: Tool = {
  name: "run_python",
  description:
    "Run Python in a private sandbox to calculate, analyse data, draw charts and make or convert files. " +
    "pandas, numpy, matplotlib, openpyxl, pillow and scipy are installed. There is no internet. " +
    "Files attached to or made in this chat are in the working folder under their own names; list the folder if unsure. " +
    "Variables are kept between runs for about five minutes. print() what you need to see. " +
    "Figures you leave open, and pictures, CSV and text files you save in the working folder, are shown to the user. Other file types cannot be returned.",
  parameters: {
    type: "object",
    properties: {
      code: { type: "string" },
      purpose: { type: "string", description: "What this does, in a few words" },
    },
    required: ["code"],
    additionalProperties: false,
  },
  parallel: false,
  available: (ctx) => ctx.sandboxes === true,
  detail: (args) => String(args.purpose ?? ""),
  code: (args) => String(args.code ?? "").slice(0, MAX_CODE),
  async run(args, ctx) {
    const code = typeof args.code === "string" ? args.code : "";
    if (!code.trim()) throw new HttpError(400, "code is required.", "bad_input");
    if (code.length > MAX_CODE) throw new HttpError(400, `code is longer than ${MAX_CODE} characters.`, "bad_input");
    if (ctx.creditsLeft && ctx.creditsLeft() < RUN_CREDITS) {
      throw new HttpError(402, "This would go over the credit limit of the task.", "task_limit");
    }
    const limit = ctx.plan.sandbox.runSeconds;
    const opened = await openSandbox({
      userId: ctx.userId,
      plan: ctx.plan,
      purpose: "python",
      ownerId: ctx.conversationId,
      template: (await getEnv()).SANDBOX_PYTHON_TEMPLATE || "code-interpreter-v1",
      network: null,
      seconds: Math.max(LEASE_SECONDS, limit + 60),
      runId: ctx.runId,
    });
    const { row, machine } = opened;
    ctx.addCredits(opened.credits);
    try {
      const placed = opened.fresh ? [] : (JSON.parse(row.files) as Placed[]);
      const taken = new Set(placed.map((file) => file.name.toLowerCase()));
      if (opened.fresh) await writeFile(machine, ".elixpo/runner.py", PYTHON_RUNNER);
      let room = IN.bytes;
      for (const asset of await chatFiles(ctx)) {
        if (placed.some((file) => file.id === asset.id) || asset.size > room) continue;
        room -= asset.size;
        const name = fileName(asset.name, taken);
        await writeFile(machine, `work/${name}`, await (await openAsset(asset)).arrayBuffer());
        placed.push({ id: asset.id, name });
      }
      await writeFile(machine, ".elixpo/cell.py", code);
      const ran = await run(machine, `mkdir -p work && exec python3 .elixpo/runner.py .elixpo/cell.py ${limit}`, {
        timeoutMs: (limit + 15) * 1000,
        signal: ctx.signal,
      });
      const cell = parseCell(textOf(ran.stdout));
      if (!cell) {
        console.error("The Python runner failed", ran.exitCode, ran.stderr.slice(0, 300));
        throw new HttpError(502, "Python could not be started. Try again.", "sandbox_failed");
      }

      const events: AgentEvent[] = [];
      const notes: string[] = [];
      for (const file of cell.files) {
        const name = file.path.split("/").pop() ?? file.path;
        if (events.length >= OUT.files || file.size > OUT.bytes) {
          notes.push(`${file.path} was not shown: too many or too large.`);
          continue;
        }
        try {
          const bytes = await readFile(machine, `work/${file.path}`, OUT.bytes);
          const { mime, textContent } = checkUpload(name, AUDIO[name.split(".").pop() ?? ""] ?? "", bytes);
          const asset = await saveAsset({
            userId: ctx.userId,
            media: { bytes: bytes.buffer, mime },
            origin: "generated",
            name: fileName(name, new Set()),
            conversationId: ctx.conversationId,
            projectId: ctx.projectId,
            textContent,
          });
          placed.push({ id: asset.id, name: file.path });
          events.push({ type: "asset", asset: assetRef(asset) });
          notes.push(`${file.path} is shown to the user (asset_id ${asset.id}).`);
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          notes.push(`${file.path} could not be shown: ${error.message}`);
        }
      }
      await remember(row, placed);
      if (cell.lost) notes.push("Variables from earlier runs are gone. Files in the folder are still there.");
      else if (opened.fresh) {
        notes.push(`This is a new sandbox. Files in the folder: ${placed.map((f) => f.name).join(", ") || "none"}.`);
      }
      return {
        output: `${cell.ok ? "" : "The program failed.\n"}${cell.output || "(Nothing was printed.)"}${notes.length ? `\n\n${notes.join("\n")}` : ""}`,
        printed: cell.output,
        note: cell.ok ? undefined : "The program stopped with an error",
        events,
      };
    } catch (error) {
      // Stopped or broken half way: what is inside cannot be trusted to be whole.
      await discard(row, ctx.runId).catch((reason) => console.error("Could not stop a sandbox", reason));
      throw error;
    }
  },
};
