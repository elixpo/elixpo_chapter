import { platformAccount, upload } from "@/lib/server/cloudinary";
import { constantTimeEqual } from "@/lib/server/crypto";
import { getDb, getEnv } from "@/lib/server/env";
import { errorResponse, HttpError, json } from "@/lib/server/http";
import { findShow, isShowKind, listShows, type ShowImage, type ShowKind, type ShowLine } from "@/lib/shows";

export async function GET(request: Request) {
  try {
    const kind = new URL(request.url).searchParams.get("kind");
    if (!isShowKind(kind)) throw new HttpError(400, "Choose podcast or news.", "bad_request");
    return json({ shows: await listShows(kind) });
  } catch (error) {
    return errorResponse(error);
  }
}

interface Episode {
  kind: ShowKind;
  day: string;
  title: string;
  summary: string;
  sourceUrl: string;
  sourceName: string;
  duration: number;
  lines: ShowLine[];
  images: { alt: string; start: number }[];
}

const filled = (value: unknown, max: number) => typeof value === "string" && value.trim() !== "" && value.length <= max;
const time = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isWebAddress = (value: string) => {
  try {
    return ["https:", "http:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

function checkEpisode(raw: unknown): Episode {
  const bad = (what: string) => new HttpError(400, `The episode's ${what} is not valid.`, "bad_request");
  let episode: Episode;
  try {
    episode = JSON.parse(String(raw));
  } catch {
    throw bad("description");
  }
  if (!isShowKind(episode?.kind)) throw bad("kind");
  if (!/^\d{4}-\d\d-\d\d$/.test(episode.day) || Number.isNaN(Date.parse(episode.day))) throw bad("day");
  if (!filled(episode.title, 160)) throw bad("title");
  if (!filled(episode.summary, 600)) throw bad("summary");
  if (!filled(episode.sourceName, 80) || !isWebAddress(episode.sourceUrl)) throw bad("source");
  if (!time(episode.duration) || episode.duration < 5) throw bad("duration");
  const { lines, images } = episode;
  if (!Array.isArray(lines) || !lines.length || lines.length > 200) throw bad("script");
  if (!lines.every((l) => filled(l.speaker, 30) && filled(l.text, 2000) && time(l.start))) throw bad("script");
  if (!Array.isArray(images) || images.length < 2 || images.length > 5) throw bad("pictures");
  if (!images.every((i) => filled(i.alt, 400) && time(i.start))) throw bad("pictures");
  return episode;
}

async function fileOf(form: FormData, name: string, types: string[], maxMb: number) {
  const file = form.get(name);
  if (!(file instanceof File) || !types.includes(file.type) || !file.size || file.size > maxMb * 1024 * 1024) {
    throw new HttpError(400, `The file “${name}” is missing or not allowed.`, "bad_request");
  }
  return { bytes: await file.arrayBuffer(), mime: file.type };
}

/** Takes a finished episode from the daily job (scripts/daily-shows.mjs). */
export async function POST(request: Request) {
  try {
    const { CRON_SECRET } = await getEnv();
    const given = request.headers.get("authorization") ?? "";
    if (!CRON_SECRET || !constantTimeEqual(given, `Bearer ${CRON_SECRET}`)) {
      throw new HttpError(401, "This address is for the daily job.", "unauthorized");
    }
    const form = await request.formData();
    const episode = checkEpisode(form.get("episode"));
    const id = `${episode.kind}-${episode.day}`;
    if (form.get("replace") !== "true" && (await findShow(id))) {
      throw new HttpError(409, "This day already has an episode.", "exists");
    }
    const audio = await fileOf(form, "audio", ["audio/mpeg"], 30);
    const pictures = await Promise.all(
      episode.images.map((_, index) => fileOf(form, `image${index}`, ["image/jpeg", "image/png", "image/webp"], 8)),
    );

    // A second run writes to the same names, so a failed one leaves nothing behind.
    const account = await platformAccount();
    const folder = `elixpochat/shows/${id}`;
    const [stored, ...images] = await Promise.all([
      upload(account, "video", `${folder}/audio`, audio),
      ...pictures.map((picture, index) => upload(account, "image", `${folder}/${index}`, picture)),
    ]);
    await (await getDb())
      .prepare(
        `INSERT OR REPLACE INTO shows
           (id, kind, day, title, summary, source_url, source_name, duration, lines, audio, images, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        episode.kind,
        episode.day,
        episode.title.trim(),
        episode.summary.trim(),
        episode.sourceUrl,
        episode.sourceName,
        episode.duration,
        JSON.stringify(episode.lines.map(({ speaker, text, start }) => ({ speaker, text, start }))),
        JSON.stringify({ ...stored, mime: audio.mime }),
        JSON.stringify(
          images.map(
            (image, index): ShowImage => ({
              ...image,
              mime: pictures[index].mime,
              alt: episode.images[index].alt,
              start: episode.images[index].start,
            }),
          ),
        ),
        Date.now(),
      )
      .run();
    return json({ id }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
