// The sign-in screen, the running agents and memory panels, the queued
// messages and the context meter. Agent text is only ever set as text.
(function () {
  "use strict";

  const chat = window.crumbChat;
  const { element } = chat;
  const post = (message) => window.crumbPost(message);
  const form = document.getElementById("composer");
  const input = chat.input;

  function button(className, text, onClick) {
    const node = element("button", className, text);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
  }

  // ---- Sign-in -----------------------------------------------------------------

  const auth = element("section", "auth");
  auth.hidden = true;
  document.body.appendChild(auth);

  function scene() {
    const node = element("div", "scene");
    for (let index = 0; index < 14; index++) {
      node.appendChild(element("i", "star s" + index));
    }
    node.appendChild(element("i", "moon"));
    const panda = document.createElement("img");
    panda.src = document.body.dataset.panda;
    panda.alt = "";
    node.appendChild(panda);
    node.appendChild(element("i", "ground"));
    return node;
  }

  function option(className, title, text, action) {
    const node = button("option " + className, "", () => post({ type: "auth", action }));
    node.append(element("strong", "", title), element("span", "", text));
    return node;
  }

  function showAuth(state, detail) {
    auth.hidden = state === "ok";
    document.body.classList.toggle("signed-out", state !== "ok");
    if (state === "ok") {
      return;
    }
    const brand = element("h1", "brand", "Crumb");
    const parts = [scene(), brand];
    if (state === "checking") {
      parts.push(element("p", "auth-note", "Checking your account…"));
    } else if (state === "missing") {
      parts.push(
        element("h2", "", "Crumb is not installed"),
        option("primary", "Install instructions", "Get the crumb CLI, then check again", "install"),
        option("", "Set the path", "Point the extension at your crumb executable", "path"),
        button("link", "Check again", () => post({ type: "auth", action: "check" })),
      );
    } else {
      parts.push(
        element("h2", "", "How do you want to sign in?"),
        option("primary", "Sign in with Crumb", "Opens your browser to connect your crumb.elixpo account", "browser"),
        option("", "Connect in the terminal", "Runs crumb auth login in an integrated terminal", "terminal"),
        button("link", "I use my own model provider", () => post({ type: "auth", action: "skip" })),
      );
    }
    if (detail) {
      parts.push(element("p", "auth-note", detail));
    }
    auth.replaceChildren(...parts);
  }

  // ---- Running agents and memory -----------------------------------------------

  const panel = element("section", "panel");
  panel.hidden = true;
  document.body.appendChild(panel);
  let openName = "";
  let running = [];
  let memory = { proposals: [], entries: [] };

  function openPanel(name) {
    openName = name;
    panel.hidden = false;
    drawPanel();
    post({ type: "panel", name });
  }

  function closePanel() {
    openName = "";
    panel.hidden = true;
    input.focus();
  }

  function badge(text, className) {
    return element("span", "badge " + (className || ""), text);
  }

  function runningCard(item) {
    const card = element("article", "card " + item.status);
    const head = element("header");
    head.append(element("i", "dot"), element("strong", "", item.name), badge(item.kind, item.kind));
    card.append(head);
    if (item.activity) {
      card.append(element("p", "activity", item.activity));
    }
    const foot = element("footer");
    foot.append(element("span", "meta", item.meta));
    if (item.backgroundable) {
      foot.append(button("small", "Move to background", () => post({ type: "backgroundItem", id: item.id })));
    } else if (item.active) {
      foot.append(button("small danger", "Stop", () => post({ type: "stopItem", id: item.id })));
    }
    card.append(foot);
    return card;
  }

  function memoryCard(entry, proposal) {
    const card = element("article", "card");
    const head = element("header");
    head.append(element("strong", "", entry.summary), badge(entry.type, entry.type), badge(entry.scope));
    if (entry.tainted) {
      head.append(badge("unverified source", "warn"));
    }
    card.append(head);
    if (entry.body) {
      const details = element("details");
      details.append(element("summary", "", "Details"), element("p", "body", entry.body));
      card.append(details);
    }
    const foot = element("footer");
    const act = (label, action, className) =>
      foot.append(button("small " + (className || ""), label, () => post({ type: "memory", action, id: entry.id })));
    if (proposal) {
      act("Accept", "accept", "accent");
      act("Reject", "reject");
    } else {
      act("Forget", "forget", "danger");
    }
    card.append(foot);
    return card;
  }

  function drawPanel() {
    if (!openName) {
      return;
    }
    const head = element("header", "panel-head");
    const tab = (name, label) => {
      const node = button("tab" + (openName === name ? " on" : ""), label, () => openPanel(name));
      return node;
    };
    const closer = button("close", "", closePanel);
    closer.setAttribute("aria-label", "Close");
    closer.appendChild(window.crumbIcon("close"));
    head.append(tab("running", "Agents and tasks"), tab("memory", "Memory"), closer);
    const body = element("div", "panel-body");
    if (openName === "running") {
      if (!running.length) {
        body.append(element("p", "empty", "Nothing is running. Sub-agents, commands and jobs appear here."));
      }
      body.append(...running.map(runningCard));
    } else {
      if (!memory.proposals.length && !memory.entries.length) {
        body.append(element("p", "empty", "No saved memory for this project yet."));
      }
      if (memory.proposals.length) {
        body.append(element("h3", "", "Waiting for you"), ...memory.proposals.map((entry) => memoryCard(entry, true)));
      }
      if (memory.entries.length) {
        body.append(element("h3", "", "Remembered"), ...memory.entries.map((entry) => memoryCard(entry, false)));
      }
    }
    panel.replaceChildren(head, body);
  }

  window.crumbPopups.push(() => {
    if (!openName) {
      return false;
    }
    closePanel();
    return true;
  });

  // ---- Queue and context meter ---------------------------------------------------

  const queue = element("ul", "queue");
  queue.hidden = true;
  form.parentNode.insertBefore(queue, form);

  function showQueue(items) {
    queue.hidden = !items.length;
    // Each waits in a dashed box until Crumb takes it; then it shows as a sent message.
    queue.setAttribute("aria-label", items.length === 1 ? "1 queued message" : `${items.length} queued messages`);
    queue.replaceChildren(
      ...items.map((item) => window.crumbSteps.queuedNode(document, item, post, window.crumbIcon("close"))),
    );
  }

  const usage = document.getElementById("usage");

  function showUsage(used, size) {
    usage.hidden = false;
    usage.toggleAttribute("data-empty", !size);
    const percent = size ? Math.min(100, Math.round((used / size) * 100)) : 0;
    const short = (tokens) => (tokens >= 1000 ? `${Math.round(tokens / 1000)}K` : String(tokens));
    const label = size
      ? `Context window: about ${short(used)} of ${short(size)} tokens (${percent}%)`
      : "Context window: nothing used yet";
    const level = window.crumbComposer.usageLevel(percent);
    usage.title = size ? level.text : label;
    usage.setAttribute("aria-label", size ? `${label}. ${level.text}` : label);
    usage.dataset.level = size ? level.level : "low";
    usage.querySelector(".ring-fill").setAttribute("stroke-dasharray", `${percent} 100`);
    usage.querySelector("span").textContent = percent + "%";
    usage.classList.toggle("high", percent >= 80);
  }

  showUsage(0, 0);

  window.addEventListener("message", (event) => {
    const message = event.data;
    switch (message && message.type) {
      case "auth":
        showAuth(message.state, message.detail);
        break;
      case "running":
        running = message.items;
        drawPanel();
        break;
      case "memory":
        memory = { proposals: message.proposals, entries: message.entries };
        drawPanel();
        break;
      case "openPanel":
        openPanel(message.name);
        break;
      case "queue":
        showQueue(message.items);
        break;
      case "usage":
        showUsage(message.used, message.size);
        break;
      case "reset":
        showUsage(0, 0);
        break;
    }
  });
})();
