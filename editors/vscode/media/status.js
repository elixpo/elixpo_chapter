// Status pieces in the chat, drawn like Claude Code's: the card after the
// prompt cache ran out, the compaction divider, the row of a finished
// sub-agent and the card while Crumb retries an unreachable model. The pure
// helpers and the builders take `doc`, so node tests can run them.
(function (root) {
  "use strict";

  /** `9h 27m`, `12m`, `45s`; days from a day on. */
  function duration(ms) {
    const total = Math.max(0, Math.floor((ms || 0) / 1000));
    const days = Math.floor(total / 86_400);
    const hours = Math.floor(total / 3600) % 24;
    const minutes = Math.floor(total / 60) % 60;
    if (days) {
      return `${days}d ${hours}h`;
    }
    if (hours) {
      return `${hours}h ${minutes}m`;
    }
    return minutes ? `${minutes}m` : `${total}s`;
  }

  /** `950`, `12k`, `344k`, `1.2M`. */
  function tokens(count) {
    if (count >= 1_000_000) {
      return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
    }
    if (count >= 1000) {
      return `${Math.round(count / 1000)}k`;
    }
    return String(Math.max(0, Math.round(count || 0)));
  }

  /** Below this much context a cold cache costs too little to mention. */
  const IDLE_MIN_TOKENS = 20_000;

  /**
   * The card for a prompt cache that ran out, or `null` while it is warm,
   * unknown, or the context is small. `cache` is `_meta["com.elixpo.crumb/cache"]`
   * (`{expiresAt, ttlSeconds}`), `used` the context's tokens, `now` ms since
   * the epoch. The idle time counts from when the cache was written.
   */
  function idleNotice(cache, used, now) {
    const expires = cache && typeof cache.expiresAt === "string" ? Date.parse(cache.expiresAt) : NaN;
    if (Number.isNaN(expires) || now < expires || !(used >= IDLE_MIN_TOKENS)) {
      return null;
    }
    const lifetime = typeof cache.ttlSeconds === "number" ? cache.ttlSeconds * 1000 : 0;
    return {
      key: cache.expiresAt,
      title: "Cache expired",
      idle: `Idle ${duration(now - (expires - lifetime))}`,
      line: `Your next message re-reads about ${tokens(used)} tokens.`,
    };
  }

  /** The compaction pill's text: pending, with the token drop, or plain. */
  function compactLabel(state) {
    if (!state || state.pending) {
      return "Compacting…";
    }
    const { before, after } = state;
    if (typeof before === "number" && typeof after === "number" && before > 0) {
      return `Conversation compacted · ${tokens(before)} → ${tokens(after)} tokens`;
    }
    return "Conversation compacted";
  }

  const FAILURE_TITLE = {
    offline: "No internet connection",
    server: "Server error",
    rate_limited: "Rate limited",
    timeout: "Request timed out",
  };

  /** What the card says once Crumb stopped retrying. */
  const FAILED_LINE = {
    offline: "Crumb could not reach the model. Check your connection and try again.",
    server: "The model provider had a problem. Try again in a moment.",
    rate_limited: "Too many requests right now. Try again in a moment.",
    timeout: "The model took too long to answer. Try again in a moment.",
  };

  /**
   * What kind of transient failure an error's text reports: `offline`,
   * `server`, `rate_limited` or `timeout`; `null` for anything else, such as
   * a sign-in problem, which waiting does not fix.
   */
  function failureKind(text) {
    const value = String(text || "");
    if (/sign in|log ?in|auth|credential|api key|unauthori[sz]ed|forbidden/i.test(value)) {
      return null;
    }
    if (/HTTP 429|rate.?limit|too many requests/i.test(value)) {
      return "rate_limited";
    }
    if (/HTTP 5\d\d|overloaded|bad gateway|service unavailable|internal server error/i.test(value)) {
      return "server";
    }
    if (/timed out|timeout/i.test(value)) {
      return "timeout";
    }
    if (/is unavailable|unreachable|could not connect|connection (?:refused|reset)|network|offline|dns|error sending request/i.test(value)) {
      return "offline";
    }
    return null;
  }

  /** The error's first line, without provider URLs or the harness's prefix. */
  function failureDetail(text) {
    const line = String(text || "").split(/\r?\n/)[0];
    const clean = line
      .replace(/https?:\/\/\S+/g, "")
      .replace(/^(?:[\w ]+ failed: )+/i, "")
      .replace(/\s+/g, " ")
      .trim();
    return clean.length > 160 ? clean.slice(0, 159) + "…" : clean;
  }

  /**
   * The retry card's words at `now`: `{title, line}`. `state` is a
   * `_crumb/retry` notice with `at` (when it came), or `{failed, kind}` once
   * Crumb gave up.
   */
  function retryText(state, now) {
    const title = FAILURE_TITLE[state.kind] || "Server error";
    if (state.failed) {
      return { title, line: FAILED_LINE[state.kind] || FAILED_LINE.server };
    }
    const left = Math.max(0, (state.at || 0) + (state.retryInMs || 0) - now);
    const when = left > 0 ? `Retrying in ${Math.ceil(left / 1000)}s` : "Retrying now";
    const of = state.maxAttempts ? ` · attempt ${state.attempt} of ${state.maxAttempts}` : "";
    return { title, line: when + of };
  }

  const AGENT_END = {
    failed: ["Failed", "failed"],
    cancelled: ["Stopped", "stopped"],
    stopped: ["Stopped", "stopped"],
  };

  /** The word at the right of a finished agent's row, and its class. */
  function agentEnd(status) {
    return AGENT_END[status] || ["Finished", "finished"];
  }

  function node(doc, tag, className, text) {
    const made = doc.createElement(tag);
    made.className = className;
    if (text !== undefined) {
      made.textContent = text;
    }
    return made;
  }

  function button(doc, className, text, run) {
    const made = node(doc, "button", className, text);
    made.type = "button";
    made.addEventListener("click", run);
    return made;
  }

  /**
   * One quiet row for a finished sub-agent: `ⓘ Agent "title"  Finished`.
   * A click opens the report, rendered by `render` (Markdown to safe HTML),
   * with the files it changed as links; another click folds it.
   */
  function agentRow(doc, report, render, infoIcon) {
    const [word, state] = agentEnd(report.status);
    const wrap = node(doc, "div", "agent-done " + state);
    const row = node(doc, "button", "agent-done-row");
    row.type = "button";
    row.setAttribute("aria-expanded", "false");
    const icon = node(doc, "span", "agent-done-icon");
    if (infoIcon) {
      icon.appendChild(infoIcon);
    } else {
      icon.textContent = "i";
    }
    const title = node(doc, "span", "agent-done-title", `"${report.title || "Agent"}"`);
    title.title = report.title || "";
    row.append(icon, node(doc, "span", "agent-done-kind", "Agent"), title, node(doc, "span", "agent-done-end", word));
    row.title = `${report.title || "Agent"}: ${word.toLowerCase()}. Click for the report.`;
    const body = node(doc, "div", "agent-done-body markdown");
    body.hidden = true;
    row.addEventListener("click", () => {
      const opening = body.hidden;
      if (opening && !body.crumbRendered) {
        body.innerHTML = render(report.body || "(no report)");
        body.crumbRendered = true;
      }
      body.hidden = !opening;
      row.setAttribute("aria-expanded", String(opening));
      wrap.classList.toggle("open", opening);
    });
    wrap.append(row, body);
    if (Array.isArray(report.files) && report.files.length) {
      const files = node(doc, "ul", "files agent-done-files");
      for (const file of report.files) {
        const link = node(doc, "a", "file-link", file);
        link.href = "#";
        link.dataset.path = file;
        const item = node(doc, "li", "");
        item.appendChild(link);
        files.appendChild(item);
      }
      body.appendChild(files);
    }
    return wrap;
  }

  /**
   * The full-width compaction divider. `crumbSet(state)` moves it from
   * "Compacting…" to its result; a summary adds a "Show summary" toggle.
   */
  function compactDivider(doc) {
    const wrap = node(doc, "div", "compact-divider");
    wrap.setAttribute("role", "status");
    const line = node(doc, "div", "compact-line");
    const pill = node(doc, "span", "compact-pill");
    const dot = node(doc, "span", "compact-dot");
    const label = node(doc, "span", "compact-label");
    pill.append(dot, label);
    const toggle = node(doc, "button", "compact-toggle", "Show summary");
    toggle.type = "button";
    toggle.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    line.append(pill, toggle);
    const summary = node(doc, "div", "compact-summary");
    summary.hidden = true;
    toggle.addEventListener("click", () => {
      const opening = summary.hidden;
      summary.hidden = !opening;
      toggle.textContent = opening ? "Hide summary" : "Show summary";
      toggle.setAttribute("aria-expanded", String(opening));
    });
    wrap.append(line, summary);
    wrap.crumbSet = (state) => {
      const pending = !state || state.pending;
      wrap.classList.toggle("pending", !!pending);
      label.textContent = compactLabel(state);
      pill.title = (state && state.text) || "";
      const text = state && typeof state.summary === "string" ? state.summary.trim() : "";
      toggle.hidden = !text;
      summary.textContent = text;
    };
    wrap.crumbSet({ pending: true });
    return wrap;
  }

  /** Three dots that pulse while Crumb waits to retry. */
  function dots(doc) {
    const made = node(doc, "span", "status-dots");
    made.setAttribute("aria-hidden", "true");
    made.append(node(doc, "span", ""), node(doc, "span", ""), node(doc, "span", ""));
    return made;
  }

  /**
   * The card shown while Crumb retries, and after it gave up. `post` sends
   * the buttons' messages: `retryNow` and `cancel` while retrying,
   * `retryPrompt` once failed. `crumbSet(state, now)` redraws it.
   */
  function retryCard(doc, post) {
    const card = node(doc, "div", "status-card retry-card");
    card.setAttribute("role", "status");
    const icon = node(doc, "span", "status-card-icon");
    icon.appendChild(dots(doc));
    const text = node(doc, "div", "status-card-text");
    const title = node(doc, "strong", "status-card-title");
    const line = node(doc, "span", "status-card-line");
    text.append(title, line);
    const actions = node(doc, "div", "status-card-actions");
    const now = button(doc, "small accent", "Retry now", () => post({ type: "retryNow" }));
    const stop = button(doc, "small", "Stop", () => post({ type: "cancel" }));
    const again = button(doc, "small accent", "Try again", () => post({ type: "retryPrompt" }));
    actions.append(now, stop, again);
    card.append(icon, text, actions);
    card.crumbSet = (state, at) => {
      const shown = retryText(state, at);
      card.classList.toggle("failed", !!state.failed);
      card.title = state.failed ? failureDetail(state.detail) : "";
      title.textContent = shown.title;
      line.textContent = shown.line;
      now.hidden = !!state.failed;
      stop.hidden = !!state.failed;
      again.hidden = !state.failed;
    };
    return card;
  }

  /**
   * The card after the prompt cache ran out: a clock, "Cache expired", how
   * long the chat was idle and what the next message costs, with
   * "Compact first", "Start new chat" and a dismiss button.
   */
  function idleCard(doc, notice, icons, post, dismiss) {
    const card = node(doc, "div", "status-card idle-card");
    card.setAttribute("role", "status");
    const icon = node(doc, "span", "status-card-icon");
    if (icons.clock) {
      icon.appendChild(icons.clock);
    }
    const text = node(doc, "div", "status-card-text");
    const head = node(doc, "span", "status-card-head");
    head.append(node(doc, "strong", "status-card-title", notice.title), node(doc, "span", "status-card-idle", notice.idle));
    text.append(head, node(doc, "span", "status-card-line", notice.line));
    const actions = node(doc, "div", "status-card-actions");
    actions.append(
      button(doc, "small accent", "Compact first", () => {
        post({ type: "compact" });
        dismiss();
      }),
      button(doc, "small", "Start new chat", () => {
        post({ type: "newSession" });
        dismiss();
      }),
    );
    const close = button(doc, "icon status-card-close", icons.close ? undefined : "×", dismiss);
    close.title = "Dismiss";
    close.setAttribute("aria-label", "Dismiss");
    if (icons.close) {
      close.appendChild(icons.close);
    }
    card.append(icon, text, actions, close);
    return card;
  }

  const api = {
    duration,
    tokens,
    idleNotice,
    compactLabel,
    failureKind,
    failureDetail,
    retryText,
    agentEnd,
    agentRow,
    compactDivider,
    retryCard,
    idleCard,
    FAILURE_TITLE,
    IDLE_MIN_TOKENS,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.crumbStatus = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
