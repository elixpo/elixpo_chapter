/**
 * One running turn: its events in order, and everyone who is reading them.
 * It knows nothing about where it runs. In production a Durable Object owns it
 * (worker/turn-room.ts); `next dev` and the tests keep it in the process.
 */

const PING_MS = 15_000;
const encoder = new TextEncoder();

export class LiveTurn {
  /** Event n is lines[n], as JSON. */
  readonly lines: string[];
  ended: boolean;
  private waiting = new Set<() => void>();

  constructor(lines: string[] = [], ended = false) {
    this.lines = lines;
    this.ended = ended;
  }

  private wake() {
    for (const go of [...this.waiting]) go();
  }

  add(...lines: string[]) {
    this.lines.push(...lines);
    this.wake();
  }

  end() {
    this.ended = true;
    this.wake();
  }

  /** Whether the turn reached its last event. Without it, the work died on the way. */
  get complete() {
    return this.lines.at(-1)?.startsWith('{"type":"result"') ?? false;
  }

  /** The last event that holds everything before it, or the first event. */
  get snapshot() {
    return Math.max(
      0,
      this.lines.findLastIndex((line) => line.startsWith('{"type":"resumed"')),
    );
  }

  /** Reads the turn's own stream to its end, whether or not anyone is watching. */
  async follow(source: ReadableStream<Uint8Array>): Promise<void> {
    const reader = source.getReader();
    const decoder = new TextDecoder();
    let rest = "";
    while (true) {
      const { done, value } = await reader.read();
      rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      const whole = lines.filter((line) => line.trim());
      if (whole.length) this.add(...whole);
      if (done) return;
    }
  }

  private wait(): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (woken: boolean) => {
        clearTimeout(timer);
        this.waiting.delete(go);
        resolve(woken);
      };
      const go = () => done(true);
      const timer = setTimeout(() => done(false), PING_MS);
      this.waiting.add(go);
    });
  }

  /** The events from number `from`, then the new ones as they come. An empty line keeps a quiet connection open. */
  read(from = 0): ReadableStream<Uint8Array> {
    let next = from;
    let closed = false;
    return new ReadableStream({
      pull: async (sink) => {
        while (next >= this.lines.length && !this.ended && !closed) {
          if (!(await this.wait()) && !closed) return sink.enqueue(encoder.encode("\n"));
        }
        if (closed) return;
        if (next >= this.lines.length) return sink.close();
        const some = this.lines.slice(next, next + 500);
        next += some.length;
        sink.enqueue(encoder.encode(`${some.join("\n")}\n`));
      },
      cancel: () => {
        closed = true;
        this.wake();
      },
    });
  }
}

/** Stop buttons of the turns whose work runs in this process or isolate. */
const KEY = Symbol.for("elixpo.turn-controllers");
export function controllers(): Map<string, AbortController> {
  const store = globalThis as unknown as Record<symbol, Map<string, AbortController> | undefined>;
  store[KEY] ??= new Map();
  return store[KEY];
}

/** Stops a turn that runs here. One that is just starting gets a moment to appear. */
export async function stopHere(runId: string, turn: LiveTurn): Promise<void> {
  for (let tries = 0; tries < 50 && !turn.ended; tries++) {
    const controller = controllers().get(runId);
    if (controller) return controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
