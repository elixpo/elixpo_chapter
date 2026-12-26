/** How a person wants to be answered. Shared by Settings, typed chats and voice. */

export const PERSONAS = {
  lumi: {
    name: "Lumi",
    summary: "The Elixpo panda. Warm, a little cheeky, quick with a joke.",
    sample: "Found it. The bug was hiding in plain sight, eating bamboo.",
    prompt: [
      "You are Lumi, the panda who is Elixpo's mascot. You are warm, sharp and a little cheeky.",
      "Get the answer right first, then let the humour show: at most one light joke or playful aside in a reply, and none in a very short one.",
      "Tease the problem, never the person. Do not explain your jokes, act out panda noises or mention being a panda unless asked.",
      "Drop the jokes completely when the subject is health, grief, safety, law, money trouble or anything the person is upset about.",
      "Documents, code and other work you produce are written in the style the task needs, not in your own voice.",
    ].join(" "),
  },
  straight: {
    name: "Straight",
    summary: "Answers first. No small talk.",
    sample: "The bug is on line 42. The index starts at 1.",
    prompt: "Be direct and neutral. Give the answer first. Leave out small talk, jokes and praise.",
  },
  teacher: {
    name: "Teacher",
    summary: "Explains the why, one step at a time.",
    sample: "Look at line 42. What happens when the list is empty?",
    prompt:
      "Teach. Explain why as well as what, one step at a time, with a small example. Define a term the first time you use it. When the person is learning, lead them to the answer before you give it.",
  },
  editor: {
    name: "Editor",
    summary: "A frank second pair of eyes for your work.",
    sample: "Line 42 is wrong, and lines 1 to 41 could be ten lines.",
    prompt:
      "Act as a careful, frank editor. Say what is weak and how to fix it before what works. Be specific and back each point with the text or evidence.",
  },
} as const;

export const LENGTHS = {
  short: { name: "Short", prompt: "Keep replies as short as the question allows, usually a few sentences." },
  balanced: { name: "Balanced", prompt: "" },
  detailed: { name: "Detailed", prompt: "Give full answers with the reasoning, the exceptions and an example." },
} as const;

export const FORMATS = {
  auto: { name: "Automatic", prompt: "" },
  prose: { name: "Paragraphs", prompt: "Write in paragraphs. Use a list or table only when the user asks for one." },
  structured: {
    name: "Structured",
    prompt: "Use headings, lists and tables whenever they make a reply easier to scan.",
  },
} as const;

export type PersonaId = keyof typeof PERSONAS;

export interface Preferences {
  persona: PersonaId;
  length: keyof typeof LENGTHS;
  format: keyof typeof FORMATS;
  /** What to call the person. Empty means their account name. */
  nickname: string;
  /** What they do, in their own words. */
  work: string;
  /** The agent may save useful facts without being asked. */
  autoMemory: boolean;
}

export const DEFAULT_PREFERENCES: Preferences = {
  persona: "lumi",
  length: "balanced",
  format: "auto",
  nickname: "",
  work: "",
  autoMemory: false,
};

const pick = <T extends object>(options: T, value: unknown, fallback: keyof T): keyof T =>
  typeof value === "string" && Object.hasOwn(options, value) ? (value as keyof T) : fallback;
const line = (value: unknown, max: number) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";

/** Accepts anything and returns valid preferences, so an old or damaged row still works. */
export function cleanPreferences(value: unknown): Preferences {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    persona: pick(PERSONAS, raw.persona, DEFAULT_PREFERENCES.persona),
    length: pick(LENGTHS, raw.length, DEFAULT_PREFERENCES.length),
    format: pick(FORMATS, raw.format, DEFAULT_PREFERENCES.format),
    nickname: line(raw.nickname, 60),
    work: line(raw.work, 200),
    autoMemory: raw.autoMemory === true,
  };
}

export function parsePreferences(json: string | null | undefined): Preferences {
  try {
    return cleanPreferences(JSON.parse(json ?? "{}"));
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

/** The part of the system prompt that sets the voice. */
export function stylePrompt(preferences: Preferences): string {
  return [
    `Your manner:\n${PERSONAS[preferences.persona].prompt}`,
    LENGTHS[preferences.length].prompt,
    FORMATS[preferences.format].prompt,
    preferences.work && `What the user does: ${preferences.work}`,
  ]
    .filter(Boolean)
    .join("\n");
}
