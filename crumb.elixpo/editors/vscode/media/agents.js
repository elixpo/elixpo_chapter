// A live tree of the sub-agents, commands and jobs working right now.
(function () {
  "use strict";

  const form = document.getElementById("composer");
  const icon = window.crumbIcon;
  const post = (message) => window.crumbPost(message);
  const board = node("section", "agent-board");
  board.hidden = true;
  board.setAttribute("aria-label", "Agents at work");
  form.parentNode.insertBefore(board, form);

  /** Ids seen active since the board last emptied, so finished ones stay until all are done. */
  const seen = new Set();
  let items = [];
  let received = 0;
  let collapsed = false;
  let timer = null;

  function node(tag, className, text) {
    const created = document.createElement(tag);
    created.className = className || "";
    if (text !== undefined) {
      created.textContent = text;
    }
    return created;
  }

  function button(className, label, name, run) {
    const created = node("button", className);
    created.type = "button";
    created.title = label;
    created.setAttribute("aria-label", label);
    created.appendChild(icon(name));
    created.addEventListener("click", run);
    return created;
  }

  function elapsed(item) {
    const running = item.active ? Date.now() - received : 0;
    const seconds = Math.floor(((item.elapsedMs || 0) + running) / 1000);
    const time = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return item.tokens ? `${time} · ${(item.tokens / 1000).toFixed(1)}K tokens` : time;
  }

  function row(item) {
    const created = node("li", "agent-node " + item.status);
    const head = node("div", "agent-head");
    const time = node("span", "agent-time", elapsed(item));
    time.dataset.id = item.id;
    head.append(node("i", "dot"), node("strong", "", item.name), node("span", "badge " + item.kind, item.kind), time);
    if (item.backgroundable) {
      // A foreground command moves on rather than stops; the turn carries on.
      head.append(
        button("icon agent-background", "Move " + item.name + " to the background", "move", () =>
          post({ type: "backgroundItem", id: item.id }),
        ),
      );
    } else if (item.active) {
      head.append(button("icon agent-stop", "Stop " + item.name, "close", () => post({ type: "stopItem", id: item.id })));
    }
    created.appendChild(head);
    if (item.activity) {
      created.appendChild(node("p", "agent-activity", item.activity));
    }
    return created;
  }

  function draw() {
    const active = items.filter((item) => item.active);
    if (!active.length) {
      seen.clear();
    }
    active.forEach((item) => seen.add(item.id));
    const shown = items.filter((item) => seen.has(item.id));
    board.hidden = !shown.length;
    clearInterval(timer);
    if (!shown.length) {
      return;
    }
    const head = node("header", "agent-root");
    const toggle = button("icon", collapsed ? "Show agents" : "Hide agents", "chevron", () => {
      collapsed = !collapsed;
      draw();
    });
    toggle.setAttribute("aria-expanded", String(!collapsed));
    head.append(
      icon("agent"),
      node("strong", "", "Crumb"),
      node("span", "agent-count", `${active.length} working · ${shown.length - active.length} finished`),
      button("icon", "Open the agent map", "maximize", openMap),
      toggle,
    );
    const tree = node("ul", "agent-tree");
    tree.hidden = collapsed;
    tree.append(...shown.map(row));
    board.replaceChildren(head, tree);
    timer = setInterval(() => {
      for (const time of board.querySelectorAll(".agent-time")) {
        const item = items.find((candidate) => candidate.id === time.dataset.id);
        if (item) {
          time.textContent = elapsed(item);
        }
      }
    }, 1000);
  }

  // ---- Agent map ---------------------------------------------------------------
  // The main agent and its sub-agents as a tree. Model and context size come
  // from the model picker and the usage meter; each helper's duration and tokens
  // from `_crumb/running`.

  const steps = window.crumbSteps;
  const opener = document.getElementById("agentMap");
  let modal = null;
  let model = "";
  let contextTokens = 0;
  let earlierOpen = false;
  let mapTimer = null;

  function mapRow(item, last) {
    const row = node("li", "map-agent" + (last ? " last" : ""));
    const dot = steps.dotNode(document, item.status);
    const title = node("span", "map-agent-title", item.name);
    title.title = item.activity || item.name;
    const time = node("span", "map-agent-time", steps.elapsed(mapElapsed(item)));
    time.dataset.id = item.id;
    const tokens = node("span", "map-agent-tokens", item.tokens !== undefined ? `${steps.tokens(item.tokens)} tokens` : "");
    const open = button("icon map-open", `Open the transcript of ${item.name}`, "chevron", () =>
      post({ type: "openItem", id: item.id }),
    );
    row.append(dot, title, node("span", "map-agent-status", steps.statusWord(item.status)), time, tokens, open);
    return row;
  }

  function mapElapsed(item) {
    return (item.elapsedMs || 0) + (item.active ? Date.now() - received : 0);
  }

  function drawMap() {
    if (!modal) {
      return;
    }
    const agents = items.filter((item) => item.kind === "agent");
    const live = agents.filter((item) => item.active);
    const earlier = agents.filter((item) => !item.active);
    const body = modal.querySelector(".agent-map-body");
    const count = node("div", "agent-map-count", agents.length + 1 === 1 ? "1 agent" : `${agents.length + 1} agents`);
    const main = node("div", "map-main");
    const about = ["Main agent", model, contextTokens ? `${steps.tokens(contextTokens)} tokens in context` : ""]
      .filter(Boolean)
      .join(" · ");
    const words = node("div", "map-main-words");
    words.append(node("strong", "", "Crumb"), node("span", "map-main-about", about));
    main.append(
      steps.dotNode(document, live.length || document.getElementById("stop")?.hidden === false ? "running" : "done"),
      words,
      button("icon map-open", "Back to the chat", "chevron", closeMap),
    );
    const tree = node("ul", "map-tree");
    live.forEach((item, index) => tree.appendChild(mapRow(item, index === live.length - 1 && !earlier.length)));
    if (earlier.length) {
      const group = node("li", "map-group last");
      const toggle = node("button", "map-group-toggle");
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", String(earlierOpen));
      toggle.append(icon("chevron"), node("span", "", earlier.length === 1 ? "1 earlier agent" : `${earlier.length} earlier agents`));
      toggle.addEventListener("click", () => {
        earlierOpen = !earlierOpen;
        drawMap();
      });
      group.appendChild(toggle);
      if (earlierOpen) {
        const list = node("ul", "map-tree");
        earlier.forEach((item, index) => list.appendChild(mapRow(item, index === earlier.length - 1)));
        group.appendChild(list);
      }
      tree.appendChild(group);
    }
    const parts = [count, main, tree];
    if (!agents.length) {
      parts.push(node("p", "agent-map-empty", "No sub-agents yet. Helpers Crumb starts show up here."));
    }
    body.replaceChildren(...parts);
    clearInterval(mapTimer);
    if (live.length) {
      mapTimer = setInterval(() => {
        for (const time of modal?.querySelectorAll(".map-agent-time") ?? []) {
          const item = items.find((candidate) => candidate.id === time.dataset.id);
          if (item) {
            time.textContent = steps.elapsed(mapElapsed(item));
          }
        }
      }, 1000);
    }
  }

  function closeMap() {
    clearInterval(mapTimer);
    modal?.remove();
    modal = null;
    opener?.focus();
  }

  function openMap() {
    if (modal) {
      return;
    }
    modal = node("div", "preview-modal");
    const panel = node("div", "preview-panel agent-map");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "Agent map");
    const head = node("div", "preview-head");
    const shut = button("icon", "Close (Esc)", "close", closeMap);
    head.append(icon("agent"), node("span", "preview-name", "Agent map"), shut);
    panel.append(head, node("div", "agent-map-body"));
    modal.appendChild(panel);
    modal.addEventListener("click", (event) => {
      if (event.target === modal) {
        closeMap();
      }
    });
    document.body.appendChild(modal);
    drawMap();
    shut.focus();
    post({ type: "panel", name: "running" });
  }

  opener?.addEventListener("click", openMap);
  window.crumbPopups.push(() => {
    if (!modal) {
      return false;
    }
    closeMap();
    return true;
  });

  /** Colours the agent map button while sub-agents work, and says how many. */
  function markOpener() {
    if (!opener) {
      return;
    }
    const working = (items || []).filter(
      (item) => item && item.kind === "agent" && ["running", "waiting_for_approval"].includes(item.status),
    ).length;
    opener.classList.toggle("agents-working", working > 0);
    const label = working > 0 ? `Agent map · ${working} sub-agent${working === 1 ? "" : "s"} working` : "Agent map";
    opener.title = label;
    opener.setAttribute("aria-label", label);
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message?.type === "running") {
      items = message.items;
      received = Date.now();
      draw();
      drawMap();
      markOpener();
    } else if (message?.type === "reset") {
      items = [];
      contextTokens = 0;
      draw();
      drawMap();
      markOpener();
    } else if (message?.type === "usage") {
      contextTokens = message.used || 0;
      drawMap();
    } else if (message?.type === "pickers" && Array.isArray(message.pickers)) {
      const picker = message.pickers.find((view) => view.id === "model");
      const choice = picker?.choices?.find((option) => option.value === picker.value);
      model = choice?.name || picker?.value || "";
      drawMap();
    } else if (message?.type === "busy") {
      drawMap();
    }
  });
})();
