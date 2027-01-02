import { nanoid } from "nanoid";
import type { AssetRef } from "@/lib/agent/events";
import type { Media } from "@/lib/agent/pollinations";
import { documentType } from "@/lib/documents/shared";
import { type CloudAccount, destroy, download, platformAccount, type ResourceType, upload } from "./cloudinary";
import { connectedAccount } from "./cloudinary-connection";
import { getDb } from "./env";
import { HttpError } from "./http";

export interface AssetRow {
  id: string;
  user_id: string;
  conversation_id: string | null;
  project_id: string | null;
  kind: AssetRef["kind"];
  origin: "upload" | "generated";
  name: string;
  mime: string;
  size: number;
  storage: "inline" | "platform" | "personal";
  cloud_name: string | null;
  storage_key: string;
  prompt: string | null;
  model: string | null;
  params: string | null;
  text_content: string | null;
  created_at: number;
  /** Belongs to a temporary chat and is deleted with it. */
  temporary: number;
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
};

const baseMime = (mime: string) => mime.split(";")[0].trim().toLowerCase();

/** One byte range of a file, null for the whole file, or "invalid" when it starts past the end. */
export function parseRange(header: string | null, size: number): { offset: number; length: number } | null | "invalid" {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (!match || (!match[1] && !match[2])) return null;
  const offset = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return offset > end ? "invalid" : { offset, length: end - offset + 1 };
}

export const kindOf = (mime: string): AssetRef["kind"] => {
  const family = baseMime(mime).split("/")[0];
  return family === "image" || family === "video" || family === "audio" ? family : "file";
};

export const assetRef = (row: AssetRow): AssetRef => ({
  id: row.id,
  kind: row.kind,
  name: row.name,
  mime: row.mime,
  ...(row.prompt ? { prompt: row.prompt } : {}),
});

const resourceType = (kind: AssetRef["kind"]): ResourceType =>
  kind === "image" ? "image" : kind === "file" ? "raw" : "video";

export interface StorageTarget {
  storage: "platform" | "personal";
  account: CloudAccount;
}

/** Where a person's new files go. Fails when their own Cloudinary is chosen but broken: it never falls back to ours. */
export async function storageTarget(userId: string): Promise<StorageTarget> {
  const personal = await connectedAccount(userId);
  return personal
    ? { storage: "personal", account: personal }
    : { storage: "platform", account: await platformAccount() };
}

export async function saveAsset(input: {
  userId: string;
  media: Media;
  origin: AssetRow["origin"];
  target?: StorageTarget;
  name?: string;
  conversationId?: string | null;
  projectId?: string | null;
  prompt?: string;
  model?: string;
  params?: Record<string, unknown>;
  textContent?: string | null;
}): Promise<AssetRow> {
  const id = nanoid();
  const mime = baseMime(input.media.mime);
  const kind = kindOf(mime);
  const row: AssetRow = {
    id,
    user_id: input.userId,
    conversation_id: input.conversationId ?? null,
    project_id: input.projectId ?? null,
    kind,
    origin: input.origin,
    name: input.name ?? `${id}.${EXTENSIONS[mime] ?? "bin"}`,
    mime,
    size: input.media.bytes.byteLength,
    storage: "inline",
    cloud_name: null,
    storage_key: "",
    prompt: input.prompt ?? null,
    model: input.model ?? null,
    params: input.params ? JSON.stringify(input.params) : null,
    text_content: input.textContent ?? null,
    created_at: Date.now(),
    temporary: 0,
  };
  if (input.conversationId) {
    const chat = await (await getDb())
      .prepare("SELECT temporary FROM conversations WHERE id = ?")
      .bind(input.conversationId)
      .first<{ temporary: number }>();
    if (!chat) throw new HttpError(404, "That chat does not exist.", "not_found");
    row.temporary = chat.temporary;
  }
  // Text lives in the row itself. A PDF or Office file keeps its original beside the text read from it.
  if (kind === "file" && !documentType(mime)) row.size = new TextEncoder().encode(row.text_content ?? "").byteLength;
  else {
    const { storage, account } = input.target ?? (await storageTarget(input.userId));
    const folder = storage === "personal" ? "elixpo-chat" : userFolder(input.userId);
    try {
      const saved = await upload(account, resourceType(kind), `${folder}/${id}`, input.media);
      Object.assign(row, { storage, cloud_name: account.cloudName, storage_key: saved.key, size: saved.size });
    } catch (error) {
      console.error("Saving a file failed", error);
      throw new HttpError(
        502,
        storage === "personal"
          ? "Your Cloudinary did not accept the file. Check its quota, or switch to Elixpo storage in Settings."
          : "The file could not be saved. Try again.",
        "storage_failed",
      );
    }
  }
  await (await getDb())
    .prepare(
      `INSERT INTO assets (id, user_id, conversation_id, project_id, kind, origin, name, mime, size, storage,
         cloud_name, storage_key, prompt, model, params, text_content, created_at, temporary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(...Object.values(row))
    .run();
  return row;
}

/** Everything of one person in Elixpo's account sits here, so it can be erased together. */
export const userFolder = (userId: string) => `elixpo-chat/${userId.replace(/[^\w-]/g, "_")}`;

export async function getAsset(userId: string, id: string): Promise<AssetRow> {
  const row = await (await getDb())
    .prepare("SELECT * FROM assets WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<AssetRow>();
  if (!row) throw new HttpError(404, "That file does not exist.", "not_found");
  return row;
}

export async function getAssets(userId: string, ids: string[]): Promise<AssetRow[]> {
  return Promise.all(ids.map((id) => getAsset(userId, id)));
}

/** The stored file, or part of it. */
export async function openAsset(row: AssetRow, range?: { offset: number; length: number }): Promise<Response> {
  if (row.storage === "inline") {
    const bytes = new TextEncoder().encode(row.text_content ?? "");
    return new Response(range ? bytes.slice(range.offset, range.offset + range.length) : bytes, {
      status: range ? 206 : 200,
    });
  }
  const response = await download(
    {
      cloudName: row.cloud_name ?? "",
      type: resourceType(row.kind),
      key: row.storage_key,
      secret: row.storage === "platform" ? (await platformAccount()).apiSecret : undefined,
    },
    range,
  );
  if (response.ok) return response;
  console.error(`Cloudinary answered HTTP ${response.status} for asset ${row.id}`);
  throw response.status === 404
    ? new HttpError(404, "That file is no longer stored.", "not_found")
    : new HttpError(502, "That file cannot be opened right now. Try again.", "storage_failed");
}

export async function readMedia(row: AssetRow): Promise<Media> {
  return { bytes: await (await openAsset(row)).arrayBuffer(), mime: row.mime };
}

export async function deleteAsset(userId: string, id: string): Promise<void> {
  const row = await getAsset(userId, id);
  if (row.storage !== "inline") {
    const account =
      row.storage === "platform" ? await platformAccount() : await connectedAccount(userId, { includeDisabled: true });
    // After a disconnect we may no longer touch the file. It stays in its owner's Cloudinary.
    if (account?.cloudName === row.cloud_name) {
      await destroy(account, resourceType(row.kind), row.storage_key).catch((error) => {
        console.error("Deleting a file failed", error);
        throw new HttpError(502, "The file could not be deleted. Try again.", "storage_failed");
      });
    }
  }
  await (await getDb()).prepare("DELETE FROM assets WHERE id = ?").bind(id).run();
}

export function toDataUri(media: Media): string {
  const bytes = new Uint8Array(media.bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:${media.mime};base64,${btoa(binary)}`;
}
