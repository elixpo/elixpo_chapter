// The agent's `ask_user` questions, sent by Crumb as `_crumb/ask`.

export interface Question {
  header?: string | null;
  placeholder?: string | null;
  prompt: string;
  kind: "single" | "multiple" | "text";
  options: { label: string; description?: string | null; recommended?: boolean }[];
  allowOther: boolean;
}

export interface QuestionRequest extends Question {
  sessionId: string;
  /** Every tab, when several are asked at once. */
  questions?: Question[];
}

export type Answer = { selected: string[]; text?: string } | { text: string };

export type QuestionReply = Answer | { answers: Answer[] } | undefined;

/** The card's per-tab answers in the shape Crumb expects. */
export function toReply(request: QuestionRequest, answers: Answer[] | null): QuestionReply {
  if (!answers?.length) {
    return undefined;
  }
  return request.questions ? { answers } : answers[0];
}
