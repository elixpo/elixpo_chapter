// The slash-command menu. When the message starts with `/` and the agent has
// sent commands, a filtered list opens above the message box in the shared
// suggestion popup (suggest.js). Command names and descriptions are agent
// text; the popup only ever sets them with textContent.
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

  /** The commands of the current session, and the ones the menu shows. */
  let commands = [];
  let shown = [];

  const menu = window.crumbSuggest.createPopup({
    id: "slash-menu",
    label: "Commands",
    heading: "Commands",
    form,
    input,
    onPick: (row) => complete(row.command),
    onClose: () => {
      shown = [];
    },
  });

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
    menu.close();
  }

  function refresh() {
    updateHint();
    const text = query();
    if (text === null) {
      close();
      return;
    }
    const previous = menu.isOpen() ? menu.selected()?.command : undefined;
    shown = filter(text);
    menu.show(
      shown.map((command) => ({
        icon: Object.hasOwn(ICONS, command.name) ? ICONS[command.name] : "code",
        name: "/" + command.name,
        detail: command.description || "",
        command,
      })),
      Math.max(0, shown.indexOf(previous)),
    );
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

  // The `/` button: starts a command in the message box, which opens the menu.
  document.getElementById("slash")?.addEventListener("click", () => {
    // Typed words stay after the command a pick puts in front of them.
    if (input.value[0] !== "/") {
      input.value = input.value ? "/ " + input.value : "/";
    }
    input.focus();
    input.setSelectionRange(1, 1);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  input.addEventListener("input", refresh);
  input.addEventListener("click", refresh);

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
      // The built-in commands stay; the next session sends its own list.
      close();
      ghost.hidden = true;
    } else if (message.type === "user") {
      // The message was sent; the box is empty again.
      close();
      ghost.hidden = true;
    }
  });
})();
