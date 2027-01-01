// The session history dropdown: search, and rename or archive per folder.
// Titles are agent text, so they are only ever set as text.
(function () {
  "use strict";

  const { element, input } = window.crumbChat;
  const post = (action, extra) => window.crumbPost({ type: "history", action, ...extra });
  const icon = window.crumbIcon;

  let folders = [];
  let canEdit = false;
  let loading = false;
  let showArchived = false;
  const collapsed = new Set();

  const view = element("section", "history");
  view.hidden = true;
  view.setAttribute("aria-label", "Session history");
  const head = element("div", "history-head");
  const searchBox = element("label", "history-search");
  const search = element("input");
  search.type = "search";
  search.placeholder = "Search sessions";
  search.setAttribute("aria-label", "Search sessions");
  searchBox.append(icon("search"), search);
  const archived = element("button", "history-toggle", "Archived");
  archived.type = "button";
  archived.setAttribute("aria-pressed", "false");
  const list = element("div", "history-list");
  head.append(searchBox, archived);
  view.append(head, list);
  document.body.appendChild(view);

  function close() {
    view.hidden = true;
    input.focus();
  }

  function open() {
    view.hidden = false;
    loading = true;
    search.value = "";
    draw();
    search.focus();
    post("list");
  }

  function ago(value) {
    const time = Date.parse(value || "");
    if (Number.isNaN(time)) {
      return "";
    }
    const minutes = Math.max(0, Math.round((Date.now() - time) / 60000));
    if (minutes < 60) {
      return minutes < 1 ? "now" : `${minutes}m`;
    }
    const hours = Math.round(minutes / 60);
    return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`;
  }

  function action(name, label, onClick) {
    const node = element("button", "history-action");
    node.type = "button";
    node.title = label;
    node.setAttribute("aria-label", label);
    node.appendChild(icon(name));
    node.addEventListener("click", onClick);
    return node;
  }

  function row(folder, session) {
    const node = element("div", "history-row" + (session.current ? " current" : ""));
    const main = element("button", "history-open");
    main.type = "button";
    main.append(icon(session.pinned ? "pin" : "chat"), element("span", "history-title", session.title));
    if (session.pinned) {
      main.title = "Pinned";
    }
    main.append(element("span", "history-time", session.current ? "current" : ago(session.updatedAt)));
    main.addEventListener("click", () => {
      close();
      post("open", { folder: folder.path, id: session.id });
    });
    node.appendChild(main);
    if (canEdit) {
      const target = { folder: folder.path, id: session.id, title: session.title };
      node.append(
        action("edit", "Rename", () => post("rename", target)),
        session.archived
          ? action("restore", "Restore", () => post("restore", target))
          : action("archive", "Archive", () => post("archive", target)),
      );
    }
    return node;
  }

  function group(folder, matches) {
    const node = element("div", "history-group");
    const title = element("button", "history-folder" + (collapsed.has(folder.path) ? " closed" : ""));
    title.type = "button";
    title.title = folder.path;
    title.append(icon("chevron"), icon("folder"), element("span", "", folder.name));
    title.append(element("span", "history-count", String(matches.length)));
    title.addEventListener("click", () => {
      if (!collapsed.delete(folder.path)) {
        collapsed.add(folder.path);
      }
      draw();
    });
    node.appendChild(title);
    if (collapsed.has(folder.path)) {
      return node;
    }
    if (folder.error) {
      node.appendChild(element("p", "empty", folder.error));
    } else if (!matches.length) {
      node.appendChild(element("p", "empty", showArchived ? "No archived sessions." : "No sessions yet."));
    }
    node.append(...matches.map((session) => row(folder, session)));
    return node;
  }

  function draw() {
    if (loading) {
      list.replaceChildren(element("p", "empty", "Looking through your sessions…"));
      return;
    }
    const query = search.value.trim().toLowerCase();
    list.replaceChildren(
      ...folders.map((folder) =>
        group(
          folder,
          folder.sessions
            .filter((session) => session.archived === showArchived && session.title.toLowerCase().includes(query))
            // Pinned chats first; each part keeps its order.
            .sort((left, right) => Number(right.pinned === true) - Number(left.pinned === true)),
        ),
      ),
    );
    if (!folders.length) {
      list.appendChild(element("p", "empty", "Open a folder to see its sessions."));
    } else if (!canEdit) {
      list.appendChild(element("p", "empty", "Update Crumb to rename and archive sessions."));
    }
  }

  search.addEventListener("input", draw);
  search.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      list.querySelector(".history-open")?.click();
    }
  });
  archived.addEventListener("click", () => {
    showArchived = !showArchived;
    archived.classList.toggle("on", showArchived);
    archived.setAttribute("aria-pressed", String(showArchived));
    draw();
  });
  window.crumbPopups.push(() => {
    if (view.hidden) {
      return false;
    }
    close();
    return true;
  });
  // Capture, so a row redrawn by its own click still counts as inside.
  document.addEventListener(
    "click",
    (event) => {
      if (!view.hidden && !view.contains(event.target)) {
        view.hidden = true;
      }
    },
    true,
  );

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message && message.type === "openHistory") {
      if (view.hidden) {
        open();
      } else {
        close();
      }
    } else if (message && message.type === "history") {
      folders = message.folders;
      canEdit = message.canEdit;
      loading = false;
      if (!view.hidden) {
        draw();
      }
    }
  });
})();
