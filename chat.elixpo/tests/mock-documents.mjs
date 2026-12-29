/** Answers for embeddings, scanned pages and questions about long files. */

/** Words that mean the same get the same number, so tests can tell meaning from spelling. */
const SAME = { backup: "standby", generator: "motor", engine: "motor", fails: "breaks", outage: "breaks" };
const words = (text) => (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).map((word) => SAME[word] ?? word);

function vector(text, size) {
  const out = Array(size).fill(0);
  // Each word counts once, so a repeated number that lands on the same place cannot win.
  for (const word of new Set(words(text))) {
    let hash = 7;
    for (const letter of word) hash = (hash * 31 + letter.charCodeAt(0)) % 1_000_003;
    out[hash % size] += 1;
  }
  return out;
}

export function embeddings(body) {
  const input = [body.input].flat();
  if (input.length > 32) return null;
  return {
    data: input.map((text, index) => ({ index, embedding: vector(text, body.dimensions ?? 256) })),
    usage: { prompt_tokens: Math.ceil(input.join("").length / 4) },
  };
}

/** The reply to a picture of a page, or null when the request has none. */
export function readPicture(messages) {
  const picture = messages.some((m) => Array.isArray(m.content) && m.content.some((part) => part.type === "image_url"));
  return picture && String(messages[0].content).includes("picture of a page")
    ? "Scanned invoice 7731, total 420 euros."
    : null;
}

/** "handbook" asks about an attached long file: search it, then answer with the place found. */
export function askFile(messages, lastUser) {
  const asked = JSON.stringify(messages[lastUser]?.content ?? "");
  if (!/does the handbook say/i.test(asked)) return null;
  const found = messages.slice(lastUser + 1).find((m) => m.role === "tool");
  if (!found) return { call: { name: "search_files", args: { query: "backup generator outage" } } };
  const place = /^\((.+?), (.+?)\) file_id/m.exec(found.content);
  return { text: place ? `The standby motor starts after 12 seconds (${place[1]}, ${place[2]}).` : "Nothing found." };
}
