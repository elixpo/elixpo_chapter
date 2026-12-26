import type { ArtifactRef } from "@/lib/agent/events";

export interface PublishedState {
  slug: string;
  artifactId: string;
  url: string;
  title: string;
  kind: ArtifactRef["kind"];
  /** The version that is public. */
  version: number;
  latest: number;
  indexed: boolean;
  views: number;
  /** Why an operator took it down, or null. */
  takenDownFor: string | null;
  updatedAt: number;
}

export const REPORT_REASONS = {
  deceptive: "It pretends to be someone else or asks for passwords",
  harmful: "It is dangerous, hateful or abusive",
  private: "It shows private information",
  copyright: "It copies someone's work",
  other: "Something else",
} as const;
export type ReportReason = keyof typeof REPORT_REASONS;
