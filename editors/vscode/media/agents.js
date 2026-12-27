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
    if (item.active) {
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
      button("icon", "Open agents and tasks", "maximize", () =>
        window.postMessage({ type: "openPanel", name: "running" }),
      ),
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

  window.addEventListener("message", (event) => {
    if (event.data?.type === "running") {
      items = event.data.items;
      received = Date.now();
      draw();
    } else if (event.data?.type === "reset") {
      items = [];
      draw();
    }
  });
})();
