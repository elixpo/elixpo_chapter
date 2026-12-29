// Screenshots and clipboard images, taken with the system's own tools.

import { execFile } from "child_process";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import type { NewItem } from "./attach";

const MAX_BYTES = 10_000_000;

/** Runs a program without a shell; rejects when it is missing or fails. */
function run(command: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: "buffer", maxBuffer: MAX_BYTES, cwd: os.tmpdir() }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

function imageItem(label: string, bytes: Buffer): NewItem {
  return {
    kind: "image",
    uri: vscode.Uri.from({ scheme: "crumb-context", path: `/${label}` }),
    label,
    detail: "image/png",
    text: bytes.toString("base64"),
    mimeType: "image/png",
  };
}

/** Lets the user drag a region; returns the image, or why there is none. */
export async function screenshot(): Promise<NewItem[] | string> {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "crumb-shot-"));
  const file = path.join(folder, "screenshot.png");
  const tools: (() => Promise<unknown>)[] =
    process.platform === "darwin"
      ? [() => run("screencapture", ["-i", file])]
      : process.platform === "linux"
        ? [
            () => run("gnome-screenshot", ["-a", "-f", file]),
            () => run("spectacle", ["-r", "-b", "-n", "-o", file]),
            async () => {
              const region = (await run("slurp", [])).toString().trim();
              await run("grim", ["-g", region, file]);
            },
            () => run("import", [file]),
          ]
        : [];
  try {
    for (const tool of tools) {
      try {
        await tool();
        break;
      } catch (error) {
        if (!missing(error)) {
          break;
        }
      }
    }
    const bytes = await fs.readFile(file).catch(() => undefined);
    if (!bytes?.length) {
      return "No screenshot was taken. Install gnome-screenshot, spectacle or grim and slurp, or paste an image into the message box.";
    }
    return bytes.length > MAX_BYTES ? "That screenshot is larger than 10 MB." : [imageItem("screenshot", bytes)];
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

/** The image on the Linux clipboard. */
export async function clipboardImage(): Promise<NewItem[] | string> {
  const tools: [string, string[]][] = [
    ["wl-paste", ["--type", "image/png"]],
    ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]],
  ];
  for (const [command, args] of tools) {
    const bytes = await run(command, args).catch(() => undefined);
    if (bytes?.subarray(1, 4).toString() === "PNG") {
      return [imageItem("clipboard image", bytes)];
    }
  }
  return "There is no image on the clipboard, or wl-paste and xclip are not installed.";
}
