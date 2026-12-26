// The Crumb chat webview. Everything the agent sends is shown as text or
// through the Markdown renderer in markdown.js, which escapes HTML first.
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();
  // pickers.js posts through this; a webview can acquire the API only once.
  window.crumbPost = (message) => vscode.postMessage(message);
  const log = document.getElementById("log");
  const form = document.getElementById("composer");
  const input = document.getElementById("input");
  const send = document.getElementById("send");
  const stop = document.getElementById("stop");
  const links = window.crumbLinks;
  const { escapeHtml, renderMarkdown } = window.crumbMarkdown;

  /** Attached context, shown as chips above the message box. */
  const chips = element("div", "chips");
  chips.hidden = true;
  form.insertBefore(chips, input);
  let chipCount = 0;
  /** Where the `@` that opened the picker was typed. */
  let atPosition = -1;

  /** The block the next chunk of each kind is added to. */
  let current = null;
  const tools = new Map();
  let busy = false;
  let renderQueued = false;
  const dirty = new Set();

  function atBottom() {
    return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  }

  function append(node) {
    const follow = atBottom();
    log.appendChild(node);
    if (follow) {
      log.scrollTop = log.scrollHeight;
    }
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  function welcome() {
    const node = element("div", "welcome");
    node.appendChild(element("p", "", "Ask Crumb to explain, change or run something in this workspace."));
    node.appendChild(element("p", "hint", "Crumb asks before it edits files or runs commands."));
    log.appendChild(node);
  }

  function addUser(text, attachments) {
    current = null;
    log.querySelector(".welcome")?.remove();
    const node = element("div", "message user", text);
    if (attachments && attachments.length) {
      const list = element("div", "attached");
      for (const label of attachments) {
        list.appendChild(element("span", "chip", label));
      }
      node.appendChild(list);
    }
    append(node);
  }

  function setChips(items) {
    chipCount = items.length;
    chips.hidden = !items.length;
    chips.replaceChildren(
      ...items.map((item) => {
        const chip = element("span", "chip " + item.kind, item.label);
        chip.title = item.detail;
        const remove = element("button", "chip-remove", "×");
        remove.type = "button";
        remove.dataset.remove = item.id;
        remove.setAttribute("aria-label", "Remove " + item.label);
        chip.appendChild(remove);
        return chip;
      }),
    );
  }

  function addChunk(kind, text) {
    if (kind === "user") {
      addUserChunk(text);
      return;
    }
    if (!current || current.kind !== kind) {
      if (kind === "thought") {
        const details = element("details", "thought");
        details.appendChild(element("summary", "", "Thinking"));
        const body = element("div", "markdown");
        details.appendChild(body);
        append(details);
        current = { kind, body, text: "" };
      } else {
        const body = element("div", "message assistant markdown");
        append(body);
        current = { kind, body, text: "" };
      }
    }
    current.text += text;
    dirty.add(current);
    scheduleRender();
  }

  /** A replayed user message; consecutive chunks join into one bubble. */
  function addUserChunk(text) {
    if (current && current.kind === "user") {
      current.text += text;
      current.body.textContent = current.text;
      return;
    }
    addUser(text);
    current = { kind: "user", body: log.lastElementChild, text };
  }

  function scheduleRender() {
    if (renderQueued) {
      return;
    }
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      const follow = atBottom();
      for (const block of dirty) {
        block.body.innerHTML = links.linkify(renderMarkdown(block.text));
      }
      dirty.clear();
      if (follow) {
        log.scrollTop = log.scrollHeight;
      }
    });
  }

  const STATUS_LABEL = {
    pending: "Waiting",
    in_progress: "Running",
    completed: "Done",
    failed: "Failed",
  };

  function updateTool(update) {
    let tool = tools.get(update.id);
    if (!tool) {
      const details = element("details", "tool");
      const summary = element("summary");
      const status = element("span", "status");
      const title = element("span", "title");
      summary.append(status, title);
      const files = element("ul", "files");
      const output = element("pre", "output");
      details.append(summary, files, output);
      tool = { details, status, title, files, output };
      tools.set(update.id, tool);
      current = null;
      append(details);
    }
    if (update.title) {
      tool.title.textContent = update.title;
    }
    if (update.status) {
      tool.status.textContent = STATUS_LABEL[update.status] || update.status;
      tool.details.dataset.status = update.status;
    }
    if (update.files) {
      tool.files.replaceChildren(
        ...update.files.map((file) => {
          const item = element("li");
          const link = element("a", "file-link", file);
          link.href = "#";
          link.dataset.path = file;
          item.appendChild(link);
          return item;
        }),
      );
    }
    if (update.output !== undefined) {
      tool.output.innerHTML = links.linkify(escapeHtml(update.output));
    }
  }

  const STOP_NOTE = {
    cancelled: "Stopped.",
    max_tokens: "The reply reached the length limit.",
    max_turn_requests: "Crumb reached its step limit for this turn.",
    refusal: "The model declined to answer.",
  };

  function endTurn(reason) {
    current = null;
    const note = STOP_NOTE[reason];
    if (note) {
      append(element("div", "notice info", note));
    }
  }

  function notice(level, text) {
    current = null;
    append(element("div", "notice " + level, text));
  }

  function setBusy(value) {
    busy = value;
    send.disabled = value;
    stop.hidden = !value;
  }

  function reset() {
    current = null;
    tools.clear();
    dirty.clear();
    log.replaceChildren();
    welcome();
  }

  // Shared with approvals.js, which draws approval cards and diff links.
  window.crumbChat = {
    vscode,
    element,
    input,
    addBlock(node) {
      current = null;
      append(node);
    },
    toolBlock(id) {
      return tools.get(id)?.details;
    },
  };

  // ---- Wiring -----------------------------------------------------------------

  function submit() {
    const text = input.value;
    if (busy || (!text.trim() && !chipCount)) {
      return;
    }
    input.value = "";
    vscode.postMessage({ type: "prompt", text });
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submit();
    } else if (event.key === "Escape" && busy) {
      event.preventDefault();
      vscode.postMessage({ type: "cancel" });
    }
  });
  stop.addEventListener("click", () => vscode.postMessage({ type: "cancel" }));

  // Typing `@` at the start of a word opens the extension's picker.
  input.addEventListener("input", (event) => {
    if (event.inputType !== "insertText" || event.data !== "@") {
      return;
    }
    const at = input.selectionStart - 1;
    if (at === 0 || /\s/.test(input.value[at - 1])) {
      atPosition = at;
      vscode.postMessage({ type: "pickContext" });
    }
  });
  chips.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-remove]");
    if (button) {
      vscode.postMessage({ type: "removeContext", id: button.dataset.remove });
    }
  });
  log.addEventListener("click", (event) => {
    const link = event.target.closest("a.file-link");
    if (!link) {
      return;
    }
    event.preventDefault();
    vscode.postMessage({
      type: "openFile",
      path: link.dataset.path,
      line: link.dataset.line,
      col: link.dataset.col,
      endLine: link.dataset.endLine,
    });
  });

  /** Drops the `@` that opened the picker once something was attached. */
  function contextPicked(picked) {
    if (picked && atPosition >= 0 && input.value[atPosition] === "@") {
      input.value = input.value.slice(0, atPosition) + input.value.slice(atPosition + 1);
      input.setSelectionRange(atPosition, atPosition);
    }
    atPosition = -1;
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    switch (message.type) {
      case "user":
        addUser(message.text, message.attachments);
        break;
      case "context":
        setChips(message.items);
        break;
      case "contextPicked":
        contextPicked(message.picked);
        break;
      case "focusInput":
        input.focus();
        break;
      case "chunk":
        addChunk(message.kind, message.text);
        break;
      case "tool":
        updateTool(message);
        break;
      case "turnEnd":
        endTurn(message.stopReason);
        break;
      case "notice":
        notice(message.level, message.text);
        break;
      case "busy":
        setBusy(message.busy);
        break;
      case "reset":
        reset();
        break;
    }
  });

  welcome();
  input.focus();
  // After every script has run, so none of them misses a message.
  document.addEventListener("DOMContentLoaded", () => vscode.postMessage({ type: "ready" }));
})();
