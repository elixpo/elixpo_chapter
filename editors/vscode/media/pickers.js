// The mode, model and effort pickers in the composer footer. Names and
// values come from the agent, so they are only ever set as text.
(function () {
  "use strict";

  const container = document.getElementById("pickers");
  const permission = document.getElementById("permission");
  const tuningSlot = document.getElementById("tuning");
  /** Shown on the first row; permissions sit below, the rest in the tools popup. */
  const NAMED = ["mode", "model", "acp:modes"];
  /** Share one button beside the model. */
  const TUNING = { effort: "Thinking Effort", context: "Context Size" };
  /** The value each picker starts with, tagged "default" in its menu. */
  const DEFAULTS = { mode: "default", "acp:modes": "default", effort: "default", context: "default", permissions: "always-ask" };
  const EFFORT_ORDER = ["default", "off", "none", "minimal", "low", "medium", "high", "xhigh", "max"];
  const input = document.getElementById("input");
  let hasMode = false;
  let hidden = new Set();

  /** chat.js owns the VS Code API; it is ready by the time the user acts. */
  function post(message) {
    if (typeof window.crumbPost === "function") {
      window.crumbPost(message);
    }
  }

  /** Crumb's mode names, shown as agent, edit and plan. */
  const MODE_NAMES = { Default: "Agent", "Accept edits": "Edit", Plan: "Plan" };
  const MODE_ICONS = { Agent: "agent", Edit: "edit", Plan: "list", Auto: "spark" };
  const composer = document.getElementById("composer");
  const ICONS = { mode: "agent", model: "model", effort: "effort", context: "context", permissions: "shield", tools: "tools" };
  const LEVEL_ICONS = { "always-ask": "shield", "sensitive-only": "bolt", auto: "spark", "full-access": "unlock" };
  let sandbox;
  let openMenu = null;

  function closeMenu() {
    hideCard();
    openMenu?.menu.remove();
    openMenu = null;
  }

  let card = null;
  let cardTimer = null;

  function hideCard() {
    clearTimeout(cardTimer);
    card?.remove();
    card = null;
  }

  function hideCardSoon() {
    clearTimeout(cardTimer);
    cardTimer = setTimeout(hideCard, 200);
  }

  /** Beside the menu when there is room, else just under or over the row. */
  function showCard(row, build) {
    hideCard();
    card = node("div", "model-card");
    card.setAttribute("role", "tooltip");
    card.append(...build());
    card.addEventListener("mouseenter", () => clearTimeout(cardTimer));
    card.addEventListener("mouseleave", hideCardSoon);
    composer.appendChild(card);
    const edge = 8;
    const menu = openMenu.menu.getBoundingClientRect();
    const at = row.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = card;
    const beside = window.innerWidth - menu.right - edge >= width;
    const above = menu.top - edge - 6;
    let top;
    if (beside) {
      top = Math.min(at.top, window.innerHeight - height - edge);
    } else if (above >= 180) {
      card.style.maxHeight = `${above}px`;
      top = menu.top - 6 - Math.min(height, above);
    } else {
      // It has to cover rows here, so let the pointer through to them.
      card.style.pointerEvents = "none";
      top = at.bottom + 4 + height <= window.innerHeight - edge ? at.bottom + 4 : at.top - height - 4;
    }
    card.style.left = `${beside ? menu.right + 6 : Math.max(edge, window.innerWidth - width - edge)}px`;
    card.style.top = `${Math.max(edge, top)}px`;
  }

  function node(tag, className, text) {
    const created = document.createElement(tag);
    created.className = className;
    if (text !== undefined) {
      created.textContent = text;
    }
    return created;
  }

  /** A popup list above the composer. */
  function showMenu(owner, title, choices, current, pick, extra = {}) {
    const reopen = openMenu?.owner !== owner;
    closeMenu();
    if (!reopen) {
      return;
    }
    const menu = node("div", "menu");
    menu.setAttribute("role", "menu");
    menu.dataset.owner = owner;
    if (title) {
      menu.appendChild(node("div", "title", title));
    }
    let search;
    if (extra.search) {
      search = node("input", "menu-search");
      search.type = "search";
      search.placeholder = extra.search;
      search.setAttribute("aria-label", extra.search);
      menu.appendChild(search);
    }
    if (extra.note) {
      menu.appendChild(node("div", "note", extra.note));
    }
    const rows = [];
    let group = null;
    let header;
    for (const choice of choices) {
      if (choice.group && choice.group !== group) {
        group = choice.group;
        header = node("div", "group", group);
        menu.appendChild(header);
      }
      const toggle = choice.checked !== undefined;
      const on = choice.on ?? choice.value === current;
      const item = node("button", toggle ? "toggle" : on ? "on" : "");
      item.type = "button";
      item.setAttribute("role", toggle ? "menuitemcheckbox" : "menuitem");
      item.disabled = Boolean(choice.disabled);
      if (choice.icon) {
        item.appendChild(window.crumbIcon(choice.icon));
      }
      item.appendChild(node("span", "label", choice.name));
      if (choice.tag) {
        item.appendChild(node("span", "tag", choice.tag));
      }
      if (choice.hint) {
        item.appendChild(node("span", "hint", choice.hint));
      }
      if (toggle) {
        item.setAttribute("aria-checked", String(choice.checked));
        item.appendChild(node("span", "switch"));
      }
      if (choice.title) {
        item.title = choice.title;
      }
      if (choice.description) {
        item.appendChild(node("small", "", choice.description));
      }
      if (choice.details) {
        item.addEventListener("mouseenter", () => showCard(item, choice.details));
        item.addEventListener("focus", () => showCard(item, choice.details));
        item.addEventListener("mouseleave", hideCardSoon);
      }
      item.addEventListener("click", () => {
        closeMenu();
        pick(choice.value);
        input.focus();
      });
      menu.appendChild(item);
      rows.push({ item, header, text: `${choice.name} ${choice.group || ""} ${choice.value}`.toLowerCase() });
    }
    if (extra.footer) {
      const footer = node("button", "footer");
      footer.type = "button";
      footer.setAttribute("role", "menuitem");
      footer.append(window.crumbIcon(extra.footer.icon), node("span", "label", extra.footer.name));
      footer.addEventListener("click", () => {
        closeMenu();
        extra.footer.run();
      });
      menu.appendChild(footer);
    }
    search?.addEventListener("input", () => {
      hideCard();
      const wanted = search.value.trim().toLowerCase();
      const shown = new Set();
      for (const row of rows) {
        row.item.hidden = !row.text.includes(wanted);
        if (!row.item.hidden) {
          shown.add(row.header);
        }
      }
      for (const row of rows) {
        if (row.header) {
          row.header.hidden = !shown.has(row.header);
        }
      }
    });
    search?.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        rows.find((row) => !row.item.hidden)?.item.click();
      }
    });
    composer.appendChild(menu);
    openMenu = { owner, menu };
    (search || menu.querySelector("button.on") || menu.querySelector("button"))?.focus();
  }
  window.crumbMenu = showMenu;

  document.addEventListener("click", (event) => {
    if (openMenu && !openMenu.menu.contains(event.target) && !card?.contains(event.target) && !event.target.closest(".drop, #sendMore")) {
      closeMenu();
    }
  });
  window.crumbPopups.push(() => {
    if (!openMenu) {
      return false;
    }
    closeMenu();
    input.focus();
    return true;
  });

  /** A footer button that opens a menu. */
  function dropButton(label, title, icon, open) {
    const wrapper = node("span", "drop");
    const button = node("button", "");
    button.type = "button";
    button.title = title;
    button.setAttribute("aria-label", title);
    button.setAttribute("aria-haspopup", "menu");
    button.append(window.crumbIcon(icon), node("span", "", label), window.crumbIcon("chevron"));
    button.addEventListener("click", open);
    wrapper.appendChild(button);
    return wrapper;
  }

  function picker(view) {
    const choices = view.choices.map((choice) => {
      const tag = choice.value === DEFAULTS[view.id] ? "default" : undefined;
      if (!view.isMode) {
        return { ...choice, tag };
      }
      const name = MODE_NAMES[choice.name] || choice.name;
      return { ...choice, name, tag, icon: MODE_ICONS[name] };
    });
    const selected = choices.find((choice) => choice.value === view.value);
    const label = selected ? (view.id === "model" ? modelLabel(selected) : selected.name) : view.name;
    const full = selected && view.id === "model" ? selected.name : label;
    const wrapper = dropButton(label, `${view.name}: ${full}`, selected?.icon || iconOf(view), () => {
      if (view.id === "model") {
        showModels(view);
        return;
      }
      const items = view.id === "permissions" ? permissionItems(view, choices) : choices;
      showMenu(view.id, view.id === "permissions" ? "" : view.name, items, view.value, (value) => {
        const [id, chosen] = value.startsWith("sandbox:") ? value.split(":") : [view.id, value];
        post({ type: "pick", id, value: chosen });
      });
    });
    wrapper.dataset.view = view.isMode ? "mode" : view.id;
    wrapper.firstChild.dataset.level = view.value;
    return wrapper;
  }

  /** Models by packs, recommended, then provider, with what each costs. */
  function showModels(view) {
    const sections = new Map([["Packs", []], ["Recommended", []]]);
    for (const choice of view.choices) {
      if (hidden.has(choice.value) && choice.value !== view.value) {
        continue;
      }
      const meta = choice.meta || {};
      const group = meta.pack ? "Packs" : meta.recommended ? "Recommended" : meta.provider || choice.description || "Models";
      if (!sections.has(group)) {
        sections.set(group, []);
      }
      sections.get(group).push({
        value: choice.value,
        name: meta.pack ? shortName(choice.name) : meta.title || shortName(choice.name),
        group,
        tag: meta.default ? "default" : undefined,
        hint: meta.pack ? "" : modalities(meta),
        title: meta.pack ? choice.description : undefined,
        details: meta.pack || !choice.meta ? undefined : () => modelCard(choice),
      });
    }
    const items = [...sections.values()].flat();
    showMenu("model", "", items, view.value, (value) => post({ type: "pick", id: view.id, value }), {
      search: "Search models",
      footer: { icon: "tools", name: "Manage Language Models...", run: () => post({ type: "manageModels" }) },
    });
  }

  /** What a model takes and can do, as "text · image · tools · reasoning"; prices are in its card. */
  function modalities(meta) {
    const input = meta.input?.length ? [...meta.input] : ["text"];
    if (meta.vision && !input.includes("image")) {
      input.push("image");
    }
    const can = [meta.tools && "tools", meta.reasoning && "reasoning", meta.local && "local"].filter(Boolean);
    return [...input, ...can].join(" · ");
  }

  /** A pack keeps its first word ("Balanced"), a model its short name; the tooltip keeps the full name. */
  function modelLabel(choice) {
    const name = shortName(choice.name);
    // A model id never ends in " Crumb" or " pack", so only pack names change.
    return window.crumbComposer.packLabel(name);
  }

  /** "openai/gpt-6" reads as "gpt-6"; the tooltip keeps the full name. */
  function shortName(name) {
    return name.slice(name.lastIndexOf("/") + 1);
  }

  function amount(value) {
    return String(Number(value.toFixed(value < 1 ? 3 : 2)));
  }

  function tokens(value) {
    return value >= 1000000 ? `${amount(value / 1000000)}M` : `${Math.round(value / 1000)}K`;
  }

  /** Everything known about a model; unknown facts are left out. */
  function modelCard(choice) {
    const meta = choice.meta;
    const parts = [node("div", "model-name", meta.title || shortName(choice.name)), node("div", "model-id", meta.id || choice.name)];
    if (meta.about) {
      parts.push(node("div", "model-about", meta.about));
    }
    const section = (title, rows) => {
      const known = rows.filter(([, value]) => value);
      if (!known.length) {
        return;
      }
      parts.push(node("div", "context-title", title));
      for (const [label, value] of known) {
        const row = node("div", "context-line");
        row.append(node("span", "", label), node("span", "", value));
        parts.push(row);
      }
    };
    const yesNo = (value) => (value ? "Yes" : "No");
    section("Model", [
      ["Provider", meta.provider],
      ["Runs", meta.local ? "On this machine" : "Hosted"],
      ["Context window", meta.context && tokens(meta.context)],
      ["Max output", meta.maxOutput && tokens(meta.maxOutput)],
      ["Input", meta.input?.join(", ")],
    ]);
    section("Capabilities", [
      ["Tool calling", yesNo(meta.tools)],
      ["Image input", yesNo(meta.vision)],
      ["Reasoning", yesNo(meta.reasoning)],
    ]);
    section("Controls", [["Thinking effort", meta.efforts?.length && [...meta.efforts].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b)).join(", ")]]);
    const prices = (price) =>
      price
        ? [
            ["Input", String(price.input)],
            ["Output", String(price.output)],
            ["Cache read", String(price.cacheRead)],
            ["Cache write", price.cacheWrite && String(price.cacheWrite)],
          ]
        : [];
    section("Pollen per 1M tokens", prices(meta.price));
    section(`Long prompts (${meta.longContext})`, prices(meta.longPrice));
    return parts;
  }

  /** Effort and context size behind one button, as "Medium · 400K". */
  function tuning(views) {
    const parts = views.map((view) => view.choices.find((choice) => choice.value === view.value)?.name || view.value);
    const label = parts.join(" · ");
    const title = views.map((view, index) => `${TUNING[view.id]}: ${parts[index]}`).join(", ");
    const wrapper = dropButton(label, title, views[0].id === "effort" ? "effort" : "context", () => {
      const items = views.flatMap((view) => {
        const choices = [...view.choices];
        if (view.id === "effort") {
          choices.sort((a, b) => EFFORT_ORDER.indexOf(a.value) - EFFORT_ORDER.indexOf(b.value));
        }
        return choices.map((choice) => ({
          value: `${view.id}:${choice.value}`,
          name: view.id === "context" || choice.value !== "default" ? choice.name : "Auto",
          group: TUNING[view.id],
          on: choice.value === view.value,
          tag: choice.value === "default" ? "default" : undefined,
        }));
      });
      showMenu("tuning", "", items, "", (value) => {
        const [id, chosen] = value.split(":");
        post({ type: "pick", id, value: chosen });
      });
    });
    wrapper.classList.add("tuning");
    return wrapper;
  }

  function iconOf(view) {
    return view.id === "permissions" ? LEVEL_ICONS[view.value] || "shield" : ICONS[view.id];
  }

  /** The levels with their icons, then the sandbox switch when offered. */
  function permissionItems(view, choices) {
    const levels = choices.map((choice) => ({ ...choice, icon: LEVEL_ICONS[choice.value] }));
    if (!sandbox) {
      return levels;
    }
    const unrestricted = view.value === "full-access";
    const checked = !unrestricted && sandbox.value === "on";
    const row = {
      value: "sandbox:" + (checked ? "off" : "on"),
      name: "Sandboxing for terminal",
      checked,
      disabled: unrestricted,
      title: unrestricted
        ? "Always off in Unrestricted"
        : "Commands write only in the workspace and cannot read credential folders",
    };
    // Above Unrestricted, which it does not apply to.
    const at = levels.findIndex((level) => level.value === "full-access");
    levels.splice(at < 0 ? levels.length : at, 0, row);
    return levels;
  }

  function render(views) {
    closeMenu();
    const named = views.filter((view) => NAMED.includes(view.id));
    const tuned = Object.keys(TUNING).flatMap((id) => views.filter((view) => view.id === id));
    container.replaceChildren(...named.map(picker));
    container.hidden = named.length === 0;
    sandbox = views.find((view) => view.id === "sandbox");
    permission.replaceChildren(...views.filter((view) => view.id === "permissions").map(picker));
    tuningSlot.replaceChildren(...(tuned.length ? [tuning(tuned)] : []));
    const placed = [...NAMED, ...Object.keys(TUNING), "permissions", "sandbox"];
    window.crumbExtraPickers = views.filter((view) => !placed.includes(view.id));
    hasMode = views.some((view) => view.isMode);
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message && message.type === "pickers" && Array.isArray(message.pickers)) {
      hidden = new Set(Array.isArray(message.hidden) ? message.hidden : []);
      render(message.pickers);
    }
  });

  // Shift+Tab in the message box cycles the mode, as in Crumb's terminal.
  // Tab still moves focus on; without modes, Shift+Tab keeps its usual job.
  input.addEventListener("keydown", (event) => {
    if (event.key === "Tab" && event.shiftKey && hasMode && !event.isComposing) {
      event.preventDefault();
      post({ type: "cycleMode" });
    }
  });
})();
