// The task list pinned above the message box. It shows the agent's latest
// ACP plan; each update replaces the whole list. Entries are agent text, so
// they are only ever set with textContent.
(function () {
  "use strict";

  const form = document.getElementById("composer");

  const MARKER = { pending: "○", in_progress: "◐", completed: "✓" };
  const STATUS_TEXT = { pending: "To do", in_progress: "In progress", completed: "Done" };

  const panel = document.createElement("section");
  panel.className = "plan";
  panel.hidden = true;
  panel.setAttribute("aria-label", "Tasks");
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  const title = document.createElement("span");
  title.className = "plan-title";
  title.textContent = "Tasks";
  const count = document.createElement("span");
  count.className = "plan-count";
  const current = document.createElement("span");
  current.className = "plan-active";
  const toggle = document.createElement("span");
  toggle.className = "plan-toggle";
  toggle.textContent = "Expand";
  details.addEventListener("toggle", () => {
    toggle.textContent = details.open ? "Minimize" : "Expand";
  });
  summary.append(title, count, current, toggle);
  const list = document.createElement("ol");
  list.className = "plan-entries";
  details.append(summary, list);
  panel.appendChild(details);
  form.parentNode.insertBefore(panel, form);

  function render(entries) {
    if (!Array.isArray(entries) || !entries.length) {
      panel.hidden = true;
      list.replaceChildren();
      return;
    }
    let done = 0;
    let active = null;
    list.replaceChildren(
      ...entries.map((entry) => {
        const status = MARKER[entry.status] ? entry.status : "pending";
        if (status === "completed") {
          done++;
        }
        const item = document.createElement("li");
        item.className = "plan-entry " + status;
        item.dataset.priority = entry.priority;
        const marker = document.createElement("span");
        marker.className = "plan-marker";
        marker.textContent = MARKER[status];
        marker.setAttribute("aria-hidden", "true");
        const text = document.createElement("span");
        text.className = "plan-text";
        text.textContent = String(entry.content);
        item.title = STATUS_TEXT[status] + (entry.priority === "high" ? " · high priority" : "");
        item.setAttribute("aria-label", STATUS_TEXT[status] + ": " + entry.content);
        item.append(marker, text);
        if (status === "in_progress" && !active) {
          active = item;
        }
        return item;
      }),
    );
    count.textContent = done + " of " + entries.length + " done";
    current.textContent = active ? active.querySelector(".plan-text").textContent : "";
    panel.hidden = false;
    if (active && details.open) {
      active.scrollIntoView({ block: "nearest" });
    }
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (!message) {
      return;
    }
    if (message.type === "plan") {
      render(message.entries);
    } else if (message.type === "reset") {
      render([]);
    } else if (message.type === "showPlan") {
      details.open = true;
      if (!panel.hidden) {
        panel.scrollIntoView({ block: "nearest" });
      }
    }
  });
})();
