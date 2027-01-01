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
  /** `all` shows every step; `collapsed` folds a finished turn's steps into one line. */
  let showSteps = "all";
  /** Steering messages shown until Crumb's next step picks them up. */
  const steering = new Set();

  /** Attached context, shown as chips above the message box. */
  const chips = element("div", "chips");
  const addContext = element("button", "context-add");
  addContext.type = "button";
  addContext.append(window.crumbIcon("paperclip"), element("span", "", "Add context"));
  addContext.addEventListener("click", () => vscode.postMessage({ type: "attach" }));
  chips.appendChild(addContext);
  form.insertBefore(chips, input);
  let firstTime = false;
  let chipCount = 0;
  /** Where the `@` that opened the picker was typed. */
  let atPosition = -1;

  /** The block the next chunk of each kind is added to. */
  let current = null;
  const tools = new Map();
  let busy = false;
  let renderQueued = false;
  const dirty = new Set();

  function atBottom() {
    return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  }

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
    for (const name of ["cookie", "spark", "leaf"]) {
      const doodle = element("span", "doodle " + name);
      doodle.appendChild(window.crumbIcon(name));
      node.appendChild(doodle);
    }
    node.append(panda, element("h1", "", title), element("p", "", text), starters);
    node.appendChild(element("p", "hint", "@ attaches a file · / runs a command"));
    log.appendChild(node);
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
      const votes = [
        ["thumbUp", "Good response"],
        ["thumbDown", "Bad response"],
      ].map(([icon, label]) =>
        actionButton(icon, label, (button) => {
          const on = button.getAttribute("aria-pressed") !== "true";
          votes.forEach((other) => other.setAttribute("aria-pressed", String(on && other === button)));
          if (user.dataset.id !== undefined) {
            const rating = on ? button.dataset.rating : "none";
            vscode.postMessage({ type: "vote", id: Number(user.dataset.id), rating });
          }
        }),
      );
      votes.forEach((vote, index) => {
        vote.setAttribute("aria-pressed", "false");
        vote.dataset.rating = index ? "down" : "up";
      });
      bar.append(copy, ...votes);
    }
    if (user.dataset.id !== undefined) {
      bar.dataset.turn = user.dataset.id;
      bar.appendChild(
        actionButton("restore", "Retry (queued if Crumb is busy, else replaces later replies)", () => {
          const text = user.querySelector(".user-text").textContent;
          vscode.postMessage({ type: "retry", id: Number(user.dataset.id), text });
        }),
      );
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
    const spent = typeof cost === "number" ? `${cost.toFixed(cost >= 1 ? 2 : 4)} ${unit}` : "";
    const name = model ? model.slice(model.lastIndexOf("/") + 1) : "";
    stamp.textContent = [stamp.textContent, spent, name].filter(Boolean).join(" · ");
    stamp.title = model || "";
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

  function addUser(text, attachments, id, at, steered) {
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
    const body = element("div", "user-text", text);
    node.appendChild(body);
    editable(node, id);
    if (attachments && attachments.length) {
      const list = element("div", "attached");
      for (const item of attachments) {
        list.appendChild(item.preview ? window.crumbImageChip(item.label, item.preview) : element("span", "chip", item.label));
      }
      node.appendChild(list);
    }
    append(node);
    if (body.scrollHeight > body.clientHeight + 4) {
      body.classList.add("clipped");
      const more = element("button", "link", "Show more");
      more.type = "button";
      more.addEventListener("click", () => {
        const open = body.classList.toggle("open");
        more.textContent = open ? "Show less" : "Show more";
      });
      body.after(more);
    }
    if (at) {
      append(element("div", "stamp user-stamp", clock(at)));
    }
    return node;
  }

  function setChips(items) {
    chipCount = items.length;
    chips.replaceChildren(
      addContext,
      ...items.map((item) => {
        const chip = item.preview
          ? window.crumbImageChip(item.label, item.preview)
          : element("span", "chip " + item.kind, item.label);
        chip.title = item.detail;
        const remove = element("button", "chip-remove");
        remove.type = "button";
        remove.appendChild(window.crumbIcon("close"));
        remove.dataset.remove = item.id;
        remove.setAttribute("aria-label", "Remove " + item.label);
        chip.appendChild(remove);
        return chip;
      }),
    );
  }

  function addChunk(kind, text, id) {
    if (kind === "user") {
      addUserChunk(text, id);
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
  function addUserChunk(text, id) {
    if (current && current.kind === "user") {
      current.text += text;
      current.body.querySelector(".user-text").textContent = current.text;
      return;
    }
    // Replayed turns have no end of their own.
    closeTurn();
    const node = addUser(text, undefined, id);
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
    tool.title.textContent = target;
    tool.title.title = target;
    tool.status.textContent = state === "failed" || state === "pending" ? STATUS_LABEL[state] : "";
    if (key === "execute" && target) {
      if (!tool.command) {
        tool.command = steps.commandBlock(document, target, (text) => navigator.clipboard.writeText(text));
        tool.files.before(tool.command);
        // The command shows without a click; long output stays folded.
        tool.details.open = true;
      }
      tool.command.crumbSet(target);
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
    tool.reports.replaceChildren(...reports.map((report) => steps.reportChip(document, report, render, window.crumbIcon("info"))));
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
      steps.reportChip(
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

  function showOutput(tool, text) {
    tool.output.innerHTML = links.linkify(escapeHtml(text));
    const lines = steps.textLines(text).length;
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
      tools.set(update.id, tool);
      setCurrent(null);
      pickedUp();
      append(details);
    }
    tool.name = update.title || tool.name;
    tool.kind = update.kind || tool.kind;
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
    }
    if (update.output !== undefined || update.status) {
      showOutput(tool, tool.outputText ?? "");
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
    append(element("div", "notice " + level, text));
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
    if (busy) {
      cancelEdit?.();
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
    if (!text.trim() && !chipCount) {
      return;
    }
    input.value = "";
    grow();
    vscode.postMessage(busy ? { type: "followUp", text, how: how || "steer" } : { type: "prompt", text });
  }

  function grow() {
    input.style.height = "auto";
    input.style.height = input.scrollHeight + "px";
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
    }
  });
  stop.addEventListener("click", () => vscode.postMessage({ type: "cancel" }));
  input.addEventListener("input", () => {
    grow();
    // What the user types replaces the suggestion.
    if (input.value && suggestion) {
      suggest("");
    }
  });
  document.getElementById("attach").addEventListener("click", () => vscode.postMessage({ type: "attach" }));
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

  // Typing `@` at the start of a word opens the extension's picker.
  input.addEventListener("input", (event) => {
    if (event.inputType !== "insertText" || event.data !== "@") {
      return;
    }
    const at = input.selectionStart - 1;
    if (at === 0 || /\s/.test(input.value[at - 1])) {
      atPosition = at;
      vscode.postMessage({ type: "pickContext" });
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

  /** Drops the `@` that opened the picker once something was attached. */
  function contextPicked(picked) {
    if (picked && atPosition >= 0 && input.value[atPosition] === "@") {
      input.value = input.value.slice(0, atPosition) + input.value.slice(atPosition + 1);
      input.setSelectionRange(atPosition, atPosition);
    }
    atPosition = -1;
  }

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
      case "context":
        setChips(message.items);
        break;
      case "contextPicked":
        contextPicked(message.picked);
        break;
      case "focusInput":
        input.focus();
        break;
      case "chunk":
        addChunk(message.kind, message.text, message.id);
        break;
      case "revised":
        if (current?.kind === "message") {
          current.body.remove();
          dirty.delete(current);
          current = null;
        }
        break;
      case "tool":
        updateTool(message);
        break;
      case "turnEnd":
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
        notice(message.level, message.text);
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
  input.focus();
  // After every script has run, so none of them misses a message.
  document.addEventListener("DOMContentLoaded", () => vscode.postMessage({ type: "ready" }));
})();
