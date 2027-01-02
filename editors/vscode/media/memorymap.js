// The memory map: every memory Crumb keeps, grouped by scope and type, with
// search, filters, usage, provenance and the links between entries, as a
// list or as a small map. Every change is the user's click, sent to the host,
// which asks the agent's `_crumb/memory/*` methods. Memory text is only ever
// set as text, never parsed as HTML.
(function (root) {
  "use strict";

  const TYPES = ["rule", "preference", "decision", "fact", "reference", "concept", "thread"];
  const SCOPES = [
    ["global", "Global"],
    ["project", "This project"],
    ["other", "Other projects"],
  ];
  const SHOW = [
    ["", "Everything"],
    ["active", "Active"],
    ["proposals", "Proposals"],
    ["stale", "Stale"],
  ];
  const SORTS = [
    ["recent", "Recently used"],
    ["recalls", "Most recalled"],
    ["newest", "Newest"],
    ["summary", "A to Z"],
  ];
  /** The map stays readable up to this many dots. */
  const MAP_LIMIT = 120;
  /** Shared tags draw at most this many lines each. */
  const TAG_LINKS = 6;

  // ---------------------------------------------------------------- model

  function strings(value) {
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  }

  function number(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  }

  /** One listed entry, with defaults for fields an older crumb leaves out. */
  function item(raw, extra) {
    const scope = raw.scope === "global" ? "global" : "project";
    return {
      id: String(raw.id || ""),
      type: String(raw.type || "fact"),
      scopeKind: ["global", "project", "other"].includes(raw.scopeKind) ? raw.scopeKind : scope,
      project: typeof raw.project === "string" ? raw.project : "",
      summary: String(raw.summary || ""),
      body: String(raw.body || ""),
      tags: strings(raw.tags),
      links: strings(raw.links),
      pinned: raw.pinned === true,
      tainted: raw.tainted === true,
      needsConfirmation: raw.needsConfirmation === true,
      supersedes: typeof raw.supersedes === "string" ? raw.supersedes : "",
      provenance: raw.provenance && typeof raw.provenance === "object" ? raw.provenance : {},
      created: number(raw.created),
      updated: number(raw.updated),
      lastRecalled: typeof raw.lastRecalled === "number" ? raw.lastRecalled : null,
      recalls: number(raw.recalls),
      stale: raw.stale === true,
      readOnly: raw.readOnly === true || raw.scopeKind === "other",
      proposal: false,
      ...extra,
    };
  }

  /** The host's listing as one list of items. */
  function normalize(data) {
    const list = (value) => (Array.isArray(value) ? value.filter((raw) => raw && typeof raw === "object") : []);
    return {
      items: [
        ...list(data.proposals).map((raw) => item(raw, { proposal: true, stale: false })),
        ...list(data.entries).map((raw) => item(raw)),
        ...list(data.others).map((raw) => item(raw, { scopeKind: "other", readOnly: true })),
      ],
      staleAfterDays: number(data.staleAfterDays) || 30,
      now: number(data.now) || Math.floor(Date.now() / 1000),
    };
  }

  /** Who wrote an entry: `user`, `agent`, `import` or `mcp`, and a label. */
  function origin(entry) {
    const provenance = entry.provenance;
    const surface = typeof provenance.surface === "string" ? provenance.surface : "";
    if (surface === "import" || surface === "legacy") {
      const source = provenance.source || (surface === "legacy" ? "MEMORY.md" : "");
      return { who: "import", label: source ? `imported from ${source}` : "imported" };
    }
    if (surface.startsWith("mcp:")) {
      return { who: "mcp", label: `MCP · ${surface.slice(4)}` };
    }
    const where = surface ? ` · ${surface}` : "";
    return provenance.writer === "user"
      ? { who: "user", label: `you${where}` }
      : { who: "agent", label: `agent${where}` };
  }

  function ago(seconds, now) {
    const minutes = Math.floor(Math.max(0, now - seconds) / 60);
    const steps = [
      [525600, "y"],
      [43200, "mo"],
      [1440, "d"],
      [60, "h"],
      [1, "min"],
    ];
    for (const [size, unit] of steps) {
      if (minutes >= size) {
        return `${Math.floor(minutes / size)} ${unit} ago`;
      }
    }
    return "just now";
  }

  function recallLabel(entry, now) {
    if (entry.proposal) {
      return "not active yet";
    }
    if (entry.lastRecalled === null) {
      return "never recalled";
    }
    return `recalled ${ago(entry.lastRecalled, now)} · ${entry.recalls}×`;
  }

  function counts(items) {
    const own = items.filter((entry) => entry.scopeKind !== "other");
    return {
      active: own.filter((entry) => !entry.proposal).length,
      proposals: own.filter((entry) => entry.proposal).length,
      stale: own.filter((entry) => entry.stale).length,
      others: items.length - own.length,
    };
  }

  function allTags(items) {
    return [...new Set(items.flatMap((entry) => entry.tags))].sort();
  }

  /** Whether an entry passes the filters: text, type, scope, tag and show. */
  function matches(entry, filters) {
    const words = String(filters.text || "").toLowerCase().split(/\s+/).filter(Boolean);
    const haystack = [entry.summary, entry.body, entry.id, entry.type, ...entry.tags].join(" ").toLowerCase();
    const show = filters.show || "";
    return (
      words.every((word) => haystack.includes(word)) &&
      (!filters.type || entry.type === filters.type) &&
      (!filters.scope || entry.scopeKind === filters.scope) &&
      (!filters.tag || entry.tags.includes(filters.tag)) &&
      (show !== "proposals" || entry.proposal) &&
      (show !== "active" || !entry.proposal) &&
      (show !== "stale" || entry.stale)
    );
  }

  function lastUsed(entry) {
    return Math.max(entry.lastRecalled || 0, entry.updated);
  }

  function sortItems(items, sort) {
    const by = {
      recent: (left, right) => lastUsed(right) - lastUsed(left),
      recalls: (left, right) => right.recalls - left.recalls || lastUsed(right) - lastUsed(left),
      newest: (left, right) => right.created - left.created,
      summary: (left, right) => left.summary.localeCompare(right.summary),
    }[sort] || (() => 0);
    return [...items].sort((left, right) => by(left, right) || left.id.localeCompare(right.id));
  }

  function typeOrder(type) {
    const at = TYPES.indexOf(type);
    return at < 0 ? TYPES.length : at;
  }

  /** Items grouped by scope, then type, in display order; empty groups dropped. */
  function groupItems(items) {
    return SCOPES.map(([scope, label]) => {
      const inScope = items.filter((entry) => entry.scopeKind === scope);
      const types = [...new Set(inScope.map((entry) => entry.type))].sort((a, b) => typeOrder(a) - typeOrder(b));
      return { scope, label, count: inScope.length, types: types.map((type) => ({ type, items: inScope.filter((entry) => entry.type === type) })) };
    }).filter((group) => group.count > 0);
  }

  /** Links between the given items: supersedes, related (links) and shared tags. */
  function links(items) {
    const ids = new Set(items.map((entry) => entry.id));
    const seen = new Set();
    const found = [];
    const add = (from, to, kind) => {
      const key = [from, to].sort().join(" ");
      if (from !== to && ids.has(from) && ids.has(to) && !seen.has(key)) {
        seen.add(key);
        found.push({ from, to, kind });
      }
    };
    for (const entry of items) {
      if (entry.supersedes) {
        add(entry.id, entry.supersedes, "supersedes");
      }
      for (const link of entry.links) {
        add(entry.id, link, "related");
      }
    }
    for (const tag of allTags(items)) {
      const tagged = items.filter((entry) => entry.tags.includes(tag)).slice(0, TAG_LINKS + 1);
      for (let index = 1; index < tagged.length; index++) {
        add(tagged[index - 1].id, tagged[index].id, "tag");
      }
    }
    return found;
  }

  /** The entries linked to one entry, with how. */
  function related(entry, items) {
    const byId = new Map(items.map((other) => [other.id, other]));
    return links(items)
      .filter((link) => link.from === entry.id || link.to === entry.id)
      .map((link) => ({ kind: link.kind, item: byId.get(link.from === entry.id ? link.to : link.from) }));
  }

  /** Dot positions on a ring, grouped by scope then type; scope hubs inside. */
  function layout(items, size) {
    const centre = size / 2;
    const at = (angle, radius) => [centre + Math.cos(angle) * radius, centre + Math.sin(angle) * radius];
    const ordered = groupItems(items).flatMap((group) => group.types.flatMap((type) => type.items));
    const dots = new Map();
    const hubs = [];
    const step = (2 * Math.PI) / Math.max(ordered.length, 1);
    ordered.forEach((entry, index) => dots.set(entry.id, at(index * step - Math.PI / 2, centre * 0.8)));
    let index = 0;
    for (const group of groupItems(items)) {
      const middle = (index + (group.count - 1) / 2) * step - Math.PI / 2;
      hubs.push({ scope: group.scope, label: group.label, at: at(middle, centre * 0.3), members: ordered.slice(index, index + group.count).map((entry) => entry.id) });
      index += group.count;
    }
    return { dots, hubs };
  }

  const model = { TYPES, normalize, origin, ago, recallLabel, counts, allTags, matches, sortItems, groupItems, links, related, layout };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = model;
  }
  if (typeof document === "undefined" || !document.getElementById("memoryMap")) {
    return;
  }

  // ----------------------------------------------------------------- view

  const SPACE = "http://www.w3.org/2000/svg";
  const SIZE = 400;
  const opener = document.getElementById("memoryMap");
  const icon = root.crumbIcon;
  const post = (message) => root.crumbPost(message);
  const state = {
    data: null,
    filters: { text: "", type: "", scope: "", tag: "", show: "" },
    sort: "recent",
    view: "list",
    tab: "memory",
    selected: "",
    editing: false,
    status: "",
    failure: "",
  };
  let modal = null;
  let parts = null;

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

  function button(className, label, run) {
    const created = node("button", className, label);
    created.type = "button";
    created.addEventListener("click", run);
    return created;
  }

  function select(label, options, value, change) {
    const wrap = node("label", "mm-field");
    const created = node("select", "mm-select");
    created.setAttribute("aria-label", label);
    created.setAttribute("data-key", "select-" + label);
    for (const [optionValue, optionLabel] of options) {
      const option = node("option", "", optionLabel);
      option.value = optionValue;
      option.selected = optionValue === value;
      created.appendChild(option);
    }
    created.addEventListener("change", () => change(created.value));
    wrap.append(node("span", "mm-label", label), created);
    return wrap;
  }

  function visibleItems() {
    if (!state.data) {
      return [];
    }
    return sortItems(state.data.items.filter((entry) => matches(entry, state.filters)), state.sort);
  }

  function selectedItem() {
    return state.data?.items.find((entry) => entry.id === state.selected);
  }

  function choose(id) {
    state.selected = id;
    state.editing = false;
    render();
    focusSelected();
  }

  function focusSelected() {
    const target = parts?.results.querySelector(`[data-id="${state.selected}"]`);
    target?.focus();
  }

  // Header counts double as quick filters.
  function header() {
    const total = counts(state.data.items);
    const box = node("div", "mm-counts");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Memory counts");
    for (const [count, label, show] of [
      [total.active, "active", "active"],
      [total.proposals, "proposals", "proposals"],
      [total.stale, "stale", "stale"],
    ]) {
      const chip = button("mm-count" + (state.filters.show === show ? " on" : ""), "", () => {
        state.filters.show = state.filters.show === show ? "" : show;
        render();
      });
      chip.setAttribute("aria-pressed", String(state.filters.show === show));
      chip.setAttribute("data-key", "count-" + show);
      chip.append(node("strong", "", String(count)), node("span", "", label));
      box.appendChild(chip);
    }
    if (total.others) {
      box.appendChild(node("span", "mm-note", `${total.others} in other projects`));
    }
    box.appendChild(node("span", "mm-note", `stale after ${state.data.staleAfterDays} d`));
    return box;
  }

  function toolbar() {
    const bar = node("div", "mm-toolbar");
    const search = node("input", "mm-search");
    search.type = "search";
    search.placeholder = "Search memory";
    search.setAttribute("aria-label", "Search memory");
    search.setAttribute("data-key", "search");
    search.value = state.filters.text;
    search.addEventListener("input", () => {
      state.filters.text = search.value;
      renderResults();
    });
    const toggle = button("pill mm-toggle", state.view === "map" ? "List" : "Map", () => {
      state.view = state.view === "map" ? "list" : "map";
      render();
    });
    toggle.setAttribute("aria-label", state.view === "map" ? "Show as a list" : "Show as a map");
    toggle.setAttribute("aria-pressed", String(state.view === "map"));
    toggle.setAttribute("data-key", "view");
    const filters = node("div", "mm-filters");
    const set = (key) => (value) => {
      state.filters[key] = value;
      render();
    };
    filters.append(
      select("Scope", [["", "All scopes"], ...SCOPES], state.filters.scope, set("scope")),
      select("Type", [["", "All types"], ...TYPES.map((type) => [type, type])], state.filters.type, set("type")),
      select("Tag", [["", "All tags"], ...allTags(state.data.items).map((tag) => [tag, "#" + tag])], state.filters.tag, set("tag")),
      select("Show", SHOW, state.filters.show, set("show")),
      select("Sort", SORTS, state.sort, (value) => {
        state.sort = value;
        render();
      }),
    );
    const line = node("div", "mm-searchline");
    line.append(search, toggle);
    bar.append(line, filters);
    return bar;
  }

  function badges(entry) {
    const list = node("span", "mm-badges");
    const add = (className, text) => list.appendChild(node("span", "mm-badge " + className, text));
    add("t-" + entry.type, entry.type);
    if (entry.proposal) {
      add("proposal", "proposal");
    }
    if (entry.stale) {
      add("stale", "stale?");
    }
    if (entry.pinned) {
      add("pinned", "pinned");
    }
    if (entry.tainted) {
      add("tainted", "unverified source");
    }
    return list;
  }

  function row(entry) {
    const created = node("button", "mm-row t-" + entry.type + (entry.id === state.selected ? " on" : "") + (entry.proposal ? " proposal" : "") + (entry.stale ? " stale" : ""));
    created.type = "button";
    created.setAttribute("data-id", entry.id);
    created.setAttribute("aria-current", String(entry.id === state.selected));
    const meta = node("span", "mm-meta");
    meta.append(
      badges(entry),
      node("span", "mm-origin who-" + origin(entry).who, origin(entry).label),
      node("span", "mm-recall", recallLabel(entry, state.data.now)),
    );
    if (entry.tags.length) {
      meta.appendChild(node("span", "mm-tags", entry.tags.map((tag) => "#" + tag).join(" ")));
    }
    created.append(node("span", "mm-summary", entry.summary), meta);
    created.addEventListener("click", () => choose(entry.id));
    return created;
  }

  function listView(items) {
    const box = node("div", "mm-list");
    box.setAttribute("role", "list");
    for (const group of groupItems(items)) {
      const section = node("section", "mm-group");
      section.appendChild(node("h3", "mm-scope", `${group.label} · ${group.count}`));
      for (const type of group.types) {
        section.appendChild(node("h4", "mm-type", `${type.type} · ${type.items.length}`));
        for (const entry of type.items) {
          const wrap = node("div", "mm-item");
          wrap.setAttribute("role", "listitem");
          wrap.appendChild(row(entry));
          section.appendChild(wrap);
        }
      }
      box.appendChild(section);
    }
    box.addEventListener("keydown", (event) => moveFocus(event, box));
    return box;
  }

  /** Up, Down, Home and End move between rows or dots. */
  function moveFocus(event, box) {
    const keys = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1, Home: "first", End: "last" };
    const step = keys[event.key];
    if (step === undefined) {
      return;
    }
    const all = [...box.querySelectorAll("[data-id]")];
    if (!all.length) {
      return;
    }
    const at = all.indexOf(document.activeElement);
    const next = step === "first" ? 0 : step === "last" ? all.length - 1 : Math.min(all.length - 1, Math.max(0, at + step));
    event.preventDefault();
    all[next].focus();
  }

  function mapView(items) {
    const shown = items.slice(0, MAP_LIMIT);
    const { dots, hubs } = layout(shown, SIZE);
    const svg = shape("svg", { viewBox: `0 0 ${SIZE} ${SIZE}`, class: "mm-map", role: "group", "aria-label": "Memory map" });
    for (const hub of hubs) {
      for (const id of hub.members) {
        const dot = dots.get(id);
        svg.appendChild(shape("line", { class: "mm-spoke", x1: hub.at[0], y1: hub.at[1], x2: dot[0], y2: dot[1] }));
      }
    }
    for (const link of links(shown)) {
      const [from, to] = [dots.get(link.from), dots.get(link.to)];
      svg.appendChild(shape("path", { class: "mm-edge " + link.kind, d: `M${from[0]} ${from[1]}Q${SIZE / 2} ${SIZE / 2} ${to[0]} ${to[1]}` }));
    }
    for (const hub of hubs) {
      const group = shape("g", { class: "mm-hub " + hub.scope });
      group.append(shape("circle", { cx: hub.at[0], cy: hub.at[1], r: 11 }), shape("text", { x: hub.at[0], y: hub.at[1] + 22 }, hub.label));
      svg.appendChild(group);
    }
    for (const entry of shown) {
      svg.appendChild(dot(entry, dots.get(entry.id)));
    }
    svg.addEventListener("keydown", (event) => moveFocus(event, svg));
    const box = node("div", "mm-mapbox");
    box.appendChild(svg);
    if (items.length > shown.length) {
      box.appendChild(node("p", "mm-hint", `Showing ${shown.length} of ${items.length}. Filter to see the rest.`));
    }
    box.appendChild(legend());
    return box;
  }

  function dot(entry, at) {
    const classes = ["mm-dot", "t-" + entry.type, entry.proposal && "proposal", entry.stale && "stale", entry.tainted && "tainted", entry.id === state.selected && "on"];
    const group = shape("g", { class: classes.filter(Boolean).join(" "), tabindex: 0, role: "button", "data-id": entry.id });
    group.setAttribute("aria-label", `${entry.type}: ${entry.summary}`);
    group.append(shape("circle", { cx: at[0], cy: at[1], r: 7 }), shape("title", {}, entry.summary));
    group.addEventListener("click", () => choose(entry.id));
    group.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        choose(entry.id);
      }
    });
    return group;
  }

  function legend() {
    const box = node("div", "mm-legend");
    for (const type of TYPES) {
      const key = node("span", "mm-key");
      key.append(node("i", "mm-swatch t-" + type), node("span", "", type));
      box.appendChild(key);
    }
    for (const [kind, label] of [["supersedes", "supersedes"], ["related", "related"], ["tag", "same tag"]]) {
      const key = node("span", "mm-key");
      key.append(node("i", "mm-line " + kind), node("span", "", label));
      box.appendChild(key);
    }
    return box;
  }

  function fact(list, label, value) {
    if (value) {
      list.append(node("dt", "", label), node("dd", "", value));
    }
  }

  function detail(entry) {
    const box = node("div", "mm-detail");
    box.setAttribute("aria-live", "polite");
    if (!entry) {
      box.appendChild(node("p", "mm-hint", "Select a memory to read, edit or review it."));
      return box;
    }
    if (state.editing) {
      box.appendChild(editor(entry));
      return box;
    }
    box.append(node("strong", "mm-detail-summary", entry.summary), badges(entry));
    if (entry.body) {
      box.appendChild(node("p", "mm-body", entry.body));
    }
    const facts = node("dl", "mm-facts");
    const provenance = entry.provenance;
    fact(facts, "Written by", origin(entry).label);
    fact(facts, "Model", provenance.model);
    fact(facts, "Approved by", provenance.approvedBy);
    fact(facts, "Used", recallLabel(entry, state.data.now));
    fact(facts, "Changed", entry.updated ? ago(entry.updated, state.data.now) : "");
    fact(facts, "Tags", entry.tags.map((tag) => "#" + tag).join(" "));
    fact(facts, "Id", entry.id);
    box.appendChild(facts);
    const linked = related(entry, state.data.items);
    if (linked.length) {
      const list = node("div", "mm-related");
      list.appendChild(node("span", "mm-label", "Linked"));
      for (const link of linked) {
        list.appendChild(button("mm-link " + link.kind, `${link.kind === "tag" ? "same tag" : link.kind}: ${link.item.summary}`, () => choose(link.item.id)));
      }
      box.appendChild(list);
    }
    box.appendChild(actions(entry));
    return box;
  }

  function act(action, entry, extra) {
    state.status = "Working…";
    state.failure = "";
    post({ type: "memory", action, id: entry.id, summary: entry.summary, ...extra });
    renderStatus();
  }

  function actions(entry) {
    const bar = node("div", "mm-actions");
    if (entry.readOnly) {
      bar.appendChild(node("span", "mm-hint", "From another project: open that project to change it."));
      return bar;
    }
    const edit = button("pill", "Edit", () => {
      state.editing = true;
      renderDetail();
    });
    if (entry.proposal) {
      bar.append(edit, button("pill mm-primary", "Accept", () => act("accept", entry)), button("pill", "Reject", () => act("reject", entry)));
    } else {
      bar.append(edit, button("pill mm-danger", "Forget", () => act("forget", entry)));
    }
    return bar;
  }

  function editor(entry) {
    const form = node("form", "mm-editor");
    form.setAttribute("aria-label", "Edit memory");
    const summary = node("input", "mm-input");
    summary.value = entry.summary;
    summary.maxLength = 120;
    summary.setAttribute("aria-label", "Summary");
    const body = node("textarea", "mm-input mm-textarea");
    body.value = entry.body;
    body.rows = 5;
    body.setAttribute("aria-label", "Details");
    form.append(node("span", "mm-label", "Summary"), summary, node("span", "mm-label", "Details"), body);
    let type = null;
    let tags = null;
    if (!entry.proposal) {
      type = node("select", "mm-select");
      type.setAttribute("aria-label", "Type");
      for (const name of TYPES) {
        const option = node("option", "", name);
        option.value = name;
        option.selected = name === entry.type;
        type.appendChild(option);
      }
      type.value = entry.type;
      tags = node("input", "mm-input");
      tags.value = entry.tags.join(", ");
      tags.setAttribute("aria-label", "Tags, separated by commas");
      form.append(node("span", "mm-label", "Type"), type, node("span", "mm-label", "Tags"), tags);
    }
    const save = () => {
      const text = summary.value.trim();
      if (!text) {
        summary.focus();
        return;
      }
      state.editing = false;
      if (entry.proposal) {
        act("edit", entry, { summary: text, body: body.value });
      } else {
        const tagList = tags.value.split(",").map((tag) => tag.trim()).filter(Boolean);
        act("update", entry, { summary: text, body: body.value, entryType: type.value, tags: tagList });
      }
      renderDetail();
    };
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      save();
    });
    form.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        save();
      }
    });
    const buttons = node("div", "mm-actions");
    const submit = node("button", "pill mm-primary", entry.proposal ? "Save proposal" : "Save correction");
    submit.type = "submit";
    buttons.append(
      node("span", "mm-hint", entry.proposal ? "Stays a proposal until you accept it." : "Saved as a correction; the old text is kept as history."),
      button("pill", "Cancel", () => {
        state.editing = false;
        renderDetail();
      }),
      submit,
    );
    form.appendChild(buttons);
    setTimeout(() => summary.focus(), 0);
    return form;
  }

  function renderStatus() {
    if (!parts) {
      return;
    }
    parts.status.textContent = state.failure || state.status;
    parts.status.className = "mm-status" + (state.failure ? " error" : "");
  }

  function renderDetail() {
    parts?.detail.replaceChildren(detail(selectedItem()));
  }

  function renderResults() {
    if (!parts || !state.data) {
      return;
    }
    const items = visibleItems();
    if (!state.data.items.length) {
      parts.results.replaceChildren(node("p", "mm-hint", "No saved memory yet. Crumb's proposals appear here for you to review."));
    } else if (!items.length) {
      parts.results.replaceChildren(node("p", "mm-hint", "Nothing matches these filters."));
    } else {
      parts.results.replaceChildren(state.view === "map" ? mapView(items) : listView(items));
    }
  }

  /** Memory or Tasks: the tab bar's labels and which half of the panel shows. */
  function renderTab() {
    const tasks = state.tab === "tasks";
    parts.memoryTab.setAttribute("aria-selected", String(!tasks));
    parts.tasksTab.setAttribute("aria-selected", String(tasks));
    const plan = root.crumbPlan?.entries() || [];
    const done = plan.filter((entry) => entry.status === "completed").length;
    parts.tasksTab.textContent = plan.length ? `Tasks ${done}/${plan.length}` : "Tasks";
    for (const part of [parts.top, parts.body, parts.status]) {
      part.hidden = tasks;
    }
    parts.tasks.hidden = !tasks;
  }

  function showTab(tab) {
    state.tab = tab;
    renderTab();
    (tab === "tasks" ? parts.tasksTab : parts.memoryTab).focus();
  }

  function render() {
    if (!parts) {
      return;
    }
    renderTab();
    renderStatus();
    if (!state.data) {
      parts.top.replaceChildren(node("p", "mm-hint", state.failure || "Loading…"));
      parts.results.replaceChildren();
      parts.detail.replaceChildren();
      return;
    }
    const focused = document.activeElement?.getAttribute?.("data-key");
    parts.top.replaceChildren(header(), toolbar());
    renderResults();
    renderDetail();
    if (focused) {
      modal.querySelector(`[data-key="${focused}"]`)?.focus();
    }
  }

  function close() {
    modal?.remove();
    modal = null;
    parts = null;
    opener.focus();
  }

  function open(tab) {
    state.tab = tab === "tasks" ? "tasks" : "memory";
    modal = node("div", "preview-modal");
    const panel = node("div", "preview-panel mm-panel");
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
    parts = {
      top: node("div", "mm-top"),
      results: node("div", "mm-results"),
      detail: node("div", "mm-side"),
      status: node("p", "mm-status"),
      body: node("div", "mm-body-grid"),
      tasks: node("div", "mm-tasks"),
      memoryTab: button("mm-tab", "Memory", () => showTab("memory")),
      tasksTab: button("mm-tab", "Tasks", () => showTab("tasks")),
    };
    parts.status.setAttribute("role", "status");
    parts.body.append(parts.results, parts.detail);
    const tabs = node("div", "mm-tabs");
    tabs.setAttribute("role", "tablist");
    for (const tab of [parts.memoryTab, parts.tasksTab]) {
      tab.setAttribute("role", "tab");
      tabs.appendChild(tab);
    }
    if (root.crumbPlan) {
      parts.tasks.appendChild(root.crumbPlan.view());
    }
    panel.append(head, tabs, parts.top, parts.body, parts.tasks, parts.status);
    modal.appendChild(panel);
    modal.addEventListener("click", (event) => {
      if (event.target === modal) {
        close();
      }
    });
    document.body.appendChild(modal);
    Object.assign(state, { data: null, selected: "", editing: false, status: "", failure: "" });
    render();
    shut.focus();
    post({ type: "panel", name: "memory" });
  }

  opener.addEventListener("click", () => open(root.crumbPlan?.entries().length && opener.classList.contains("task-flash") ? "tasks" : "memory"));
  root.crumbPlan?.onChange(() => {
    if (parts) {
      renderTab();
    }
  });
  root.crumbPopups.push(() => {
    if (!modal) {
      return false;
    }
    if (state.editing) {
      state.editing = false;
      renderDetail();
      return true;
    }
    close();
    return true;
  });
  root.addEventListener("message", (event) => {
    const message = event.data;
    if (message?.type === "memory") {
      state.data = normalize(message);
      state.status = "";
      if (state.selected && !selectedItem()) {
        // A saved correction replaces the entry: follow it to the new one.
        const next = state.data.items.find((entry) => entry.supersedes === state.selected && !entry.proposal);
        state.selected = next ? next.id : "";
      }
      render();
    } else if (message?.type === "notice" && message.level === "error" && modal) {
      state.failure = String(message.text || "");
      state.status = "";
      render();
    } else if (message?.type === "reset" && modal) {
      close();
    } else if (message?.type === "showPlan") {
      if (modal) {
        showTab("tasks");
      } else {
        open("tasks");
      }
    }
  });
})(typeof window !== "undefined" ? window : globalThis);
