import type { Media } from "@/lib/agent/pollinations";
import { base64Url } from "./crypto";
import { getEnv } from "./env";

/** Elixpo's account signs with a key. A connected one uses its OAuth token. */
export type CloudAccount =
  { cloudName: string; apiKey: string; apiSecret: string } | { cloudName: string; oauthToken: string };

export type ResourceType = "image" | "video" | "raw";

const isConnected = (account: CloudAccount): account is Extract<CloudAccount, { oauthToken: string }> =>
  "oauthToken" in account;

/**
 * Files in Elixpo's account need a signed URL. A connected account's secret is
 * never shared with us, so its files have an unlisted address with a random
 * name instead. Neither address is ever sent to a browser.
 */
const deliveryType = (account: { apiSecret?: string }) => (account.apiSecret ? "authenticated" : "upload");

export async function platformAccount(): Promise<Extract<CloudAccount, { apiKey: string }>> {
  const env = await getEnv();
  if (!env.CLOUDINARY_CLOUD_NAME || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    throw new Error("CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET are not all set");
  }
  return {
    cloudName: env.CLOUDINARY_CLOUD_NAME,
    apiKey: env.CLOUDINARY_API_KEY,
    apiSecret: env.CLOUDINARY_API_SECRET,
  };
}

const host = async (name: "api" | "res") => (await getEnv()).CLOUDINARY_BASE_URL || `https://${name}.cloudinary.com`;

async function sha1(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(value)));
}

async function call(account: CloudAccount, path: string, params: Record<string, string>, file?: Blob) {
  const form = new FormData();
  for (const [key, value] of Object.entries(params)) form.set(key, value);
  if (file) form.set("file", file);
  const headers: Record<string, string> = {};
  if (isConnected(account)) headers.Authorization = `Bearer ${account.oauthToken}`;
  else {
    const signed: Record<string, string> = { ...params, timestamp: String(Math.floor(Date.now() / 1000)) };
    const text = Object.keys(signed)
      .sort()
      .map((key) => `${key}=${signed[key]}`)
      .join("&");
    const signature = await sha1(text + account.apiSecret);
    form.set("timestamp", signed.timestamp);
    form.set("api_key", account.apiKey);
    form.set("signature", Array.from(signature, (b) => b.toString(16).padStart(2, "0")).join(""));
  }
  const response = await fetch(`${await host("api")}/v1_1/${account.cloudName}/${path}`, {
    method: "POST",
    headers,
    body: form,
  });
  if (!response.ok) {
    throw new Error(`Cloudinary ${path}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
  }
  return (await response.json()) as Record<string, any>;
}

/** Stores a file and returns the key it is read back with: `v<version>/<public id>.<format>`. */
export async function upload(account: CloudAccount, type: ResourceType, publicId: string, media: Media) {
  const result = await call(
    account,
    `${type}/upload`,
    { public_id: publicId, type: deliveryType(account as { apiSecret?: string }) },
    new Blob([media.bytes], { type: media.mime }),
  );
  return {
    // Raw files are stored under exactly the name they were given, without a format.
    key: `v${result.version}/${result.public_id}${type === "raw" ? "" : `.${result.format}`}`,
    size: Number(result.bytes) || media.bytes.byteLength,
  };
}

const publicIdOf = (key: string) => key.replace(/^v\d+\//, "").replace(/\.\w+$/, "");

export async function destroy(account: CloudAccount, type: ResourceType, key: string): Promise<void> {
  await call(account, `${type}/destroy`, {
    public_id: publicIdOf(key),
    type: deliveryType(account as { apiSecret?: string }),
    invalidate: "true",
  });
}

/** Fetches the original file, or part of it. `secret` signs files in Elixpo's account. */
export async function download(
  file: { cloudName: string; type: ResourceType; key: string; secret?: string },
  range?: { offset: number; length: number },
): Promise<Response> {
  const [version, ...rest] = file.key.split("/");
  const source = rest.map(encodeURIComponent).join("/");
  // The 8 character form: Cloudinary refuses the longer SHA-256 one unless an account opts in.
  const signature = file.secret ? `s--${base64Url(await sha1(source + file.secret)).slice(0, 8)}--/` : "";
  const delivery = deliveryType({ apiSecret: file.secret });
  return fetch(
    `${await host("res")}/${file.cloudName}/${file.type}/${delivery}/${signature}${version}/${source}`,
    range ? { headers: { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } } : undefined,
  );
}

/** Removes every file under a prefix in Elixpo's account. */
export async function destroyFolder(prefix: string): Promise<void> {
  const account = await platformAccount();
  const authorization = `Basic ${btoa(`${account.apiKey}:${account.apiSecret}`)}`;
  for (const type of ["image", "video", "raw"] as const) {
    let cursor = "";
    do {
      const query = new URLSearchParams({ prefix, ...(cursor ? { next_cursor: cursor } : {}) });
      const response = await fetch(
        `${await host("api")}/v1_1/${account.cloudName}/resources/${type}/authenticated?${query}`,
        { method: "DELETE", headers: { Authorization: authorization } },
      );
      if (!response.ok) throw new Error(`Cloudinary delete ${type} ${prefix}: HTTP ${response.status}`);
      cursor = ((await response.json()) as { next_cursor?: string }).next_cursor ?? "";
    } while (cursor);
  }
}

/** Confirms that a token can really use the cloud it claims. */
export async function verifyAccount(account: Extract<CloudAccount, { oauthToken: string }>): Promise<void> {
  const response = await fetch(`${await host("api")}/v1_1/${account.cloudName}/resources/image?max_results=1`, {
    headers: { Authorization: `Bearer ${account.oauthToken}` },
  });
  if (!response.ok) throw new Error(`Cloudinary refused the connection: HTTP ${response.status}`);
}
