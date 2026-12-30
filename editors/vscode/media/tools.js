// The "Configure tools" popup. Tool names and descriptions come from the
// agent, so they are only ever set as text.
(function () {
  "use strict";

  const composer = document.getElementById("composer");
  const trigger = document.getElementById("configure");
  const icon = window.crumbIcon;

  const GROUPS = [
    ["search", "search", "Search files in your workspace", /search|grep|glob|find/],
    ["read", "file", "Read files in your workspace", /read|list|view|inspect/],
    ["edit", "edit", "Edit files in your workspace", /write|edit|patch|create|delete|move|rename/],
    ["execute", "terminal", "Run commands on your machine", /shell|run|exec|background|process|test/],
    ["web", "globe", "Fetch information from the web", /web|fetch|http/],
    ["agent", "agent", "Delegate work to other agents", /agent|peer|task/],
    ["memory", "brain", "Memory and skills", /memory|recall|skill/],
    ["other", "tools", "Everything else", /./],
  ];

  let popup = null;
  let tools = [];
  let note = "";
  let query = "";
  const off = new Set();
  const open = new Set();

  function node(tag, className, text) {
    const created = document.createElement(tag);
    created.className = className || "";
    if (text !== undefined) {
      created.textContent = text;
    }
    return created;
  }

  function groupOf(name) {
    const server = /^mcp__(.+?)__/.exec(name);
    if (server) {
      return [`MCP: ${server[1]}`, "plug", "Tools from this MCP server"];
    }
    return GROUPS.find((group) => group[3].test(name));
  }

  function checkbox(names, label) {
    const box = node("input");
    box.type = "checkbox";
    const on = names.filter((name) => !off.has(name)).length;
    box.checked = on === names.length;
    box.indeterminate = on > 0 && on < names.length;
    box.setAttribute("aria-label", label);
    box.addEventListener("change", () => {
      for (const name of names) {
        if (box.checked) {
          off.delete(name);
        } else {
          off.add(name);
        }
      }
      drawList();
    });
    return box;
  }

  function row(className, names, label, iconName, about) {
    const line = node("div", "tool-row " + className);
    const text = node("label", "tool-label");
    text.append(checkbox(names, label), icon(iconName), node("span", "tool-name", label), node("span", "tool-about", about));
    line.appendChild(text);
    return line;
  }

  function drawList() {
    if (!popup) {
      return;
    }
    const list = popup.querySelector(".tool-list");
    const groups = new Map();
    for (const tool of tools) {
      if (query && !`${tool.name} ${tool.description}`.toLowerCase().includes(query)) {
        continue;
      }
      const [name, iconName, about] = groupOf(tool.name);
      if (!groups.has(name)) {
        groups.set(name, { iconName, about, tools: [] });
      }
      groups.get(name).tools.push(tool);
    }
    const rows = [];
    for (const [name, group] of groups) {
      const expanded = query !== "" || open.has(name);
      const head = row("group", group.tools.map((tool) => tool.name), name, group.iconName, group.about);
      const toggle = node("button", "expand" + (expanded ? " open" : ""));
      toggle.type = "button";
      toggle.appendChild(icon("chevron"));
      toggle.setAttribute("aria-label", `Show the ${name} tools`);
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.addEventListener("click", () => {
        if (!open.delete(name)) {
          open.add(name);
        }
        drawList();
      });
      head.prepend(toggle);
      rows.push(head);
      if (expanded) {
        rows.push(...group.tools.map((tool) => row("child", [tool.name], tool.name, group.iconName, tool.description)));
      }
    }
    if (!rows.length) {
      rows.push(node("div", "tool-note", note || "No tools match."));
    }
    list.replaceChildren(...rows);
    const enabled = tools.filter((tool) => !off.has(tool.name)).length;
    popup.querySelector(".tool-count").textContent = `${enabled} selected`;
  }

  /** Effort and the tool preset, which have no button of their own. */
  function drawOptions() {
    if (!popup) {
      return;
    }
    const rows = (window.crumbExtraPickers || []).map((view) => {
      const line = node("div", "tool-option");
      line.appendChild(node("span", "", view.name));
      for (const choice of view.choices) {
        const button = node("button", "pill" + (choice.value === view.value ? " on" : ""), choice.name);
        button.type = "button";
        button.title = choice.description || "";
        button.addEventListener("click", () => window.crumbPost({ type: "pick", id: view.id, value: choice.value }));
        line.appendChild(button);
      }
      return line;
    });
    popup.querySelector(".tool-options").replaceChildren(...rows);
  }

  function close() {
    popup?.remove();
    popup = null;
  }

  function apply() {
    if (tools.length) {
      window.crumbPost({ type: "tools", disabled: [...off] });
    }
    close();
  }

  function show() {
    popup = node("div", "tool-popup");
    popup.setAttribute("role", "dialog");
    popup.setAttribute("aria-label", "Configure tools");
    const head = node("div", "tool-head");
    const search = node("input", "tool-search");
    search.type = "search";
    search.placeholder = "Select tools Crumb may use";
    search.setAttribute("aria-label", "Search tools");
    search.addEventListener("input", () => {
      query = search.value.trim().toLowerCase();
      drawList();
    });
    const done = node("button", "tool-ok", "OK");
    done.type = "button";
    done.addEventListener("click", apply);
    head.append(search, node("span", "tool-count"), done);
    popup.append(node("div", "tool-title", "Configure Tools"), head, node("div", "tool-options"), node("div", "tool-list"));
    composer.appendChild(popup);
    query = "";
    tools = [];
    note = "Loading tools…";
    drawOptions();
    drawList();
    window.crumbPost({ type: "tools" });
    search.focus();
  }

  trigger.addEventListener("click", () => (popup ? close() : show()));
  window.crumbPopups.push(() => {
    if (!popup) {
      return false;
    }
    close();
    return true;
  });
  // Enter in the search box must not send the message.
  composer.addEventListener("keydown", (event) => {
    if (popup?.contains(event.target) && event.key === "Enter") {
      event.preventDefault();
    }
  });
  document.addEventListener("click", (event) => {
    // A redrawn row is no longer in the page, so look at the path it had.
    if (popup && !event.composedPath().some((target) => target === popup || target === trigger)) {
      close();
    }
  });

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message?.type === "tools") {
      tools = message.tools;
      note = message.note || "";
      off.clear();
      for (const tool of tools) {
        if (!tool.enabled) {
          off.add(tool.name);
        }
      }
      drawList();
    } else if (message?.type === "pickers") {
      drawOptions();
    }
  });
})();
