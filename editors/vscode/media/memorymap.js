// The project's memory drawn as a map: scope, then type, then each memory.
// Memory text is only ever set as text.
(function () {
  "use strict";

  const opener = document.getElementById("memoryMap");
  const icon = window.crumbIcon;
  const post = (message) => window.crumbPost(message);
  const SPACE = "http://www.w3.org/2000/svg";
  const CENTRE = 200;
  let modal = null;
  let memory = null;
  let selected = "";

  function node(tag, className, text) {
    const created = document.createElement(tag);
    created.className = className || "";
    if (text !== undefined) {
      created.textContent = text;
    }
    return created;
  }

  function shape(tag, attributes, text) {
    const created = document.createElementNS(SPACE, tag);
    for (const [name, value] of Object.entries(attributes)) {
      created.setAttribute(name, String(value));
    }
    if (text !== undefined) {
      created.textContent = text;
    }
    return created;
  }

  function point(angle, radius) {
    return [CENTRE + Math.cos(angle) * radius, CENTRE + Math.sin(angle) * radius];
  }

  function middle(angles) {
    return (angles[0] + angles[angles.length - 1]) / 2;
  }

  function grouped(list, key) {
    const groups = new Map();
    for (const item of list) {
      const name = String(item[key] || "other");
      groups.set(name, [...(groups.get(name) || []), item]);
    }
    return groups;
  }

  function edge(from, to) {
    return shape("line", { class: "map-edge", x1: from[0], y1: from[1], x2: to[0], y2: to[1] });
  }

  function hub(at, radius, label, className) {
    const group = shape("g", { class: "map-hub " + className });
    group.append(
      shape("circle", { cx: at[0], cy: at[1], r: radius }),
      shape("text", { x: at[0], y: at[1] + radius + 10 }, label),
    );
    return group;
  }

  function leaf(item, at) {
    const classes = ["map-leaf", item.proposal && "proposal", item.tainted && "tainted", item.id === selected && "on"];
    const group = shape("g", { class: classes.filter(Boolean).join(" "), tabindex: 0, role: "button" });
    group.setAttribute("aria-label", item.summary);
    group.append(shape("circle", { cx: at[0], cy: at[1], r: 8 }), shape("title", {}, item.summary));
    const choose = () => {
      selected = item.id;
      draw();
    };
    group.addEventListener("click", choose);
    group.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        choose();
      }
    });
    return group;
  }

  function graph(all) {
    const edges = [];
    const nodes = [];
    const origin = [CENTRE, CENTRE];
    let index = 0;
    for (const [scope, inScope] of grouped(all, "scope")) {
      const angles = [];
      const branches = [];
      for (const [type, inType] of grouped(inScope, "type")) {
        const own = inType.map(() => (index++ / all.length) * 2 * Math.PI - Math.PI / 2);
        angles.push(...own);
        branches.push({ type, at: point(middle(own), 108), leaves: inType.map((item, i) => [item, point(own[i], 165)]) });
      }
      const scopeAt = point(middle(angles), 56);
      edges.push(edge(origin, scopeAt));
      nodes.push(hub(scopeAt, 13, scope, "scope"));
      for (const branch of branches) {
        edges.push(edge(scopeAt, branch.at), ...branch.leaves.map(([, at]) => edge(branch.at, at)));
        nodes.push(hub(branch.at, 9, branch.type, "type"), ...branch.leaves.map(([item, at]) => leaf(item, at)));
      }
    }
    const svg = shape("svg", { viewBox: "0 0 400 400", class: "map-graph", role: "img", "aria-label": "Memory map" });
    svg.append(...edges, hub(origin, 17, "memory", "root"), ...nodes);
    return svg;
  }

  function detail(item) {
    const box = node("div", "map-detail");
    if (!item) {
      box.append(node("p", "map-hint", "Select a dot to read that memory."));
      return box;
    }
    const tags = [item.type, item.scope, item.proposal && "waiting for you", item.tainted && "unverified source"];
    box.append(node("strong", "", item.summary), node("small", "", tags.filter(Boolean).join(" · ")));
    if (item.body) {
      box.append(node("p", "map-body", item.body));
    }
    const actions = node("div", "map-actions");
    for (const [label, action] of item.proposal ? [["Accept", "accept"], ["Reject", "reject"]] : [["Forget", "forget"]]) {
      const button = node("button", "pill", label);
      button.type = "button";
      button.addEventListener("click", () => post({ type: "memory", action, id: item.id }));
      actions.appendChild(button);
    }
    box.appendChild(actions);
    return box;
  }

  function draw(failure) {
    if (!modal) {
      return;
    }
    const body = modal.querySelector(".preview-body");
    if (!memory) {
      body.replaceChildren(node("p", "map-hint", failure || "Loading…"));
      return;
    }
    const all = [
      ...memory.proposals.map((item) => ({ ...item, proposal: true })),
      ...memory.entries,
    ];
    if (!all.length) {
      body.replaceChildren(node("p", "map-hint", "No saved memory for this project yet."));
      return;
    }
    const stats = node("div", "map-stats");
    for (const [count, label] of [
      [memory.entries.length, "remembered"],
      [memory.proposals.length, "waiting"],
      [all.filter((item) => item.tainted).length, "unverified"],
    ]) {
      const stat = node("span", "map-stat");
      stat.append(node("strong", "", String(count)), node("span", "", label));
      stats.appendChild(stat);
    }
    body.replaceChildren(stats, graph(all), detail(all.find((item) => item.id === selected)));
  }

  function close() {
    modal?.remove();
    modal = null;
    opener.focus();
  }

  function open() {
    modal = node("div", "preview-modal");
    const panel = node("div", "preview-panel map-panel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "Memory map");
    const head = node("div", "preview-head");
    const shut = node("button", "icon");
    shut.type = "button";
    shut.title = "Close (Esc)";
    shut.setAttribute("aria-label", "Close");
    shut.appendChild(icon("close"));
    shut.addEventListener("click", close);
    head.append(icon("brain"), node("span", "preview-name", "Memory map"), shut);
    panel.append(head, node("div", "preview-body"));
    modal.appendChild(panel);
    modal.addEventListener("click", (event) => {
      if (event.target === modal) {
        close();
      }
    });
    document.body.appendChild(modal);
    memory = null;
    selected = "";
    draw();
    shut.focus();
    post({ type: "panel", name: "memory" });
  }

  opener.addEventListener("click", open);
  window.crumbPopups.push(() => {
    if (!modal) {
      return false;
    }
    close();
    return true;
  });
  window.addEventListener("message", (event) => {
    if (event.data?.type === "memory") {
      memory = { proposals: event.data.proposals, entries: event.data.entries };
      draw();
    } else if (event.data?.type === "notice" && event.data.level === "error" && !memory) {
      draw(event.data.text);
    } else if (event.data?.type === "reset" && modal) {
      close();
    }
  });
})();
