// Shared pieces of the step rows, the queue and the agent map. The DOM helpers
// take the document to build with, so the tests can pass a small stand-in.
// Agent text is only ever set as text.
(function (root) {
  "use strict";

  /** The dot a status draws: running, waiting, done, failed or stopped. */
  const DOT = {
    pending: "running",
    in_progress: "running",
    // A delegated sub-agent: queued, working, done, failed or stopped.
    queued: "running",
    working: "running",
    stopped: "stopped",
    running: "running",
    waiting_for_approval: "waiting",
    completed: "done",
    complete: "done",
    finished: "done",
    done: "done",
    failed: "failed",
    cancelled: "stopped",
    skipped: "stopped",
  };

  function dotState(status) {
    return DOT[status] || "stopped";
  }

  function dotClass(status) {
    return "step-dot " + dotState(status);
  }

  const DOT_LABEL = {
    running: "Running",
    waiting: "Waiting for approval",
    done: "Done",
    failed: "Failed",
    stopped: "Stopped",
  };

  /** A small status dot; `update` it with the next status. */
  function dotNode(doc, status) {
    const dot = doc.createElement("span");
    dot.setAttribute("role", "img");
    setDot(dot, status);
    return dot;
  }

  function setDot(dot, status) {
    const state = dotState(status);
    dot.className = dotClass(status);
    dot.setAttribute("aria-label", DOT_LABEL[state]);
    dot.title = DOT_LABEL[state];
  }

  /** The lines of a text; a final line break does not start another line. */
  function textLines(text) {
    if (!text) {
      return [];
    }
    const lines = String(text).split(/\r\n|\r|\n/);
    if (lines[lines.length - 1] === "") {
      lines.pop();
    }
    return lines;
  }

  /** Lines added and removed between two texts, after their shared start and end. */
  function diffStats(oldText, newText) {
    const before = textLines(oldText);
    const after = textLines(newText);
    let head = 0;
    while (head < before.length && head < after.length && before[head] === after[head]) {
      head++;
    }
    let tail = 0;
    while (
      tail < before.length - head &&
      tail < after.length - head &&
      before[before.length - 1 - tail] === after[after.length - 1 - tail]
    ) {
      tail++;
    }
    return {
      before,
      after,
      head,
      tail,
      added: after.length - head - tail,
      removed: before.length - head - tail,
    };
  }

  /** Lines added and removed across an ACP tool call's diffs. */
  function diffTotals(diffs) {
    let added = 0;
    let removed = 0;
    for (const diff of diffs || []) {
      const stats = diffStats(diff.oldText, diff.newText);
      added += stats.added;
      removed += stats.removed;
    }
    return { added, removed };
  }

  const STEP_NAMES = {
    read: "Read",
    list: "List",
    search: "Search",
    edit: "Edit",
    write: "Write",
    execute: "Bash",
    fetch: "Fetch",
    delete: "Delete",
    move: "Move",
    think: "Plan",
    agent: "Agent",
    memory: "Memory",
    skill: "Skill",
  };

  /** The short name at the start of a step row, such as `Bash` or `Edit`. */
  function stepName(key, toolName) {
    const name = String(toolName || "");
    if (key === "execute" && /powershell|pwsh/i.test(name)) {
      return "PowerShell";
    }
    if (STEP_NAMES[key]) {
      return STEP_NAMES[key];
    }
    const plain = name
      .replace(/^mcp__/, "")
      .replace(/__/g, " · ")
      .replace(/_+/g, " ")
      .trim();
    return plain ? plain[0].toUpperCase() + plain.slice(1) : "Tool";
  }

  /** `3 steps · +12 −4 lines`, the line a folded turn shows. */
  function foldSummary(steps, added, removed) {
    const parts = [`${steps} ${steps === 1 ? "step" : "steps"}`];
    if (added || removed) {
      parts.push(`+${added} −${removed} lines`);
    }
    return parts.join(" · ");
  }

  const COPY = "Copy";
  const COPIED = "Copied";

  /** A button that copies `text` exactly and says so for a moment. */
  function copyButton(doc, text, write, delay) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "copy-button";
    button.title = "Copy command";
    button.setAttribute("aria-label", "Copy command");
    // In the webview it shows the same copy icon as under a reply; elsewhere, words.
    const icon = typeof window !== "undefined" && window.crumbIcon;
    const show = (copied) => {
      if (icon) {
        button.replaceChildren(icon(copied ? "check" : "copy"));
      } else {
        button.textContent = copied ? COPIED : COPY;
      }
    };
    show(false);
    let timer = null;
    button.addEventListener("click", (event) => {
      event?.stopPropagation?.();
      return Promise.resolve(write(button.crumbText ?? text)).then(() => {
        show(true);
        button.classList.add("copied");
        button.title = COPIED;
        clearTimeout(timer);
        timer = setTimeout(() => {
          show(false);
          button.classList.remove("copied");
          button.title = "Copy command";
        }, delay ?? 1500);
      });
    });
    return button;
  }

  /**
   * A shell step's output as Crumb reports it (`exit: N`, `stdout:`, `stderr:`
   * sections) split into its exit code and the text worth showing. Output in
   * any other shape is shown as it is.
   */
  function shellOutput(text) {
    const value = typeof text === "string" ? text : "";
    const match = /^exit: (-?\d+)\r?\nstdout:\r?\n([\s\S]*?)(?:\r?\nstderr:\r?\n?([\s\S]*))?$/.exec(value);
    if (!match) {
      return { code: null, body: value.replace(/\s+$/, "") };
    }
    const out = match[2].replace(/\s+$/, "");
    const err = (match[3] || "").replace(/\s+$/, "");
    return { code: Number(match[1]), body: [out, err].filter(Boolean).join("\n") };
  }

  /**
   * `text` cut to its first `first` and last `last` lines, with the count of
   * lines between; `null` when it is short enough to show whole.
   */
  function foldLines(text, first, last) {
    const lines = textLines(text);
    if (lines.length <= first + last + 2) {
      return null;
    }
    return {
      head: lines.slice(0, first).join("\n"),
      hidden: lines.length - first - last,
      tail: lines.slice(lines.length - last).join("\n"),
    };
  }

  /** A read-only block with the command and its copy button. */
  function commandBlock(doc, command, write) {
    const block = doc.createElement("div");
    block.className = "command-block";
    const pre = doc.createElement("pre");
    pre.className = "command";
    const code = doc.createElement("code");
    code.textContent = command;
    pre.appendChild(code);
    const copy = copyButton(doc, command, write);
    block.append(pre, copy);
    block.crumbSet = (next) => {
      code.textContent = next;
      copy.crumbText = next;
    };
    return block;
  }

  /** A message waiting for its turn, drawn in a dashed box until Crumb takes it. */
  function queuedNode(doc, item, post, closeIcon) {
    const row = doc.createElement("li");
    row.className = "queued";
    row.dataset.id = String(item.id);
    const text = doc.createElement("span");
    text.className = "queued-text";
    text.textContent = item.text;
    text.title = item.text;
    const now = doc.createElement("button");
    now.type = "button";
    now.className = "queued-now";
    now.textContent = "Send now";
    now.title = "Stop the current turn and send this now";
    now.addEventListener("click", () => post({ type: "queue", action: "now", id: item.id }));
    const remove = doc.createElement("button");
    remove.type = "button";
    remove.className = "queued-remove";
    remove.title = "Remove from the queue";
    remove.setAttribute("aria-label", "Remove queued message");
    if (closeIcon) {
      remove.appendChild(closeIcon);
    } else {
      remove.textContent = "×";
    }
    remove.addEventListener("click", () => post({ type: "queue", action: "remove", id: item.id }));
    row.append(text, now, remove);
    return row;
  }

  /** `41s` or `3m 05s`. */
  function elapsed(ms) {
    const seconds = Math.max(0, Math.floor((ms || 0) / 1000));
    return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
  }

  /** `950`, `12.4k`, `1.2m`. */
  function tokens(count) {
    if (count >= 1_000_000) {
      return `${(count / 1_000_000).toFixed(1)}m`;
    }
    if (count >= 1_000) {
      return `${(count / 1_000).toFixed(1)}k`;
    }
    return String(count);
  }

  const STATUS_WORD = {
    running: "running",
    waiting_for_approval: "needs approval",
    done: "finished",
    failed: "failed",
    cancelled: "stopped",
    stopped: "stopped",
  };

  function statusWord(status) {
    return STATUS_WORD[status] || status;
  }

  /**
   * Which foreground command each running shell card can move to the
   * background: `cards` are the running `run_shell` cards (`{ title }`)
   * oldest first, `items` the running view's items. A card takes the
   * command its title names, else the oldest one left. Returns one item id,
   * or `undefined`, per card.
   */
  function pairForeground(cards, items) {
    const left = (items || []).filter((item) => item && item.backgroundable && item.id);
    return (cards || []).map((card) => {
      const title = String((card && card.title) || "");
      const named = left.findIndex((item) => {
        const name = String(item.name || "").replace(/…$/, "");
        return name !== "" && title.includes(name);
      });
      const taken = left.splice(named >= 0 ? named : 0, 1)[0];
      return taken ? taken.id : undefined;
    });
  }

  /** A finding header in a `spawn_agents` team report: `<logo> <name> [complete]:`. */
  const FINDING = /^(?:(\S+)\s+)?(.+?)\s+\[(complete|failed)\]:\s*$/;

  /**
   * The helpers' reports in a team report, as Crumb's `spawn_agents` writes it
   * (crates/crumb-harness/src/parallel.rs `team_report`). Text in any other
   * shape gives no reports, and the tool output stays as it is.
   */
  function parseReports(text) {
    const lines = textLines(text);
    const reports = [];
    let open = null;
    for (const line of lines) {
      const header = FINDING.exec(line);
      if (header) {
        open = { title: header[2], logo: header[1] || "", status: header[3], lines: [] };
        reports.push(open);
      } else if (open) {
        open.lines.push(line);
      }
    }
    return reports.map((report) => {
      let body = report.lines.join("\n");
      // The team's notes and the parent's instruction follow the last finding.
      body = body.replace(/\n+Parent action:[\s\S]*$/, "").replace(/\n+Notes:\n[\s\S]*$/, "");
      return { title: report.title, logo: report.logo, status: report.status, body: body.trim() };
    });
  }

  /** The first line of a report, for its chip. */
  function firstLine(text) {
    return (
      String(text || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) || "(no report)"
    );
  }

  /**
   * A chip for one helper's report: `Report from "<title>": <first line> ›`.
   * A click shows the whole report, rendered by `render` (Markdown to safe
   * HTML); another click folds it again. `report.files`, when given, lists
   * the files the helper changed as links under the chip.
   */
  function reportChip(doc, report, render, infoIcon) {
    const wrap = doc.createElement("div");
    wrap.className = "report " + (report.status === "failed" ? "failed" : "complete");
    const chip = doc.createElement("button");
    chip.type = "button";
    chip.className = "report-chip";
    chip.setAttribute("aria-expanded", "false");
    const info = doc.createElement("span");
    info.className = "report-icon";
    if (infoIcon) {
      info.appendChild(infoIcon);
    } else {
      info.textContent = "i";
    }
    const from = doc.createElement("strong");
    from.className = "report-from";
    from.textContent = `Report from "${report.title}":`;
    const line = doc.createElement("span");
    line.className = "report-line";
    line.textContent = firstLine(report.body);
    const chevron = doc.createElement("span");
    chevron.className = "report-chevron";
    chevron.textContent = "›";
    chip.append(info, from, line, chevron);
    chip.title = report.status === "failed" ? `${report.title} failed` : `${report.title} finished`;
    const body = doc.createElement("div");
    body.className = "report-body markdown";
    body.hidden = true;
    chip.addEventListener("click", () => {
      const opening = body.hidden;
      if (opening && !body.crumbRendered) {
        body.innerHTML = render(report.body || "(no report)");
        body.crumbRendered = true;
      }
      body.hidden = !opening;
      chip.setAttribute("aria-expanded", String(opening));
      wrap.classList.toggle("open", opening);
    });
    wrap.append(chip, body);
    if (Array.isArray(report.files) && report.files.length) {
      const files = doc.createElement("ul");
      files.className = "files report-files";
      for (const file of report.files) {
        const item = doc.createElement("li");
        const link = doc.createElement("a");
        link.className = "file-link";
        link.href = "#";
        link.dataset.path = file;
        link.textContent = file;
        item.appendChild(link);
        files.appendChild(item);
      }
      wrap.appendChild(files);
    }
    return wrap;
  }

  /**
   * What Tab puts in the message box: the suggestion when the box is empty,
   * else nothing, so Tab keeps its usual job.
   */
  function acceptSuggestion(value, suggestion) {
    return !value && suggestion ? suggestion : null;
  }

  /** The message box's classes: `focused` when typing in it, `working` while Crumb works. */
  function composerClasses(focused, busy) {
    return [focused && "focused", busy && "working"].filter(Boolean);
  }

  /** The brief's first `shown` lines, and how many more it has. */
  function briefPreview(brief, shown) {
    const lines = textLines(brief);
    const keep = shown ?? 2;
    return { head: lines.slice(0, keep).join("\n"), more: Math.max(0, lines.length - keep), full: lines.join("\n") };
  }

  /** `model · 12.4k tokens · 41s`, from whatever the agent reported. */
  function agentMeta(agent) {
    return [
      agent.model ? agent.model.slice(agent.model.lastIndexOf("/") + 1) : "",
      typeof agent.tokens === "number" ? `${tokens(agent.tokens)} tokens` : "",
      typeof agent.elapsedMs === "number" ? elapsed(agent.elapsedMs) : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }

  /**
   * A helper agent in the chat: a row with its status dot, `Agent`, its title,
   * a chevron and its current activity; below it the brief in a "Prompt"
   * block, two lines first and the rest behind `N more lines`. `update` takes
   * a newer report; fields it lacks keep their last value.
   */
  function agentCard(doc, agent) {
    const state = {};
    const card = doc.createElement("div");
    card.className = "subagent";
    const head = doc.createElement("div");
    head.className = "subagent-head";
    const dot = dotNode(doc, "running");
    const kind = doc.createElement("span");
    kind.className = "subagent-kind";
    kind.textContent = "Agent";
    const title = doc.createElement("strong");
    title.className = "subagent-title";
    const toggle = doc.createElement("button");
    toggle.type = "button";
    toggle.className = "subagent-toggle";
    toggle.textContent = "⌄";
    toggle.setAttribute("aria-expanded", "true");
    toggle.setAttribute("aria-label", "Show or hide the prompt");
    const activity = doc.createElement("span");
    activity.className = "subagent-activity";
    head.append(dot, kind, title, toggle, activity);

    const prompt = doc.createElement("div");
    prompt.className = "subagent-prompt";
    const label = doc.createElement("div");
    label.className = "subagent-prompt-head";
    const name = doc.createElement("span");
    name.textContent = "Prompt";
    const meta = doc.createElement("span");
    meta.className = "subagent-meta";
    label.append(name, meta);
    const text = doc.createElement("pre");
    text.className = "subagent-brief";
    const more = doc.createElement("button");
    more.type = "button";
    more.className = "subagent-more";
    more.setAttribute("aria-expanded", "false");
    prompt.append(label, text, more);
    card.append(head, prompt);

    let expanded = false;
    const drawBrief = () => {
      const preview = briefPreview(state.brief);
      prompt.hidden = !preview.full || toggle.getAttribute("aria-expanded") === "false";
      text.textContent = expanded ? preview.full : preview.head;
      more.hidden = !preview.more;
      more.textContent = expanded ? "Show less ⌃" : `${preview.more} more ${preview.more === 1 ? "line" : "lines"} ⌄`;
      more.setAttribute("aria-expanded", String(expanded));
    };
    more.addEventListener("click", () => {
      expanded = !expanded;
      drawBrief();
    });
    toggle.addEventListener("click", () => {
      const open = toggle.getAttribute("aria-expanded") !== "true";
      toggle.setAttribute("aria-expanded", String(open));
      card.classList.toggle("folded", !open);
      drawBrief();
    });

    card.crumbUpdate = (next) => {
      for (const [key, value] of Object.entries(next || {})) {
        if (value !== undefined && value !== null && value !== "") {
          state[key] = value;
        }
      }
      setDot(dot, state.status || "running");
      title.textContent = state.title || "Agent";
      title.title = state.title || "";
      activity.textContent = state.activity || "";
      activity.title = state.activity || "";
      meta.textContent = agentMeta(state);
      drawBrief();
    };
    card.crumbState = state;
    card.crumbUpdate(agent);
    return card;
  }

  const api = {
    briefPreview,
    agentMeta,
    agentCard,
    parseReports,
    firstLine,
    reportChip,
    acceptSuggestion,
    composerClasses,
    dotState,
    dotClass,
    dotNode,
    setDot,
    textLines,
    diffStats,
    diffTotals,
    stepName,
    foldSummary,
    copyButton,
    commandBlock,
    shellOutput,
    foldLines,
    queuedNode,
    elapsed,
    tokens,
    statusWord,
    pairForeground,
    COPY,
    COPIED,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.crumbSteps = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
