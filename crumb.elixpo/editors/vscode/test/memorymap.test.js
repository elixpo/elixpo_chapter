// The memory map: its filters and links, and what it draws from a listing.
// The webview is run against a tiny fake DOM, so memory text can be checked
// to stay text.

const assert = require("node:assert/strict");
const test = require("node:test");

const MAP = require.resolve("../media/memorymap");
const model = require("../media/memorymap");

const NOW = 1_800_000_000;
const DAY = 86_400;

function listing() {
  return {
    proposals: [
      {
        id: "p_000000000001",
        type: "rule",
        scope: "project",
        scopeKind: "project",
        summary: "Run clippy before pushing",
        body: "",
        tags: ["ci"],
        supersedes: "m_000000000002",
        provenance: { writer: "agent", surface: "terminal", model: "openai" },
        needsConfirmation: false,
      },
    ],
    entries: [
      {
        id: "m_000000000002",
        type: "rule",
        scope: "project",
        scopeKind: "project",
        summary: "Run tests before pushing",
        body: "All of them.",
        tags: ["ci"],
        links: ["m_000000000003"],
        provenance: { writer: "user", surface: "vscode", approvedBy: "user" },
        created: NOW - 90 * DAY,
        updated: NOW - 90 * DAY,
        lastRecalled: NOW - 2 * DAY,
        recalls: 5,
        stale: false,
      },
      {
        id: "m_000000000003",
        type: "preference",
        scope: "global",
        scopeKind: "global",
        summary: "<img src=x onerror=alert(1)>",
        body: "",
        tags: ["style"],
        provenance: { writer: "agent", surface: "mcp:claude-code" },
        created: NOW - 60 * DAY,
        updated: NOW - 60 * DAY,
        lastRecalled: null,
        recalls: 0,
        stale: true,
      },
    ],
    others: [
      {
        id: "m_000000000004",
        type: "fact",
        scope: "project",
        scopeKind: "other",
        summary: "Another repo uses Go",
        provenance: { writer: "user", surface: "import", source: "CLAUDE.md" },
        created: NOW - DAY,
        updated: NOW - DAY,
      },
    ],
    staleAfterDays: 30,
    now: NOW,
  };
}

test("an older listing without usage or provenance still loads", () => {
  const { items, staleAfterDays } = model.normalize({ proposals: [], entries: [{ id: "m_00000000000a", type: "fact", scope: "global", summary: "Old" }] });
  assert.equal(staleAfterDays, 30);
  assert.equal(items[0].scopeKind, "global");
  assert.equal(items[0].lastRecalled, null);
  assert.deepEqual(items[0].tags, []);
  assert.equal(model.recallLabel(items[0], NOW), "never recalled");
});

test("provenance reads as user, agent, import or MCP", () => {
  const labels = model.normalize(listing()).items.map((item) => model.origin(item));
  assert.deepEqual(
    labels.map((label) => label.who),
    ["agent", "user", "mcp", "import"],
  );
  assert.equal(labels[2].label, "MCP · claude-code");
  assert.equal(labels[3].label, "imported from CLAUDE.md");
});

test("counts cover this project and global memory", () => {
  const counts = model.counts(model.normalize(listing()).items);
  assert.deepEqual(counts, { active: 2, proposals: 1, stale: 1, others: 1 });
});

test("filters combine text, type, scope, tag and show", () => {
  const { items } = model.normalize(listing());
  const ids = (filters) => items.filter((item) => model.matches(item, filters)).map((item) => item.id);
  assert.deepEqual(ids({ text: "pushing" }), ["p_000000000001", "m_000000000002"]);
  assert.deepEqual(ids({ text: "pushing tests" }), ["m_000000000002"]);
  assert.deepEqual(ids({ type: "preference" }), ["m_000000000003"]);
  assert.deepEqual(ids({ scope: "other" }), ["m_000000000004"]);
  assert.deepEqual(ids({ tag: "ci", show: "proposals" }), ["p_000000000001"]);
  assert.deepEqual(ids({ show: "stale" }), ["m_000000000003"]);
  assert.deepEqual(ids({ show: "active", scope: "project" }), ["m_000000000002"]);
});

test("sorting by use puts recent recalls first", () => {
  const { items } = model.normalize(listing());
  assert.equal(model.sortItems(items, "recent")[0].id, "m_000000000004");
  assert.equal(model.sortItems(items, "recalls")[0].id, "m_000000000002");
  assert.equal(model.sortItems(items, "newest")[0].id, "m_000000000004");
});

test("groups follow scope, then type order", () => {
  const groups = model.groupItems(model.normalize(listing()).items);
  assert.deepEqual(
    groups.map((group) => [group.label, group.types.map((type) => type.type)]),
    [
      ["Global", ["preference"]],
      ["This project", ["rule"]],
      ["Other projects", ["fact"]],
    ],
  );
});

test("links are supersedes, related and shared tags, once each", () => {
  const { items } = model.normalize(listing());
  const links = model.links(items);
  assert.deepEqual(links, [
    { from: "p_000000000001", to: "m_000000000002", kind: "supersedes" },
    { from: "m_000000000002", to: "m_000000000003", kind: "related" },
  ]);
  const related = model.related(items[1], items).map((link) => link.kind);
  assert.deepEqual(related, ["supersedes", "related"]);
  const without = model.links(items.filter((item) => item.id !== "m_000000000003"));
  assert.equal(without.length, 1);
});

test("the layout places every dot on the ring", () => {
  const { items } = model.normalize(listing());
  const { dots, hubs } = model.layout(items, 400);
  assert.equal(dots.size, items.length);
  assert.equal(hubs.length, 3);
  for (const [x, y] of dots.values()) {
    assert.ok(Math.abs(Math.hypot(x - 200, y - 200) - 160) < 1e-6);
  }
});

// ---------------------------------------------------------------- fake DOM

class FakeNode {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.parentNode = null;
    this.ownText = "";
    this.value = "";
  }
  get className() {
    return this.attributes.get("class") || "";
  }
  set className(value) {
    this.attributes.set("class", value);
  }
  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }
  set textContent(value) {
    this.children = [];
    this.ownText = String(value);
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  append(...nodes) {
    for (const child of nodes) {
      this.appendChild(child);
    }
  }
  appendChild(child) {
    child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...nodes) {
    for (const child of this.children) {
      child.parentNode = null;
    }
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
      this.parentNode = null;
    }
  }
  addEventListener(type, listener) {
    this.listeners.set(type, [...(this.listeners.get(type) || []), listener]);
  }
  dispatch(type, extra = {}) {
    const event = { type, target: this, preventDefault() {}, ...extra };
    for (let at = this; at; at = at.parentNode) {
      for (const listener of at.listeners.get(type) || []) {
        listener(event);
      }
    }
  }
  focus() {
    if (global.document) {
      global.document.activeElement = this;
    }
  }
  all() {
    return [this, ...this.children.flatMap((child) => child.all())];
  }
  querySelectorAll(selector) {
    const match = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector) || [];
    const byClass = selector.startsWith(".") ? selector.slice(1) : null;
    return this.all()
      .slice(1)
      .filter((node) =>
        byClass
          ? node.className.split(/\s+/).includes(byClass)
          : node.attributes.has(match[1]) && (match[2] === undefined || node.getAttribute(match[1]) === match[2]),
      );
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function loadMap() {
  const posted = [];
  const windowListeners = [];
  const opener = new FakeNode("button");
  const body = new FakeNode("body");
  global.document = {
    activeElement: null,
    body,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_space, tag) => new FakeNode(tag),
    getElementById: (id) => (id === "memoryMap" ? opener : null),
  };
  global.window = {
    crumbIcon: (name) => new FakeNode("svg-" + name),
    crumbPost: (message) => posted.push(message),
    crumbPopups: [],
    addEventListener: (type, listener) => type === "message" && windowListeners.push(listener),
  };
  delete require.cache[MAP];
  require(MAP);
  const receive = (data) => windowListeners.forEach((listener) => listener({ data }));
  return { posted, opener, body, receive };
}

function texts(root, className) {
  return root.querySelectorAll("." + className).map((node) => node.textContent);
}

function button(root, label) {
  return root.all().find((node) => node.tagName === "BUTTON" && node.textContent === label);
}

test("the map lists memory grouped, with counts, usage and provenance", (t) => {
  t.after(() => {
    delete global.document;
    delete global.window;
  });
  const { posted, opener, body, receive } = loadMap();
  opener.dispatch("click");
  assert.deepEqual(posted, [{ type: "panel", name: "memory" }]);
  receive({ type: "memory", ...listing() });
  const counts = texts(body, "mm-count");
  assert.deepEqual(counts, ["2active", "1proposals", "1stale"]);
  assert.deepEqual(texts(body, "mm-scope"), ["Global · 1", "This project · 2", "Other projects · 1"]);
  const summaries = texts(body, "mm-summary");
  assert.ok(summaries.includes("<img src=x onerror=alert(1)>"));
  assert.equal(body.all().filter((node) => node.tagName === "IMG").length, 0);
  assert.ok(texts(body, "mm-recall").includes("recalled 2 d ago · 5×"));
  assert.ok(texts(body, "mm-origin").includes("MCP · claude-code"));
  assert.ok(texts(body, "mm-badge").includes("stale?"));
});

test("search, filters and the stale count narrow the list", (t) => {
  t.after(() => {
    delete global.document;
    delete global.window;
  });
  const { opener, body, receive } = loadMap();
  opener.dispatch("click");
  receive({ type: "memory", ...listing() });
  const search = body.querySelector('[data-key="search"]');
  search.value = "tests";
  search.dispatch("input");
  assert.deepEqual(texts(body, "mm-summary"), ["Run tests before pushing"]);
  search.value = "";
  search.dispatch("input");
  body.querySelector('[data-key="count-stale"]').dispatch("click");
  assert.deepEqual(texts(body, "mm-summary"), ["<img src=x onerror=alert(1)>"]);
  const scope = body.querySelector('[data-key="select-Show"]');
  scope.value = "proposals";
  scope.dispatch("change");
  assert.deepEqual(texts(body, "mm-summary"), ["Run clippy before pushing"]);
});

test("actions go to the host only from the user's clicks", (t) => {
  t.after(() => {
    delete global.document;
    delete global.window;
  });
  const { posted, opener, body, receive } = loadMap();
  opener.dispatch("click");
  receive({ type: "memory", ...listing() });
  posted.length = 0;
  body.querySelector('[data-id="p_000000000001"]').dispatch("click");
  assert.deepEqual(posted, []);
  button(body, "Accept").dispatch("click");
  assert.equal(posted[0].action, "accept");
  assert.equal(posted[0].id, "p_000000000001");

  body.querySelector('[data-id="m_000000000002"]').dispatch("click");
  assert.ok(texts(body, "mm-link").some((text) => text.startsWith("supersedes: Run clippy")));
  button(body, "Edit").dispatch("click");
  const form = body.querySelector(".mm-editor");
  const [summary, details, tags] = form.querySelectorAll(".mm-input");
  assert.equal(summary.value, "Run tests before pushing");
  summary.value = "Run all tests before pushing";
  details.value = "Unit and integration.";
  tags.value = "ci, tests";
  form.dispatch("submit");
  assert.deepEqual(posted.at(-1), {
    type: "memory",
    action: "update",
    id: "m_000000000002",
    summary: "Run all tests before pushing",
    body: "Unit and integration.",
    entryType: "rule",
    tags: ["ci", "tests"],
  });

  body.querySelector('[data-id="m_000000000004"]').dispatch("click");
  assert.equal(button(body, "Forget"), undefined);
  assert.equal(button(body, "Edit"), undefined);
});

test("the map view draws a dot per entry and the links between them", (t) => {
  t.after(() => {
    delete global.document;
    delete global.window;
  });
  const { opener, body, receive } = loadMap();
  opener.dispatch("click");
  receive({ type: "memory", ...listing() });
  body.querySelector('[data-key="view"]').dispatch("click");
  assert.equal(body.querySelectorAll(".mm-dot").length, 4);
  assert.equal(body.querySelectorAll(".mm-edge").length, 2);
  assert.equal(body.querySelector('[data-key="view"]').getAttribute("aria-pressed"), "true");
  body.querySelector('[data-id="m_000000000003"]').dispatch("keydown", { key: "Enter" });
  assert.equal(texts(body, "mm-detail-summary")[0], "<img src=x onerror=alert(1)>");
});
