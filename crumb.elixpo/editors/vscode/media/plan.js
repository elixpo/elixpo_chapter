// The agent's task list (its latest ACP plan). Each update replaces the whole
// list. It lives in the memory map's Tasks tab (memorymap.js), not above the
// message box; when a new task appears the Memory button lights up for a
// moment. Entries are agent text, so they are only ever set with textContent.
(function (root) {
  "use strict";

  const MARKER = { pending: "○", in_progress: "◐", completed: "✓" };
  const STATUS_TEXT = { pending: "To do", in_progress: "In progress", completed: "Done" };
  const FLASH_MS = 2400;

  /** Tasks in `next` that were not in `previous`, by their text. */
  function added(previous, next) {
    const before = new Set(previous.map((entry) => String(entry.content)));
    return next.filter((entry) => !before.has(String(entry.content)));
  }

  /** `2 of 3 done`, or an empty string with no tasks. */
  function progress(entries) {
    if (!entries.length) {
      return "";
    }
    const done = entries.filter((entry) => entry.status === "completed").length;
    return done + " of " + entries.length + " done";
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { added, progress };
  }
  if (typeof document === "undefined") {
    return;
  }

  let entries = [];
  const listeners = [];
  let flashTimer = 0;

  const view = document.createElement("section");
  view.className = "plan";
  view.setAttribute("aria-label", "Tasks");
  const count = document.createElement("p");
  count.className = "plan-count";
  const list = document.createElement("ol");
  list.className = "plan-entries";
  const empty = document.createElement("p");
  empty.className = "mm-hint";
  empty.textContent = "No tasks yet. When Crumb plans a piece of work, its steps show here.";
  view.append(count, list, empty);

  function item(entry) {
    const status = MARKER[entry.status] ? entry.status : "pending";
    const node = document.createElement("li");
    node.className = "plan-entry " + status;
    node.dataset.priority = entry.priority;
    const marker = document.createElement("span");
    marker.className = "plan-marker";
    marker.textContent = MARKER[status];
    marker.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.className = "plan-text";
    text.textContent = String(entry.content);
    node.title = STATUS_TEXT[status] + (entry.priority === "high" ? " · high priority" : "");
    node.setAttribute("aria-label", STATUS_TEXT[status] + ": " + entry.content);
    node.append(marker, text);
    return node;
  }

  function draw() {
    list.replaceChildren(...entries.map(item));
    count.textContent = progress(entries);
    count.hidden = !entries.length;
    empty.hidden = entries.length > 0;
    list.querySelector(".plan-entry.in_progress")?.scrollIntoView({ block: "nearest" });
  }

  /** Lights up the Memory button for a moment: a new task is waiting there. */
  function flash() {
    const opener = document.getElementById("memoryMap");
    if (!opener) {
      return;
    }
    opener.classList.remove("task-flash");
    void opener.offsetWidth;
    opener.classList.add("task-flash");
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => opener.classList.remove("task-flash"), FLASH_MS);
  }

  function update(next) {
    const fresh = Array.isArray(next) ? next : [];
    if (added(entries, fresh).length) {
      flash();
    }
    entries = fresh;
    draw();
    const opener = document.getElementById("memoryMap");
    if (opener) {
      const tasks = progress(entries);
      opener.title = tasks ? "Memory map · Tasks " + tasks : "Memory map";
    }
    listeners.forEach((listener) => listener(entries));
  }

  draw();
  root.crumbPlan = {
    view: () => view,
    entries: () => entries,
    onChange: (listener) => listeners.push(listener),
  };

  root.addEventListener("message", (event) => {
    const message = event.data;
    if (message?.type === "plan") {
      update(message.entries);
    } else if (message?.type === "reset") {
      update([]);
    }
  });
})(typeof window !== "undefined" ? window : globalThis);
