import { type ChatMessage, complete, withFallback } from "@/lib/agent/pollinations";
import { creditsFor } from "@/lib/billing/plans";
import { recordUsage, type UsageKind } from "@/lib/billing/usage";
import type { CatalogModel } from "@/lib/models/catalog";

/** The next call could pass the limit, so it was not made. */
export class BudgetError extends Error {}

export interface Job {
  kind?: UsageKind;
  /** Longest reply in tokens, thinking included. */
  output: number;
  effort: "none" | "low";
}

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
/** The most a call can cost. Three bytes a token is on the high side in every script. */
export const mostFor = (model: CatalogModel, inputBytes: number, output: number) =>
  creditsFor(model, { inputTokens: Math.ceil(inputBytes / 3), outputTokens: output });

/** Pays for the calls of one run. Each call sets its highest price aside first, so calls side by side cannot pass the limit. */
export class Budget {
  spent = 0;
  private held = 0;

  constructor(
    readonly ceiling: number,
    private readonly who: { userId: string; runId: string; signal: AbortSignal; onSpend: (credits: number) => void },
  ) {}

  /** Asks one of `models`. `keep` is what must stay for the steps that finish the report. */
  async ask(models: CatalogModel[], system: string, text: string, job: Job, keep = 0) {
    const messages: ChatMessage[] = [
      { role: "system", content: system },
      { role: "user", content: text },
    ];
    const { value } = await withFallback(models, async (model) => {
      this.who.signal.throwIfAborted();
      const most = mostFor(model, bytes(system) + bytes(text), job.output);
      if (this.spent + this.held + most + keep > this.ceiling) throw new BudgetError("The credit limit is reached");
      this.held += most;
      try {
        const answer = await complete(model, messages, this.who.signal, {
          maxTokens: job.output,
          effort: model.reasoning ? job.effort : undefined,
        });
        const credits = await recordUsage({
          userId: this.who.userId,
          kind: job.kind ?? "text",
          model,
          usage: answer.usage,
          runId: this.who.runId,
        });
        this.spent += credits;
        this.who.onSpend(credits);
        return answer;
      } finally {
        this.held -= most;
      }
    });
    return value;
  }
}

/** Reads the JSON object in a reply, whatever is written around it. A broken reply gives null. */
export function replyJson(text: string): Record<string, any> | null {
  try {
    const value = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}
