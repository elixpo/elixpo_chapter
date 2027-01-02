// The Crumb chat webview. Everything the agent sends is shown as text or
// through the Markdown renderer in markdown.js, which escapes HTML first.
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();
  // pickers.js posts through this; a webview can acquire the API only once.
  window.crumbPost = (message) => vscode.postMessage(message);
  const log = document.getElementById("log");
  const form = document.getElementById("composer");
  const input = document.getElementById("input");
  const send = document.getElementById("send");
  const stop = document.getElementById("stop");
  const sendMore = document.getElementById("sendMore");
  const links = window.crumbLinks;
  const { escapeHtml, renderMarkdown } = window.crumbMarkdown;
  const steps = window.crumbSteps;
  const status = window.crumbStatus;
  /** `all` shows every step; `collapsed` folds a finished turn's steps into one line. */
  let showSteps = "all";
  /** Steering messages shown until Crumb's next step picks them up. */
  const steering = new Set();

  /** Attached context, shown as chips on the row under the message box. */
  const chips = document.getElementById("contextChips");
  /** The open editor's file, which one click attaches to the next message. */
  const fileChip = document.getElementById("activeFile");
  const fileChipBox = document.getElementById("activeFileChip");
  const fileChipRemove = document.getElementById("activeFileRemove");
  let activeFile = null;
  /** The id of the open file's chip while it is attached. */
  let activeFileId = "";
  let chipItems = [];
  let firstTime = false;
  let chipCount = 0;
  /** The newest earlier session, for the welcome screen's "Resume last session". */
  let lastSession = null;
  let resumeButton = null;

  /** The block the next chunk of each kind is added to. */
  let current = null;
  const tools = new Map();
  let busy = false;
  let renderQueued = false;
  const dirty = new Set();

  function atBottom() {
    return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  }

  // A round down arrow just above the message box while the conversation is
  // scrolled up; it jumps back to the newest message.
  const toBottom = element("button", "to-bottom");
  toBottom.type = "button";
  toBottom.hidden = true;
  toBottom.title = "Scroll to the newest message";
  toBottom.setAttribute("aria-label", "Scroll to the newest message");
  toBottom.appendChild(window.crumbIcon("down"));
  toBottom.addEventListener("click", () => {
    log.scrollTo({ top: log.scrollHeight, behavior: "smooth" });
  });
  document.getElementById("composer").appendChild(toBottom);
  function showToBottom() {
    toBottom.hidden = atBottom() || log.scrollHeight <= log.clientHeight;
  }
  log.addEventListener("scroll", showToBottom, { passive: true });
  new ResizeObserver(showToBottom).observe(log);
  new MutationObserver(showToBottom).observe(log, { childList: true, subtree: true, characterData: true });

  function append(node) {
    const follow = atBottom();
    // The working line stays below everything else.
    log.insertBefore(node, working?.node.parentNode === log ? working.node : null);
    if (follow) {
      log.scrollTop = log.scrollHeight;
    }
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  const STARTERS = [
    ["book", "Give me a tour of this project", "Give me a short tour of this project."],
    ["check", "Review my uncommitted changes", "/review"],
    ["spark", "Set up AGENTS.md for this project", "/init"],
    ["tools", "Customize how I work", "/customize"],
  ];

  function welcome() {
    const node = element("div", "welcome");
    const panda = element("img");
    panda.src = document.body.dataset.panda;
    panda.alt = "";
    const title = firstTime ? "Hi, I'm Crumb!" : "What shall we bake today?";
    const text = firstTime
      ? "Nice to meet you. I'm the little panda who reads, edits and runs code with you. The mode picker below sets how much I may do on my own."
      : "Ask me to explain, change or run something in this workspace.";
    const starters = element("div", "starters");
    for (const [name, label, prompt] of STARTERS) {
      const starter = element("button", "starter");
      starter.type = "button";
      starter.append(window.crumbIcon(name), element("span", "", label));
      starter.addEventListener("click", () => vscode.postMessage({ type: "prompt", text: prompt }));
      starters.appendChild(starter);
    }
    resumeButton = element("button", "starter resume-starter");
    resumeButton.type = "button";
    resumeButton.addEventListener("click", () => vscode.postMessage({ type: "resumeLast" }));
    starters.appendChild(resumeButton);
    drawResume();
    for (const name of ["cookie", "spark", "leaf"]) {
      const doodle = element("span", "doodle " + name);
      doodle.appendChild(window.crumbIcon(name));
      node.appendChild(doodle);
    }
    node.append(panda, element("h1", "", title), element("p", "", text), starters);
    node.appendChild(element("p", "hint", "@ attaches a file · / runs a command"));
    log.appendChild(node);
  }

  /** Shows "Resume last session" with the session's title, or hides it when there is none. */
  function drawResume() {
    if (!resumeButton) {
      return;
    }
    const state = window.crumbComposer.resumeStarter(lastSession);
    resumeButton.hidden = state.hidden;
    resumeButton.setAttribute("aria-label", state.ariaLabel || state.label);
    resumeButton.title = lastSession?.title || "";
    const parts = [window.crumbIcon("restore"), element("span", "", state.label)];
    if (state.detail) {
      parts.push(element("span", "starter-detail", "· " + state.detail));
    }
    resumeButton.replaceChildren(...parts);
  }

  /** Moves on to another block, timing the thought that just ended. */
  function setCurrent(next) {
    if (current?.kind === "thought" && current !== next) {
      const seconds = Math.round((Date.now() - current.started) / 1000);
      current.label.textContent = seconds >= 1 ? `Thought for ${duration(seconds)}` : "Thought";
      current.label.parentNode.classList.remove("live");
    }
    current = next;
  }

  function duration(seconds) {
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  }

  const WORDS = (
    "Thinking Figuring Discombobulating Pondering Kneading Proofing Baking Whisking Simmering Noodling " +
    "Percolating Ruminating Cogitating Untangling Tinkering Conjuring Wrangling Marinating Puzzling " +
    "Scheming Brewing Munching Sifting Folding Glazing Toasting Sleuthing Spelunking Recombobulating " +
    "Finagling Mulling Hatching Vibing Doodling Frolicking Chewing Deliberating Synthesizing Crumbling Sprinkling"
  ).split(" ");
  const GLYPHS = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
  /** The animated line shown while a turn runs. */
  let working = null;

  function startWorking() {
    if (working) {
      return;
    }
    const node = element("div", "working");
    node.setAttribute("aria-hidden", "true");
    const glyph = element("span", "glyph", GLYPHS[4]);
    const word = element("span", "word");
    const time = element("span", "time");
    node.append(glyph, word, time);
    const started = Date.now();
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    let ticks = 0;
    const tick = () => {
      if (!still) {
        glyph.textContent = GLYPHS[ticks % GLYPHS.length];
      }
      if (ticks % 25 === 0) {
        word.textContent = WORDS[Math.floor(Math.random() * WORDS.length)] + "…";
      }
      time.textContent = `(${duration(Math.floor((Date.now() - started) / 1000))} · esc to stop)`;
      ticks++;
    };
    tick();
    working = { node, timer: setInterval(tick, 120) };
    log.appendChild(node);
    log.scrollTop = log.scrollHeight;
  }

  function stopWorking() {
    if (working) {
      clearInterval(working.timer);
      working.node.remove();
      working = null;
    }
  }

  /** The open message editor's cancel, if one is open. */
  let cancelEdit = null;
  window.crumbPopups.push(() => {
    const open = !!cancelEdit;
    cancelEdit?.();
    return open;
  });

  function editable(node, id) {
    if (id === undefined) {
      return;
    }
    node.dataset.id = id;
    node.classList.add("editable");
    node.tabIndex = 0;
    node.title = "Click to edit and send again";
    node.addEventListener("click", (event) => {
      if (!event.target.closest("button, a, img, .edit") && !String(window.getSelection())) {
        editMessage(node);
      }
    });
    node.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && event.target === node) {
        event.preventDefault();
        editMessage(node);
      }
    });
  }

  // ---- Rewind and fork from a sent message ------------------------------------

  /** What the connected Crumb supports, from the extension's `branching` message. */
  let branching = { rewind: false, rewindCode: false, fork: false };
  /** The open rewind/fork menu and the button that opened it. */
  let branchOpen = null;

  function drawBranching(next) {
    branching = { rewind: !!next.rewind, rewindCode: !!next.rewindCode, fork: !!next.fork };
    log.classList.toggle("no-branching", !branching.rewind && !branching.fork);
    closeBranchMenu();
  }

  function closeBranchMenu() {
    if (!branchOpen) {
      return false;
    }
    branchOpen.menu.remove();
    branchOpen.button.setAttribute("aria-expanded", "false");
    branchOpen = null;
    return true;
  }
  window.crumbPopups.push(() => {
    const owner = branchOpen?.button;
    const open = closeBranchMenu();
    owner?.focus();
    return open;
  });
  document.addEventListener("click", (event) => {
    if (branchOpen && !branchOpen.menu.contains(event.target) && !branchOpen.button.contains(event.target)) {
      closeBranchMenu();
    }
  });

  // Hidden until the connected Crumb says what it supports.
  log.classList.add("no-branching");

  /** The rows of a sent message's menu; each makes the message to post. */
  function branchItems(node) {
    const id = Number(node.dataset.id);
    const text = () => node.querySelector(".user-text")?.textContent ?? "";
    const items = [];
    if (branching.rewind) {
      items.push({
        icon: "undo",
        label: "Rewind to here",
        detail: "Go back to before this message and edit it",
        message: () => ({ type: "rewind", id, text: text() }),
      });
    }
    if (branching.rewindCode) {
      items.push({
        icon: "restore",
        label: "Rewind conversation and code",
        detail: "Also put back the files Crumb changed since",
        message: () => ({ type: "rewind", id, text: text(), code: true }),
      });
    }
    if (branching.fork) {
      items.push({
        icon: "fork",
        label: "Fork from here",
        detail: "Continue from this reply in a new session",
        message: () => ({ type: "fork", id }),
      });
    }
    return items;
  }

  function openBranchMenu(node, button) {
    const same = branchOpen?.button === button;
    closeBranchMenu();
    const items = branchItems(node);
    if (same || busy || !items.length) {
      return;
    }
    const menu = element("div", "menu branch-menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Rewind or fork");
    for (const item of items) {
      const row = element("button");
      row.type = "button";
      row.setAttribute("role", "menuitem");
      row.append(window.crumbIcon(item.icon), element("span", "label", item.label), element("small", "", item.detail));
      row.addEventListener("click", (event) => {
        event.stopPropagation();
        closeBranchMenu();
        if (!busy) {
          vscode.postMessage(item.message());
        }
      });
      menu.appendChild(row);
    }
    menu.addEventListener("keydown", (event) => {
      const rows = [...menu.querySelectorAll("button")];
      const at = rows.indexOf(document.activeElement);
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (step) {
        event.preventDefault();
        rows[(at + step + rows.length) % rows.length]?.focus();
      } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        rows[event.key === "Home" ? 0 : rows.length - 1]?.focus();
      } else if (event.key === "Tab") {
        closeBranchMenu();
      }
    });
    // Open upwards when the message sits near the bottom of the chat.
    const room = log.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom;
    menu.classList.toggle("up", room < 150);
    node.appendChild(menu);
    button.setAttribute("aria-expanded", "true");
    branchOpen = { menu, button };
    menu.querySelector("button")?.focus();
  }

  /** The curved arrow beside a sent message that opens its rewind and fork menu. */
  function branchButton(node) {
    const button = element("button", "icon branch");
    button.type = "button";
    button.title = "Rewind or fork from here";
    button.setAttribute("aria-label", "Rewind or fork from this message");
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
    button.appendChild(window.crumbIcon("undo"));
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      openBranchMenu(node, button);
    });
    node.appendChild(button);
  }

  /** Puts text in the message box to edit, replacing what was there. */
  function fillInput(text) {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  function editMessage(node) {
    if (busy || node.classList.contains("editing")) {
      return;
    }
    cancelEdit?.();
    const box = element("textarea");
    box.value = node.querySelector(".user-text").textContent;
    box.setAttribute("aria-label", "Edit message");
    const cancel = element("button", "link", "Cancel");
    cancel.type = "button";
    const resend = element("button", "icon");
    resend.type = "button";
    resend.title = "Send (Enter)";
    resend.setAttribute("aria-label", "Send");
    resend.appendChild(window.crumbIcon("send"));
    const actions = element("div", "edit-actions");
    actions.append(element("span", "", "Later replies are replaced. Changed files stay."), cancel, resend);
    const editor = element("div", "edit");
    editor.append(box, actions);
    const fit = () => {
      box.style.height = "auto";
      box.style.height = box.scrollHeight + "px";
    };
    const close = () => {
      editor.remove();
      node.classList.remove("editing");
      cancelEdit = null;
    };
    const submitEdit = () => {
      const text = box.value;
      if (text.trim() && !busy) {
        close();
        vscode.postMessage({ type: "edit", id: Number(node.dataset.id), text });
      }
    };
    cancel.addEventListener("click", (event) => {
      event.stopPropagation();
      close();
    });
    resend.addEventListener("click", submitEdit);
    box.addEventListener("input", fit);
    box.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        submitEdit();
      }
    });
    node.classList.add("editing");
    node.appendChild(editor);
    cancelEdit = close;
    fit();
    box.focus();
  }

  /** Drops the message `id` and everything after it. */
  function truncate(id) {
    cancelEdit?.();
    let node = log.querySelector(`.message.user[data-id="${Number(id)}"]`);
    while (node && node !== working?.node) {
      const next = node.nextSibling;
      node.remove();
      node = next;
    }
    current = null;
    dirty.clear();
  }

  function clock(at) {
    return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function actionButton(icon, label, run) {
    const button = element("button", "icon");
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.appendChild(window.crumbIcon(icon));
    button.addEventListener("click", () => run(button));
    return button;
  }

  /** The actions and details under the last turn's reply, added once. */
  function closeTurn(at) {
    // A message that steered the turn is part of it, not the start of another.
    // A turn Crumb started itself begins at its "Continued after reports" label.
    const user = [...log.querySelectorAll(".message.user:not(.steered), .agent-turn")].pop();
    if (!user) {
      return;
    }
    const replies = [];
    for (let node = user.nextElementSibling; node; node = node.nextElementSibling) {
      if (node.classList.contains("turn-actions")) {
        return;
      }
      if (node.classList.contains("assistant")) {
        replies.push(node);
      }
    }
    if (showSteps === "collapsed") {
      foldSteps(user);
    }
    const bar = element("div", "turn-actions");
    if (replies.length) {
      const copy = actionButton("copy", "Copy", () => {
        // The raw Markdown, not the rendered page.
        void navigator.clipboard.writeText(replies.map((reply) => reply.crumbText).join("\n\n")).then(() => {
          copy.replaceChildren(window.crumbIcon("check"));
          setTimeout(() => copy.replaceChildren(window.crumbIcon("copy")), 1500);
        });
      });
      // Only Copy is offered under a reply; the time sits on the right.
      bar.append(copy);
    }
    if (user.dataset.id !== undefined) {
      bar.dataset.turn = user.dataset.id;
    }
    const stamp = element("span", "stamp", at ? clock(at) : "");
    bar.appendChild(stamp);
    append(bar);
  }

  /** Folds a finished turn's steps into one line above its final answer. */
  function foldSteps(user) {
    const nodes = [];
    for (let node = user.nextElementSibling; node && node !== working?.node; node = node.nextElementSibling) {
      nodes.push(node);
    }
    const answer = nodes.filter((node) => node.classList.contains("assistant")).pop();
    const last = answer ? nodes.indexOf(answer) : nodes.length;
    const folded = nodes
      .slice(0, last)
      .filter((node) => !node.matches(".user-stamp, .notice, .steps-fold, .message.user"));
    const rows = folded.filter((node) => node.classList.contains("tool"));
    if (!rows.length) {
      return;
    }
    let added = 0;
    let removed = 0;
    for (const row of rows) {
      added += row.crumbLines?.added ?? 0;
      removed += row.crumbLines?.removed ?? 0;
    }
    const failed = rows.some((row) => row.dataset.status === "failed");
    const fold = element("details", "steps-fold");
    const summary = element("summary");
    const dot = steps.dotNode(document, failed ? "failed" : "completed");
    const label = element("span", "steps-label", steps.foldSummary(rows.length, added, removed));
    summary.append(dot, label, window.crumbIcon("chevron"));
    const body = element("div", "steps-body");
    folded[0].before(fold);
    body.append(...folded);
    fold.append(summary, body);
  }

  function turnMeta({ id, model, cost, unit }) {
    const stamp = log.querySelector(`.turn-actions[data-turn="${Number(id)}"] .stamp`);
    if (!stamp) {
      return;
    }
    // The turn's cost replaces the model name; the model stays in the tooltip.
    const spent = typeof cost === "number" ? `${cost.toFixed(cost >= 1 ? 2 : 4)} ${unit}` : "";
    // The time stays alone; the model and the turn's cost are in the tooltip.
    stamp.title = [model, spent && `this turn cost ${spent}`].filter(Boolean).join(" · ");
  }

  const placeholder = input.placeholder;
  /** The likely next message, shown grey in the empty box for Tab to take. */
  let suggestion = "";

  function suggest(text) {
    suggestion = text;
    input.placeholder = text ? `${text}  (Tab)` : placeholder;
  }

  function showVote({ id, rating }) {
    for (const button of log.querySelectorAll(`.turn-actions[data-turn="${Number(id)}"] [data-rating]`)) {
      button.setAttribute("aria-pressed", String(button.dataset.rating === rating));
    }
  }

  /** Crumb has taken its next step, so the steering messages before it are read. */
  function pickedUp() {
    for (const node of steering) {
      node.classList.remove("queued");
      node.removeAttribute("title");
    }
    steering.clear();
  }

  /**
   * Lets go of finished steps when a new message starts a turn. Agents may
   * reuse tool ids across turns (Crumb numbers them from call-1 each turn), so
   * a kept step would be overwritten by a later turn's step with the same id.
   * Running steps stay: a command moved to the background still reports.
   */
  function forgetFinishedTools() {
    for (const [id, tool] of tools) {
      if (!["pending", "in_progress"].includes(tool.details.dataset.status)) {
        tools.delete(id);
      }
    }
  }

  function addUser(text, attachments, id, at, steered) {
    forgetFinishedTools();
    suggest("");
    // A steering message lands mid-turn; the reply streaming above it carries on.
    if (!steered) {
      setCurrent(null);
    }
    log.querySelector(".welcome")?.remove();
    const node = element("div", "message user");
    if (steered) {
      node.classList.add("queued", "steered");
      node.title = "Waiting for Crumb's next step";
      steering.add(node);
    }
    const body = element("div", "user-text");
    window.crumbMentionText(body, text);
    node.appendChild(body);
    editable(node, id);
    if (id !== undefined && !steered) {
      branchButton(node);
    }
    // A file named inline with @ reads in the sentence; only other
    // attachments get a chip under the message.
    const named = new Set(
      window
        .crumbMentionParts(text || "")
        .filter((part) => part.mention)
        .map((part) => part.text.slice(1).split("/").pop()),
    );
    const shownItems = (attachments || []).filter((item) => item.preview || !named.has(item.label));
    if (shownItems.length) {
      const list = element("div", "attached");
      for (const item of shownItems) {
        list.appendChild(item.preview ? window.crumbImageChip(item.label, item.preview) : element("span", "chip", item.label));
      }
      node.appendChild(list);
    }
    append(node);
    if (body.scrollHeight > body.clientHeight + 4) {
      body.classList.add("clipped");
      const more = element("button", "show-more", "Show more");
      more.type = "button";
      more.addEventListener("click", () => {
        const open = body.classList.toggle("open");
        more.textContent = open ? "Show less" : "Show more";
        more.classList.toggle("less", open);
      });
      body.after(more);
    }
    return node;
  }

  function setChips(items) {
    chipItems = items;
    chipCount = items.length;
    drawSend();
    const state = window.crumbComposer.fileChipState(activeFile, items);
    fileChipBox.hidden = state.hidden;
    fileChipBox.classList.toggle("included", state.included);
    activeFileId = state.attachedId;
    fileChipRemove.hidden = !state.included;
    fileChipRemove.setAttribute("aria-label", state.removeLabel);
    fileChipRemove.title = state.removeLabel;
    fileChip.setAttribute("aria-pressed", String(state.included));
    fileChip.setAttribute("aria-label", state.ariaLabel);
    fileChip.title = state.title;
    fileChip.replaceChildren(window.crumbIcon(state.included ? "check" : "file"), element("span", "", state.label));
    chips.replaceChildren(
      ...state.shown.map((item) => {
        const chip = item.preview
          ? window.crumbImageChip(item.label, item.preview)
          : element("span", "chip " + item.kind, item.label);
        chip.title = item.detail;
        const remove = element("button", "chip-remove");
        remove.type = "button";
        remove.appendChild(window.crumbIcon("close"));
        remove.dataset.remove = item.id;
        remove.setAttribute("aria-label", "Remove " + item.label);
        remove.title = "Remove " + item.label;
        chip.appendChild(remove);
        return chip;
      }),
    );
  }

  /** An answer Crumb is reworking, shown faded until the new one starts. */
  let staleDraft = null;

  /** A turn that ends without a new answer keeps the reworked one as it was. */
  function settleDraft() {
    if (staleDraft) {
      staleDraft.classList.remove("revising");
      staleDraft.removeAttribute("title");
      staleDraft = null;
    }
  }

  function addChunk(kind, text, id, attachments) {
    if (kind === "user") {
      addUserChunk(text, id, attachments);
      return;
    }
    if (!current || current.kind !== kind) {
      pickedUp();
      if (kind === "thought") {
        const details = element("details", "thought");
        const summary = element("summary", busy ? "live" : "");
        const label = element("span", "", busy ? "Thinking…" : "Thought");
        summary.append(window.crumbIcon("brain"), label);
        const body = element("div", "markdown");
        details.append(summary, body);
        append(details);
        setCurrent({ kind, body, label, started: Date.now(), text: "" });
      } else {
        const body = element("div", "message assistant markdown");
        if (staleDraft) {
          staleDraft.remove();
          staleDraft = null;
        }
        append(body);
        setCurrent({ kind, body, text: "" });
      }
    }
    current.text += text;
    current.body.crumbText = current.text;
    dirty.add(current);
    scheduleRender();
  }

  /** A replayed user message; consecutive chunks join into one bubble. */
  function addUserChunk(text, id, attachments) {
    if (current && current.kind === "user") {
      current.text += text;
      window.crumbMentionText(current.body.querySelector(".user-text"), current.text);
      return;
    }
    // Replayed turns have no end of their own.
    closeTurn();
    const node = addUser(text, attachments, id);
    current = { kind: "user", body: node, text };
  }

  function scheduleRender() {
    if (renderQueued) {
      return;
    }
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      const follow = atBottom();
      for (const block of dirty) {
        block.body.innerHTML = links.linkify(renderMarkdown(block.text));
        window.crumbHighlight.decorate(block.body);
      }
      dirty.clear();
      if (follow) {
        log.scrollTop = log.scrollHeight;
      }
    });
  }

  const STATUS_LABEL = {
    pending: "Waiting",
    in_progress: "Running",
    completed: "Done",
    failed: "Failed",
  };

  /** Icon, then the verb while the call runs and once it has ended. */
  const ACTIVITY = {
    read: ["file", "Reading", "Read"],
    list: ["folder", "Listing", "Listed"],
    search: ["search", "Searching", "Searched"],
    edit: ["edit", "Updating", "Updated"],
    write: ["edit", "Writing", "Wrote"],
    execute: ["terminal", "Running", "Ran"],
    fetch: ["globe", "Fetching", "Fetched"],
    delete: ["trash", "Deleting", "Deleted"],
    move: ["move", "Moving", "Moved"],
    think: ["check", "Planning", "Planned"],
    agent: ["agent", "Delegating", "Delegated"],
    memory: ["brain", "Remembering", "Remembered"],
    skill: ["spark", "Loading skill", "Loaded skill"],
    mcp: ["plug", "Calling", "Called"],
    other: ["tools", "Using", "Used"],
  };

  /** Crumb titles a call `tool_name: detail`. */
  function activityOf(title, kind) {
    const match = /^([A-Za-z0-9_.-]+)(?::\s*([\s\S]*))?$/.exec(title);
    const name = match?.[1].toLowerCase() ?? "";
    let key = ACTIVITY[kind] ? kind : "other";
    if (name.startsWith("mcp")) {
      key = "mcp";
    } else if (/agent|delegate|spawn/.test(name)) {
      key = "agent";
    } else if (/memory|remember/.test(name)) {
      key = "memory";
    } else if (name.includes("skill")) {
      key = "skill";
    } else if (key === "read" && name.includes("list")) {
      key = "list";
    } else if (key === "edit" && /write|create/.test(name)) {
      key = "write";
    }
    const target = match ? match[2] || (key === "other" || key === "mcp" ? name.replace(/_+/g, " ") : "") : title;
    return { key, target };
  }

  function drawTool(tool) {
    const { key, target } = activityOf(tool.name, tool.kind);
    const state = tool.details.dataset.status;
    tool.details.dataset.kind = key;
    steps.setDot(tool.dot, state);
    tool.verb.textContent = steps.stepName(key, tool.name.split(":")[0]);
    const described = key === "execute" && tool.description;
    tool.title.textContent = described ? tool.description : target;
    tool.title.title = target;
    tool.details.classList.toggle("described", Boolean(described));
    tool.status.textContent = state === "failed" || state === "pending" ? STATUS_LABEL[state] : "";
    if (key === "execute" && state === "failed" && typeof tool.exitCode === "number" && tool.exitCode !== 0) {
      tool.status.textContent = `Exit code ${tool.exitCode}`;
    }
    if (key === "execute" && target) {
      if (!tool.command) {
        tool.command = steps.commandBlock(document, target, (text) => navigator.clipboard.writeText(text));
        tool.files.before(tool.command);
        // One card: the command, then its output under a line. The step
        // stays folded to one row until it is opened, or until it fails.
        tool.command.append(tool.outputBox);
        tool.outputBox.open = true;
        tool.outputTouched = true;
      }
      tool.command.crumbSet(target);
      if (state === "failed" && !tool.openedOnFailure) {
        tool.openedOnFailure = true;
        tool.details.open = true;
      }
    }
  }

  /** Each helper's report as a chip that opens to the whole report; the raw output stays behind its toggle. */
  function showReports(tool, text) {
    const reports = steps.parseReports(text);
    if (!reports.length) {
      tool.reports?.remove();
      tool.reports = null;
      return;
    }
    if (!tool.reports) {
      tool.reports = element("div", "reports");
      tool.files.before(tool.reports);
    }
    const render = (markdown) => links.linkify(renderMarkdown(markdown));
    tool.reports.replaceChildren(...reports.map((report) => status.agentRow(document, report, render, window.crumbIcon("info"))));
    tool.details.open = true;
    if (!tool.outputTouched) {
      tool.outputBox.open = false;
    }
  }

  /** The helper agents a delegating step started, keyed by id or title. */
  const agentCards = new Map();

  function agentsBox(tool) {
    if (!tool.agents) {
      tool.agents = element("div", "subagents");
      tool.files.before(tool.agents);
      tool.details.open = true;
    }
    return tool.agents;
  }

  function addAgentCard(tool, agent) {
    const card = steps.agentCard(document, agent);
    agentsBox(tool).appendChild(card);
    for (const key of [agent.id, agent.title].filter(Boolean)) {
      agentCards.set(key, card);
    }
    return card;
  }

  function showAgents(tool, agents) {
    for (const agent of agents) {
      const card = agentCards.get(agent.id) || agentCards.get(agent.title);
      if (card && tool.agents?.contains(card)) {
        card.crumbUpdate(agent);
      } else {
        addAgentCard(tool, agent);
      }
    }
  }

  /** A running command card offers "Move to background" while Crumb lists it as a foreground command. */
  function syncShellCards(items) {
    const live = [...tools.values()].filter(
      (tool) => tool.kind === "execute" && ["pending", "in_progress"].includes(tool.details.dataset.status),
    );
    const ids = steps.pairForeground(
      live.map((tool) => ({ title: tool.name })),
      items,
    );
    for (const tool of tools.values()) {
      const index = live.indexOf(tool);
      setMoveButton(tool, index >= 0 ? ids[index] : undefined);
    }
  }

  function setMoveButton(tool, id) {
    if (!id) {
      tool.moveButton?.remove();
      tool.moveButton = undefined;
      return;
    }
    if (!tool.moveButton) {
      const move = element("button", "small tool-move", "Move to background");
      move.type = "button";
      move.title = "Keep this command running as a background job and let Crumb carry on";
      move.addEventListener("click", (event) => {
        // The button sits in the card's summary; it must not fold the card.
        event.preventDefault();
        event.stopPropagation();
        move.disabled = true;
        move.textContent = "Moving…";
        vscode.postMessage({ type: "backgroundItem", id: move.dataset.id });
      });
      tool.status.parentNode.appendChild(move);
      tool.moveButton = move;
    }
    tool.moveButton.dataset.id = id;
  }

  /** Live status from `_crumb/running`: helpers update their card; a new one joins the running delegating step. */
  function syncAgents(items) {
    const live = [...tools.values()].filter(
      (tool) => tool.details.dataset.kind === "agent" && ["pending", "in_progress"].includes(tool.details.dataset.status),
    );
    for (const item of items) {
      if (item.kind !== "agent") {
        continue;
      }
      const agent = {
        id: item.id,
        title: item.title || item.name,
        brief: item.brief,
        status: item.status,
        activity: item.activity,
        tokens: item.tokens,
        model: item.model,
        elapsedMs: item.elapsedMs,
      };
      const card = agentCards.get(item.id) || agentCards.get(agent.title) || agentCards.get(item.name);
      if (card) {
        card.crumbUpdate(agent);
        agentCards.set(item.id, card);
      } else if (item.active && live.length) {
        addAgentCard(live[live.length - 1], agent);
      }
    }
  }

  /** The card of a delegated sub-agent, by its id or title. */
  function findAgentCard(agent) {
    return agentCards.get(agent.id) || agentCards.get(agent.title);
  }

  /**
   * `_crumb/agent_started`: the delegating step's card is updated; else the
   * helper joins the running delegating step, or gets a row of its own.
   */
  function agentStarted(agent) {
    const card = findAgentCard(agent);
    if (card) {
      card.crumbUpdate(agent);
      agentCards.set(agent.id, card);
      return;
    }
    const live = [...tools.values()].filter(
      (tool) => tool.details.dataset.kind === "agent" && ["pending", "in_progress"].includes(tool.details.dataset.status),
    );
    if (live.length) {
      addAgentCard(live[live.length - 1], agent);
      return;
    }
    const box = element("div", "subagents standalone");
    const added = steps.agentCard(document, agent);
    box.appendChild(added);
    for (const key of [agent.id, agent.title].filter(Boolean)) {
      agentCards.set(key, added);
    }
    setCurrent(null);
    append(box);
  }

  /** `_crumb/agent_report`: the helper's row turns done or failed, and its report shows as a pill. */
  function agentReport(report) {
    findAgentCard(report)?.crumbUpdate({
      status: report.status,
      activity: report.firstLine,
      tokens: report.tokens,
      model: report.model,
      elapsedMs: report.elapsedMs,
    });
    const render = (markdown) => links.linkify(renderMarkdown(markdown));
    const box = element("div", "reports standalone");
    box.appendChild(
      status.agentRow(
        document,
        { title: report.title, status: report.status, body: report.report || report.firstLine || "", files: report.changedFiles },
        render,
        window.crumbIcon("info"),
      ),
    );
    setCurrent(null);
    append(box);
  }

  /** A turn Crumb started itself after reports came in: it opens under its own label. */
  function agentTurn() {
    setCurrent(null);
    closeTurn();
    suggest("");
    log.querySelector(".welcome")?.remove();
    const label = element("div", "agent-turn", "Continued after reports");
    label.title = "Crumb read its sub-agents' reports and carried on";
    append(label);
  }

  /** Short output shows at once; longer output waits behind its toggle. */
  const SHORT_OUTPUT = 4;

  /** Command output this short opens without a click. */
  const SHORT_SHELL_LINES = 6;

  function showOutput(tool, raw) {
    const shell = tool.kind === "execute" ? steps.shellOutput(raw) : null;
    const text = shell ? shell.body : raw;
    tool.exitCode = shell ? shell.code : null;
    const folded = shell && !tool.outputExpanded ? steps.foldLines(text, 6, 5) : null;
    if (folded) {
      // Long command output shows its first and last lines; the rest opens in place.
      const more = element("button", "more-lines", `${folded.hidden} more lines`);
      more.type = "button";
      more.addEventListener("click", (event) => {
        event.stopPropagation();
        tool.outputExpanded = true;
        showOutput(tool, tool.outputText ?? "");
      });
      const head = element("span", "output-part");
      head.innerHTML = links.linkify(escapeHtml(folded.head));
      const tail = element("span", "output-part");
      tail.innerHTML = links.linkify(escapeHtml(folded.tail));
      tool.output.replaceChildren(head, more, tail);
    } else {
      tool.output.innerHTML = links.linkify(escapeHtml(text));
    }
    const lines = steps.textLines(text).length;
    if (shell) {
      const total = tool.totalLines ?? lines;
      tool.stat.textContent = total ? `${total} ${total === 1 ? "line" : "lines"}` : "";
      // Short output shows at once; long output waits for a click.
      if (!tool.userToggled && tool.details.dataset.status !== "failed") {
        tool.details.open = lines > 0 && lines <= SHORT_SHELL_LINES;
      }
    }
    tool.outputBox.hidden = !lines;
    tool.outputLabel.textContent = lines === 1 ? "Output · 1 line" : `Output · ${lines} lines`;
    if (!tool.outputTouched) {
      tool.outputBox.open = lines <= SHORT_OUTPUT || tool.details.dataset.status === "failed";
    }
  }

  function updateTool(update) {
    let tool = tools.get(update.id);
    if (!tool) {
      const details = element("details", "tool");
      const summary = element("summary");
      const dot = steps.dotNode(document, update.status || "pending");
      const verb = element("span", "verb");
      const title = element("span", "title");
      const stat = element("span", "stat");
      const status = element("span", "status");
      summary.append(dot, verb, title, stat, status);
      const files = element("ul", "files");
      const output = element("pre", "output");
      const outputBox = element("details", "tool-output");
      const outputLabel = element("summary", "", "Output");
      outputBox.append(outputLabel, output);
      outputBox.hidden = true;
      outputLabel.addEventListener("click", () => {
        tool.outputTouched = true;
      });
      const diffs = element("div");
      details.append(summary, files, diffs, outputBox);
      tool = { details, dot, verb, title, stat, status, files, diffs, output, outputBox, outputLabel, name: "", kind: "other" };
      // Once the user opens or closes a step, Crumb leaves it that way.
      summary.addEventListener("click", () => {
        tool.userToggled = true;
      });
      tools.set(update.id, tool);
      setCurrent(null);
      pickedUp();
      append(details);
    }
    tool.name = update.title || tool.name;
    tool.kind = update.kind || tool.kind;
    tool.description = update.description || tool.description;
    if (update.status) {
      tool.details.dataset.status = update.status;
      if (!["pending", "in_progress"].includes(update.status)) {
        setMoveButton(tool, undefined);
      }
    }
    drawTool(tool);
    if (update.detail) {
      tool.stat.textContent = update.detail;
    }
    if (update.files) {
      tool.files.replaceChildren(
        ...update.files.map((file) => {
          const item = element("li");
          const link = element("a", "file-link", file);
          link.href = "#";
          link.dataset.path = file;
          item.appendChild(link);
          return item;
        }),
      );
    }
    if (update.output !== undefined) {
      tool.outputText = update.output;
      // A reloaded step keeps a preview; its line count is the whole output's.
      tool.totalLines = typeof update.lines === "number" ? update.lines : undefined;
    }
    if (update.output !== undefined || update.status) {
      showOutput(tool, tool.outputText ?? "");
      if (tool.kind === "execute") {
        drawTool(tool);
      }
    }
    if (update.output !== undefined && tool.details.dataset.kind === "agent") {
      showReports(tool, update.output);
    }
    if (update.agents) {
      showAgents(tool, update.agents);
    }
    if (tool.details.dataset.status === "failed" && tool.kind !== "execute") {
      const reason = tool.output.textContent.trim().split("\n")[0];
      tool.status.textContent = reason ? `Failed: ${reason.slice(0, 80)}` : STATUS_LABEL.failed;
      tool.status.title = reason;
    }
    if (update.diffs) {
      const blocks = update.diffs.map(diffBlock);
      tool.diffs.replaceChildren(...blocks.map((block) => block.node));
      const { added, removed } = steps.diffTotals(update.diffs);
      // A tool can report its diffs more than once; the header adds the change.
      const before = tool.details.crumbLines || { added: 0, removed: 0 };
      window.dispatchEvent(
        new CustomEvent("crumb-lines", { detail: { added: added - before.added, removed: removed - before.removed } }),
      );
      tool.details.crumbLines = { added, removed };
      tool.stat.replaceChildren(element("span", "plus", `+${added}`), element("span", "minus", `−${removed}`));
      // Edits show their change without a click.
      tool.details.open = true;
    }
  }

  /** The changed middle of a file, with three lines of context around it. */
  function diffBlock(diff) {
    const { before, after, head, tail } = steps.diffStats(diff.oldText, diff.newText);
    const node = element("div", "diff");
    node.appendChild(element("div", "path", diff.path));
    const add = (lines, start, className, sign) => {
      lines.slice(0, 400).forEach((line, index) => {
        const row = element("div", className);
        row.append(element("span", "num", String(start + index + 1)), element("span", "sign", sign), line);
        node.appendChild(row);
      });
    };
    const lead = Math.max(0, head - 3);
    const removed = before.slice(head, before.length - tail);
    const added = after.slice(head, after.length - tail);
    add(before.slice(lead, head), lead, "", " ");
    add(removed, head, "del", "-");
    add(added, head, "add", "+");
    add(after.slice(after.length - tail, after.length - tail + 3), after.length - tail, "", " ");
    return { node, added: added.length, removed: removed.length };
  }

  const STOP_NOTE = {
    cancelled: "Stopped.",
    max_tokens: "The reply reached the length limit.",
    max_turn_requests: "Crumb reached its step limit for this turn.",
    refusal: "The model declined to answer.",
  };

  function endTurn(reason, at) {
    settleDraft();
    setCurrent(null);
    const note = STOP_NOTE[reason];
    if (note) {
      append(element("div", "notice info", note));
    }
    closeTurn(at);
  }

  /** The recovery banner, above the message box. */
  let banner = null;
  function showRecovered(message) {
    clearRecovered();
    banner = window.crumbRecovery.bannerNode(document, message, (posted) => {
      clearRecovered();
      vscode.postMessage(posted);
    });
    form.parentNode.insertBefore(banner, form);
  }
  function clearRecovered() {
    banner?.remove();
    banner = null;
  }

  function notice(level, text) {
    setCurrent(null);
    const kind = level === "error" ? status.failureKind(text) : null;
    if (kind) {
      showRetry({ failed: true, kind: retry?.state.kind || kind, detail: text });
      retry = null;
      return;
    }
    append(element("div", "notice " + level, text));
  }

  /** The card while Crumb retries the model, counting down once a second. */
  let retry = null;

  function showRetry(state) {
    if (!retry) {
      const card = status.retryCard(document, (message) => {
        vscode.postMessage(message);
        // "Try again" sends the message anew; its new turn shows below.
        if (message.type === "retryPrompt") {
          card.remove();
        }
      });
      retry = { card, state, timer: null };
      setCurrent(null);
      append(card);
    }
    retry.state = { ...state, at: state.at ?? Date.now() };
    const draw = () => retry?.card.crumbSet(retry.state, Date.now());
    draw();
    clearInterval(retry.timer);
    retry.timer = state.failed ? null : setInterval(draw, 1000);
  }

  /** The model answered again: a live retry card goes; a failed one stays. */
  function clearRetry() {
    if (!retry) {
      return;
    }
    clearInterval(retry.timer);
    if (!retry.state.failed) {
      retry.card.remove();
    }
    retry = null;
  }

  /** `/compact`'s divider, pending until its result comes. */
  let compacting = null;

  function showCompaction(state) {
    if (!compacting) {
      compacting = status.compactDivider(document);
      setCurrent(null);
      append(compacting);
    }
    compacting.crumbSet(state);
    if (!state.pending) {
      compacting = null;
    }
  }

  /** The message box's border: focus colour while typing, a moving border while Crumb works. */
  function drawComposer() {
    form.classList.remove("focused", "working");
    form.classList.add(...steps.composerClasses(form.contains(document.activeElement), busy));
  }
  form.addEventListener("focusin", drawComposer);
  form.addEventListener("focusout", () => setTimeout(drawComposer));

  function setBusy(value) {
    busy = value;
    drawComposer();
    drawSend();
    log.classList.toggle("busy", busy);
    if (busy) {
      cancelEdit?.();
      closeBranchMenu();
    }
    stop.hidden = !value;
    send.title = value
      ? "Enter: steer the current turn\nAlt+Enter: queue for after it\nArrow beside: stop and send now"
      : "Send (Enter) · new line (Shift+Enter)\nWhile Crumb works: Enter steers, Alt+Enter queues";
    if (value) {
      startWorking();
    } else {
      setCurrent(null);
      stopWorking();
      closeTurn();
    }
  }

  function reset() {
    clearRetry();
    compacting = null;
    staleDraft = null;
    suggest("");
    current = null;
    tools.clear();
    agentCards.clear();
    dirty.clear();
    log.replaceChildren();
    firstTime = false;
    welcome();
    if (working) {
      log.appendChild(working.node);
    }
  }

  // Shared with approvals.js, which draws approval cards and diff links.
  window.crumbChat = {
    vscode,
    element,
    input,
    addBlock(node) {
      setCurrent(null);
      append(node);
    },
    toolBlock(id) {
      return tools.get(id)?.details;
    },
  };

  // ---- Wiring -----------------------------------------------------------------

  /** While a turn runs, `how` says whether to steer it, queue or replace it. */
  function submit(how) {
    const text = input.value;
    if (!window.crumbComposer.canSend(text, chipCount, busy)) {
      return;
    }
    input.value = "";
    grow();
    vscode.postMessage(busy ? { type: "followUp", text, how: how || "steer" } : { type: "prompt", text });
  }

  /** Send looks and reads as disabled while there is nothing to send. */
  function drawSend() {
    const ready = window.crumbComposer.canSend(input.value, chipCount, busy);
    send.setAttribute("aria-disabled", String(!ready));
    send.classList.toggle("blank", !ready);
  }

  function grow() {
    drawSend();
    input.style.height = "auto";
    input.style.height = input.scrollHeight + "px";
    window.crumbSyncMentions?.();
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit();
  });
  input.addEventListener("keydown", (event) => {
    const accepted = event.key === "Tab" && !event.shiftKey ? steps.acceptSuggestion(input.value, suggestion) : null;
    if (accepted) {
      event.preventDefault();
      input.value = accepted;
      suggest("");
      grow();
    } else if (event.key === "Escape" && !busy && suggestion && !input.value) {
      event.preventDefault();
      suggest("");
    } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submit(event.altKey ? "queue" : undefined);
    } else if (event.key === "Escape" && busy) {
      event.preventDefault();
      vscode.postMessage({ type: "cancel" });
    } else if ((event.key === "ArrowUp" || event.key === "ArrowDown") && browseHistory(event)) {
      event.preventDefault();
    }
  });

  /** Up and Down in the message box walk through the prompts sent in this chat. */
  let historyState = { index: -1, draft: "" };

  function browseHistory(event) {
    if (event.defaultPrevented || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) {
      return false;
    }
    if (input.selectionStart !== input.selectionEnd || document.querySelector("#composer [role=listbox]:not([hidden])")) {
      return false;
    }
    const up = event.key === "ArrowUp";
    const onEdge = up
      ? !input.value.slice(0, input.selectionStart).includes("\n")
      : !input.value.slice(input.selectionEnd).includes("\n");
    if (!onEdge) {
      return false;
    }
    const sent = [...log.querySelectorAll(".message.user .user-text")]
      .map((node) => node.textContent)
      .filter((text, index, all) => text && text !== all[index - 1]);
    const next = window.crumbComposer.historyStep(sent, historyState, up ? -1 : 1, input.value);
    if (!next) {
      return false;
    }
    historyState = next.state;
    input.value = next.text;
    input.setSelectionRange(input.value.length, input.value.length);
    grow();
    return true;
  }
  stop.addEventListener("click", () => vscode.postMessage({ type: "cancel" }));
  // Esc stops Crumb from anywhere in the view, unless a menu or popup used it first.
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !busy || event.defaultPrevented || event.target === input) {
      return;
    }
    if (event.target instanceof Element && event.target.closest("[role=menu], [role=listbox], [role=dialog], dialog")) {
      return;
    }
    event.preventDefault();
    vscode.postMessage({ type: "cancel" });
  });
  input.addEventListener("input", () => {
    // Typing leaves the history; the edited text becomes the draft.
    historyState = { index: -1, draft: "" };
    grow();
    // What the user types replaces the suggestion.
    if (input.value && suggestion) {
      suggest("");
    }
  });
  document.getElementById("attach").addEventListener("click", () => vscode.postMessage({ type: "attach" }));
  fileChip.addEventListener("click", () => vscode.postMessage({ type: "toggleActiveFile" }));
  fileChipRemove.addEventListener("click", () => {
    if (activeFileId) {
      vscode.postMessage({ type: "removeContext", id: activeFileId });
    }
  });
  sendMore.addEventListener("click", () => {
    const idle = !busy;
    window.crumbMenu(
      "send",
      "",
      [
        ...(idle ? [{ value: "send", name: "Send", hint: "Enter", icon: "send" }] : []),
        { value: "now", name: "Stop and Send", icon: "arrow", disabled: idle },
        { value: "queue", name: "Add to Queue", hint: "Alt+Enter", icon: "plus", disabled: idle },
        { value: "steer", name: "Steer with Message", hint: idle ? "" : "Enter", icon: "enter", disabled: idle },
      ],
      idle ? "send" : "steer",
      submit,
    );
  });
  // A pasted image is attached; pasted text goes into the box as usual.
  input.addEventListener("paste", (event) => {
    for (const item of event.clipboardData?.items ?? []) {
      const file = item.type.startsWith("image/") ? item.getAsFile() : null;
      if (!file) {
        continue;
      }
      event.preventDefault();
      const reader = new FileReader();
      reader.onload = () => {
        const data = String(reader.result).split(",")[1];
        vscode.postMessage({ type: "image", data, mimeType: file.type });
      };
      reader.readAsDataURL(file);
    }
  });

  chips.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-remove]");
    if (button) {
      vscode.postMessage({ type: "removeContext", id: button.dataset.remove });
    }
  });
  log.addEventListener("click", (event) => {
    const link = event.target.closest("a.file-link");
    if (!link) {
      return;
    }
    event.preventDefault();
    vscode.postMessage({
      type: "openFile",
      path: link.dataset.path,
      line: link.dataset.line,
      col: link.dataset.col,
      endLine: link.dataset.endLine,
    });
  });

  window.addEventListener("message", (event) => {
    const message = event.data;
    switch (message.type) {
      case "welcome":
        firstTime = message.firstTime;
        if (log.querySelector(".welcome")) {
          log.replaceChildren();
          welcome();
        }
        break;
      case "user":
        addUser(message.text, message.attachments, message.id, message.at, message.steered && busy);
        break;
      case "truncate":
        truncate(message.id);
        break;
      case "branching":
        drawBranching(message);
        break;
      case "fill":
        fillInput(String(message.text ?? ""));
        break;
      case "context":
        setChips(message.items);
        break;
      case "activeFile":
        activeFile = message.name ? { name: message.name, path: message.path, selection: message.selection } : null;
        setChips(chipItems);
        break;
      case "lastSession":
        lastSession = message.show ? { show: true, title: message.title } : null;
        drawResume();
        break;
      case "focusInput":
        input.focus();
        break;
      case "chunk":
        if (message.kind !== "user") {
          clearRetry();
        }
        addChunk(message.kind, message.text, message.id, message.attachments);
        break;
      case "revised":
        // Crumb is reworking this answer: it stays, faded, until the new one
        // starts, so the reply never blinks out.
        if (current?.kind === "message") {
          staleDraft?.remove();
          staleDraft = current.body;
          staleDraft.classList.add("revising");
          staleDraft.title = "Crumb is checking and reworking this answer";
          dirty.delete(current);
          current = null;
        }
        break;
      case "tool":
        clearRetry();
        updateTool(message);
        break;
      case "turnEnd":
        clearRetry();
        endTurn(message.stopReason, message.at);
        break;
      case "turnMeta":
        turnMeta(message);
        break;
      case "vote":
        showVote(message);
        break;
      case "suggest":
        suggest(message.text);
        break;
      case "notice":
        if (message.level === "error") {
          compacting?.remove();
          compacting = null;
        }
        notice(message.level, message.text);
        break;
      case "retrying":
        showRetry(message);
        break;
      case "compacting":
        showCompaction({ pending: true });
        break;
      case "compacted":
        showCompaction(message);
        break;
      case "recovered":
        showRecovered(message);
        break;
      case "recoveredClear":
        clearRecovered();
        break;
      case "busy":
        setBusy(message.busy);
        if (!message.busy) {
          pickedUp();
        }
        break;
      case "running":
        syncAgents(message.items || []);
        syncShellCards(message.items || []);
        break;
      case "agentStarted":
        agentStarted(message.agent);
        break;
      case "agentReport":
        agentReport(message.report);
        break;
      case "agentTurn":
        agentTurn();
        break;
      case "settings":
        showSteps = message.showSteps === "collapsed" ? "collapsed" : "all";
        break;
      case "reset":
        reset();
        break;
    }
  });

  welcome();
  drawSend();
  input.focus();
  // After every script has run, so none of them misses a message.
  document.addEventListener("DOMContentLoaded", () => vscode.postMessage({ type: "ready" }));
})();
