// The details shown over the context ring.
(function () {
  "use strict";

  const composer = document.getElementById("composer");
  const ring = document.getElementById("usage");
  const HIDE_AFTER_MS = 200;
  let card = null;
  let info = null;
  let timer = null;

  function node(tag, className, text) {
    const created = document.createElement(tag);
    created.className = className || "";
    if (text !== undefined) {
      created.textContent = text;
    }
    return created;
  }

  function line(label, value, className) {
    const row = node("div", "context-line " + (className || ""));
    row.append(node("span", "", label), node("span", "", value));
    return row;
  }

  function short(tokens) {
    return tokens >= 1000 ? `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}K` : String(tokens);
  }

  function percent(tokens, size) {
    return `${((tokens / size) * 100).toFixed(1)}%`;
  }

  function draw() {
    if (!card) {
      return;
    }
    if (!info) {
      card.replaceChildren(node("div", "context-note", "Loading…"));
      return;
    }
    const { used, size, reserved, rows = [], tokens, cost, note, model, compactions, counts, largest = [] } = info;
    const parts = [];
    if (tokens) {
      parts.push(node("div", "context-title", "Session Info"));
      if (model) {
        parts.push(line("Model", model));
      }
      if (typeof cost === "number") {
        parts.push(line("Session Cost", cost.toFixed(cost >= 1 ? 2 : 4)));
      }
      parts.push(line("Tokens sent", short(tokens.input)));
      if (tokens.cached) {
        const hit = tokens.input ? ` · ${Math.round((tokens.cached / tokens.input) * 100)}%` : "";
        parts.push(line("Served from cache", short(tokens.cached) + hit, "muted"));
      }
      parts.push(line("Tokens received", short(tokens.output)));
      if (typeof compactions === "number") {
        parts.push(line("Compactions", String(compactions), "muted"));
      }
    }
    parts.push(node("div", "context-title", "Context Window"));
    parts.push(line(`${short(used)} / ${short(size)} tokens`, `${Math.round((used / size) * 100)}%`));
    parts.push(line("Free space", short(Math.max(0, size - used - (reserved || 0))), "muted"));
    const bar = node("div", "context-bar");
    const filled = node("span", "filled");
    filled.style.width = `${Math.min(100, (used / size) * 100)}%`;
    bar.appendChild(filled);
    if (reserved) {
      const held = node("span", "reserved");
      held.style.width = `${Math.min(100, (reserved / size) * 100)}%`;
      bar.appendChild(held);
    }
    parts.push(bar);
    if (reserved) {
      parts.push(line("Reserved for response", short(reserved), "muted"));
    }
    for (const [title, system] of [["System", true], ["User Context", false]]) {
      const group = rows.filter((row) => row.system === system && row.tokens > 0);
      if (group.length) {
        parts.push(node("div", "context-title", title), ...group.map((row) => line(row.label, `${short(row.tokens)} · ${percent(row.tokens, size)}`)));
      }
    }
    if (counts) {
      parts.push(
        node("div", "context-title", "Last Request"),
        line("Tools loaded", String(counts.tools)),
        line("Tool calls carried", String(counts.calls)),
        line("Attached references", String(counts.references)),
      );
    }
    if (largest.length) {
      parts.push(node("div", "context-title", "Largest Items"), ...largest.map((item) => line(item.label, short(item.tokens))));
    }
    if (note) {
      parts.push(node("div", "context-note", note));
    }
    const compact = node("button", "context-compact", "Compact");
    compact.title = "Summarise earlier turns to free space";
    compact.type = "button";
    compact.addEventListener("click", () => {
      window.crumbPost({ type: "compact" });
      hide();
    });
    const foot = node("div", "context-foot");
    foot.append(node("span", "context-note", "Frees space by summarising"), compact);
    parts.push(foot);
    card.replaceChildren(...parts);
  }

  function hide() {
    clearTimeout(timer);
    card?.remove();
    card = null;
  }

  function hideSoon() {
    clearTimeout(timer);
    timer = setTimeout(hide, HIDE_AFTER_MS);
  }

  function show() {
    clearTimeout(timer);
    // An empty ring still opens the card: it says what is known so far.
    if (card) {
      return;
    }
    card = node("div", "context-card");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", "Context window details");
    card.addEventListener("mouseenter", () => clearTimeout(timer));
    card.addEventListener("mouseleave", hideSoon);
    composer.appendChild(card);
    draw();
    window.crumbPost({ type: "contextInfo" });
  }

  ring.tabIndex = 0;
  ring.addEventListener("mouseenter", show);
  ring.addEventListener("mouseleave", hideSoon);
  ring.addEventListener("focus", show);
  ring.addEventListener("click", show);
  window.crumbPopups.push(() => {
    if (!card) {
      return false;
    }
    hide();
    return true;
  });
  document.addEventListener("click", (event) => {
    if (card && !card.contains(event.target) && !ring.contains(event.target)) {
      hide();
    }
  });
  window.addEventListener("message", (event) => {
    if (event.data?.type === "contextInfo") {
      info = event.data.info;
      draw();
    } else if (event.data?.type === "reset") {
      info = null;
      hide();
    }
  });
})();
