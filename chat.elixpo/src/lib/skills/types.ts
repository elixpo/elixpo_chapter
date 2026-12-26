export type SkillSource = "builtin" | "written" | "upload" | "github" | "chat";

/** What lists and menus need. The instructions are fetched only when opened. */
export interface SkillCard {
  id: string;
  name: string;
  title: string;
  description: string;
  source: SkillSource;
  sourceUrl: string | null;
  sourceCommit: string | null;
  /** On in every chat. */
  on: boolean;
  /** Projects it is on for. */
  projects: string[];
  updatedAt: number | null;
}

export interface SkillDetails extends SkillCard {
  /** SKILL.md without its first block. */
  body: string;
  files: { path: string; content: string }[];
}

/** The skill a message was sent with. */
export interface SkillRef {
  id: string;
  name: string;
}

export const skillTitle = (name: string) => {
  const words = name.replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};
