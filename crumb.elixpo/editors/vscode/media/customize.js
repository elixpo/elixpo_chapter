// The customizations window. Names come from files, so they are only set as text.
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();
  const nav = document.getElementById("nav");
  const page = document.getElementById("page");
  const icon = window.crumbIcon;
  let sections = [];
  let config = [];
  let folder = "";
  let account = { signedIn: false, pollinations: false, detail: "" };
  let open = "overview";
  let draft = "";

  const VERB = { new: "New", browse: "Browse marketplace", open: "Edit configuration" };
  const IDEAS = [
    "Add a code review agent for this repository",
    "Write instructions from how this project is built and tested",
    "Make a /release command for my release steps",
  ];

  // Esc leaves a field first, then closes the window.
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing) {
      return;
    }
    if (document.activeElement?.matches("input, textarea, select")) {
      document.activeElement.blur();
    } else {
      vscode.postMessage({ type: "close" });
    }
  });

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className || "";
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  function button(className, text, onClick, name) {
    const node = element("button", className);
    node.type = "button";
    if (name) {
      node.appendChild(icon(name));
    }
    node.appendChild(element("span", "", text));
    node.addEventListener("click", onClick);
    return node;
  }

  function go(id) {
    open = id;
    draw();
    window.scrollTo(0, 0);
  }

  function action(section) {
    return button(
      "primary",
      section.action === "new" ? `New ${section.title.replace(/s$/, "").toLowerCase()}` : VERB[section.action],
      () => vscode.postMessage({ type: "action", section: section.id }),
      section.action === "new" ? "plus" : undefined,
    );
  }

  function header(title, about) {
    const node = element("header", "head");
    const panda = element("img");
    panda.src = document.body.dataset.panda;
    panda.alt = "";
    const text = element("div");
    text.append(element("h1", "", title), element("p", "about", about));
    node.append(panda, text);
    return node;
  }

  function askForm() {
    const form = element("form", "ask");
    const input = element("input");
    input.placeholder = "Describe your project and how you like to work";
    input.setAttribute("aria-label", "Ask Crumb to customize itself");
    input.value = draft;
    input.addEventListener("input", () => (draft = input.value));
    const send = element("button", "primary", "Ask Crumb");
    form.append(input, send);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      vscode.postMessage({ type: "ask", text: input.value });
      draft = "";
      input.value = "";
    });
    const ideas = element("div", "ideas");
    ideas.append(
      ...IDEAS.map((idea) =>
        button("idea", idea, () => {
          draft = idea;
          input.value = idea;
          input.focus();
        }),
      ),
    );
    const node = element("section", "hero");
    node.append(form, ideas);
    return node;
  }

  function overview() {
    page.append(header("Crumb Customizations", `Teach Crumb how you work. Project: ${folder}`), askForm());
    const grid = element("div", "grid");
    for (const section of sections) {
      const card = element("article", "card");
      const title = element("div", "card-head");
      title.append(
        button("title", section.title, () => go(section.id), section.icon),
        element("span", "number", String(section.items.length)),
      );
      card.append(title, element("p", "about", section.about), element("code", "", section.where), action(section));
      grid.append(card);
    }
    page.append(grid);
  }

  function detail(section) {
    const count = section.items.length;
    page.append(header(section.title, section.about));
    const bar = element("div", "bar");
    bar.append(element("span", "about", `${count} ${count === 1 ? "entry" : "entries"} · ${section.where}`), action(section));
    const list = element("ul", "items");
    section.items.forEach((item, index) => {
      const row = element("li");
      const open = button("item", item.name, () => vscode.postMessage({ type: "open", section: section.id, index }), section.icon);
      open.appendChild(element("span", "scope", item.scope));
      row.append(open);
      list.append(row);
    });
    if (!count) {
      list.append(element("li", "empty", "Nothing here yet. Create one, or ask Crumb to do it from the overview."));
    }
    page.append(bar, list);
  }

  function configuration() {
    page.append(header("Configuration", "What Crumb is running with right now."));
    for (const group of [...new Set(config.map((row) => row.group))]) {
      const table = element("table");
      for (const row of config.filter((candidate) => candidate.group === group)) {
        const line = element("tr");
        const change = element("td", "change");
        if (row.setting) {
          change.append(button("link", "Change", () => vscode.postMessage({ type: "setting", id: row.setting })));
        }
        line.append(element("th", "", row.name), element("td", "", row.value), change);
        table.append(line);
      }
      page.append(element("h2", "", group), table);
    }
    page.append(button("primary", "Open extension settings", () => vscode.postMessage({ type: "extensionSettings" })));
  }

  const PORTALS = [
    ["connect", "plug", "Connections", "Connect or disconnect Pollinations and see what Crumb may use."],
    ["chatConnectors", "box", "App connectors", "Gmail, Slack, Notion and more."],
    ["pollinations", "spark", "Pollinations account", "Balance, usage and API keys."],
    ["sessions", "shield", "Website sessions", "Browsers signed in to crumb.elixpo.com."],
    ["docs", "book", "Documentation", "Guides and reference."],
  ];

  function accountPage() {
    page.append(header("Account", "Your sign-in, connections and connectors."));
    const status = element("section", "card status-card");
    const badges = element("div", "badges");
    badges.append(
      element("span", account.signedIn ? "badge ok" : "badge", account.signedIn ? "Signed in" : "Not signed in"),
      element("span", account.pollinations ? "badge ok" : "badge", account.pollinations ? "Pollinations connected" : "Pollinations not connected"),
    );
    const actions = element("div", "row");
    if (!account.signedIn) {
      actions.append(button("primary", "Sign in with browser", () => vscode.postMessage({ type: "signIn" }), "user"));
    }
    if (account.signedIn || account.pollinations) {
      actions.append(button("secondary", "Sign out", () => vscode.postMessage({ type: "signOut" }), "logout"));
    }
    actions.append(button("secondary", "Refresh", () => vscode.postMessage({ type: "refresh" }), "restore"));
    status.append(badges, element("p", "about", account.detail), actions);
    const connectors = element("div", "row");
    connectors.append(
      button("secondary", "Turn connectors on", () => vscode.postMessage({ type: "connectors", on: true }), "plug"),
      button("secondary", "Turn connectors off", () => vscode.postMessage({ type: "connectors", on: false }), "close"),
    );
    const grid = element("div", "grid");
    for (const [id, name, title, about] of PORTALS) {
      const card = element("article", "card");
      card.append(
        button("title", title, () => vscode.postMessage({ type: "link", id }), name),
        element("p", "about", about),
        button("link", "Open on the web", () => vscode.postMessage({ type: "link", id }), "external"),
      );
      grid.append(card);
    }
    page.append(status, element("h2", "", "Connectors in this project"), connectors, element("h2", "", "Manage on the web"), grid);
  }

  function draw() {
    const entry = (id, title, name, count) => {
      const node = button(id === open ? "on" : "", title, () => go(id), name);
      if (count !== undefined) {
        node.append(element("span", "count", String(count)));
      }
      return node;
    };
    nav.replaceChildren(
      entry("overview", "Overview", "spark"),
      ...sections.map((section) => entry(section.id, section.title, section.icon, section.items.length)),
      entry("config", "Configuration", "tools"),
      entry("account", "Account", "user"),
    );
    page.replaceChildren();
    const section = sections.find((candidate) => candidate.id === open);
    if (section) {
      detail(section);
    } else if (open === "config") {
      configuration();
    } else if (open === "account") {
      accountPage();
    } else {
      overview();
    }
  }

  window.addEventListener("message", (event) => {
    ({ sections, config, folder, account } = event.data);
    open = event.data.open || open;
    draw();
  });
  // Files change outside this window, so reload when it gets the focus again.
  window.addEventListener("focus", () => vscode.postMessage({ type: "refresh" }));
  vscode.postMessage({ type: "refresh" });
})();
