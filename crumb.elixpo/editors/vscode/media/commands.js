// The slash-command menu. When the message starts with `/` and the agent has
// sent commands, a filtered list opens above the message box. Command names
// and descriptions are agent text, so they are only ever set with textContent.
//
// Keys are read in the capture phase on the form, so they are seen before the
// message box's own Enter handler. They are taken only while the menu is
// open; with it closed, Enter, Tab and Esc keep their usual jobs.
(function () {
  "use strict";

  const form = document.getElementById("composer");
  const input = document.getElementById("input");
  const MAX_SHOWN = 50;
  const ICONS = {
    new: "plus", clear: "plus", resume: "restore", compact: "archive", context: "context", status: "help",
    model: "model", effort: "effort", mode: "agent", plan: "book", permissions: "shield", tools: "tools",
    agents: "agent", tasks: "check", memory: "book", mcp: "plug", screenshot: "paperclip", customize: "tools",
    skills: "spark", hooks: "hook", plugins: "box", rewind: "restore", undo: "restore", copy: "paperclip",
    export: "book", terminal: "terminal", doctor: "terminal", cost: "terminal", logout: "terminal", help: "help",
    explain: "help", fix: "tools", tests: "check", docs: "book", review: "search", "security-review": "shield",
    commit: "check", init: "spark",
  };

  /** The commands of the current session. */
  let commands = [];
  /** The commands the menu shows, and which one is selected. */
  let shown = [];
  let selected = 0;

  const menu = document.createElement("ul");
  menu.className = "slash-menu";
  menu.id = "slash-menu";
  menu.hidden = true;
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", "Commands");
  form.appendChild(menu);

  /** The input hint, drawn just after the completed command. */
  const ghost = document.createElement("div");
  ghost.className = "slash-hint";
  ghost.hidden = true;
  ghost.setAttribute("aria-hidden", "true");
  const typed = document.createElement("span");
  typed.className = "slash-typed";
  const hint = document.createElement("span");
  hint.className = "slash-hint-text";
  ghost.append(typed, hint);
  form.appendChild(ghost);

  /** The text after `/` while the caret is still in the command name. */
  function query() {
    const value = input.value;
    const caret = input.selectionEnd;
    if (!commands.length || value[0] !== "/" || caret < 1 || /\s/.test(value.slice(0, caret))) {
      return null;
    }
    return value.slice(1, caret).toLowerCase();
  }

  function filter(text) {
    const starts = [];
    const contains = [];
    for (const command of commands) {
      const name = command.name.toLowerCase();
      if (name.startsWith(text)) {
        starts.push(command);
      } else if (text && name.includes(text)) {
        contains.push(command);
      }
    }
    return starts.concat(contains).slice(0, MAX_SHOWN);
  }

  function close() {
    if (!menu.hidden) {
      menu.hidden = true;
      menu.replaceChildren();
      input.removeAttribute("aria-activedescendant");
      input.setAttribute("aria-expanded", "false");
    }
    shown = [];
  }

  function refresh() {
    updateHint();
    const text = query();
    if (text === null) {
      close();
      return;
    }
    const previous = shown[selected];
    shown = filter(text);
    if (!shown.length) {
      close();
      return;
    }
    selected = Math.max(0, shown.indexOf(previous));
    menu.replaceChildren(
      ...shown.map((command, index) => {
        const item = document.createElement("li");
        item.id = "slash-item-" + index;
        item.className = "slash-item";
        item.setAttribute("role", "option");
        item.dataset.index = String(index);
        const name = document.createElement("span");
        name.className = "slash-name";
        name.textContent = "/" + command.name;
        item.append(window.crumbIcon(Object.hasOwn(ICONS, command.name) ? ICONS[command.name] : "code"), name);
        if (command.description) {
          const description = document.createElement("span");
          description.className = "slash-description";
          description.textContent = command.description;
          item.appendChild(description);
        }
        return item;
      }),
    );
    menu.hidden = false;
    input.setAttribute("aria-controls", menu.id);
    input.setAttribute("aria-expanded", "true");
    select(selected);
  }

  function select(index) {
    selected = (index + shown.length) % shown.length;
    for (const item of menu.children) {
      const on = Number(item.dataset.index) === selected;
      item.classList.toggle("selected", on);
      item.setAttribute("aria-selected", String(on));
      if (on) {
        item.scrollIntoView({ block: "nearest" });
        input.setAttribute("aria-activedescendant", item.id);
      }
    }
  }

  function complete(command) {
    const caret = input.selectionEnd;
    const rest = input.value.slice(caret).replace(/^\S*/, "").replace(/^\s+/, "");
    const head = "/" + command.name + " ";
    input.value = head + rest;
    input.setSelectionRange(head.length, head.length);
    close();
    updateHint();
    input.focus();
  }

  /** Shows the hint while the message is just the completed command. */
  function updateHint() {
    const match = /^\/(\S+) $/.exec(input.value);
    const command = match && commands.find((candidate) => candidate.name === match[1]);
    if (!command || !command.hint) {
      ghost.hidden = true;
      return;
    }
    typed.textContent = input.value;
    hint.textContent = command.hint;
    ghost.style.top = input.offsetTop + "px";
    ghost.style.left = input.offsetLeft + "px";
    ghost.style.width = input.offsetWidth + "px";
    ghost.hidden = false;
  }

  window.crumbPopups.push(() => {
    if (menu.hidden) {
      return false;
    }
    close();
    return true;
  });
  form.addEventListener(
    "keydown",
    (event) => {
      if (event.target !== input || menu.hidden || event.isComposing) {
        return;
      }
      let handled = true;
      if (event.key === "ArrowDown") {
        select(selected + 1);
      } else if (event.key === "ArrowUp") {
        select(selected - 1);
      } else if ((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey)) {
        complete(shown[selected]);
      } else {
        handled = false;
      }
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );
  input.addEventListener("input", refresh);
  input.addEventListener("click", refresh);
  input.addEventListener("blur", close);
  // Keep the focus in the message box while an item is clicked.
  menu.addEventListener("mousedown", (event) => event.preventDefault());
  menu.addEventListener("click", (event) => {
    const item = event.target.closest(".slash-item");
    if (item) {
      complete(shown[Number(item.dataset.index)]);
    }
  });

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (!message) {
      return;
    }
    if (message.type === "commands") {
      commands = Array.isArray(message.commands)
        ? message.commands.filter((command) => command && typeof command.name === "string" && command.name)
        : [];
      refresh();
    } else if (message.type === "reset") {
      commands = [];
      close();
      ghost.hidden = true;
    } else if (message.type === "user") {
      // The message was sent; the box is empty again.
      close();
      ghost.hidden = true;
    }
  });
})();
