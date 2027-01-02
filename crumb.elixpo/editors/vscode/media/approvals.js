// Approval cards and diff links in the Crumb chat. Loaded after chat.js,
// which shares its helpers as window.crumbChat. Agent text is only ever
// set as textContent.
(function () {
  "use strict";

  const chat = window.crumbChat;
  if (!chat) {
    return;
  }
  const { vscode, element, input } = chat;

  /** Waiting and answered cards by approval id. */
  const cards = new Map();
  /** The "View diff" row under each finished edit, by tool call id. */
  const diffRows = new Map();

  /** The terminal's keys for each kind of choice. */
  const KEYS = { y: "allow_once", a: "allow_always", n: "reject_once" };
  const KEY_HINT = { allow_once: "y allow once", allow_always: "a always", reject_once: "n/Esc deny" };

  function addCard(message) {
    const card = element("div", "approval");
    card.tabIndex = 0;
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", "Crumb asks to run " + message.title);

    const head = element("div", "approval-head");
    head.appendChild(element("span", "approval-title", message.title));
    if (message.kind) {
      head.appendChild(element("span", "approval-kind", message.kind));
    }
    card.appendChild(head);

    if (message.command) {
      card.appendChild(element("pre", "approval-command", message.command));
    }
    const reviews = [];
    if (message.files.length) {
      const list = element("ul", "approval-files");
      for (const file of message.files) {
        const item = element("li");
        item.appendChild(element("span", "approval-path", file.path));
        if (typeof file.diff === "number") {
          const review = element("button", "link", "Review diff");
          review.type = "button";
          review.addEventListener("click", () => {
            vscode.postMessage({ type: "reviewDiff", id: message.id, index: file.diff });
          });
          reviews.push(review);
          item.appendChild(review);
        }
        list.appendChild(item);
      }
      card.appendChild(list);
    }
    if (message.input) {
      card.appendChild(element("pre", "approval-command", message.input));
    }

    const actions = element("div", "approval-actions");
    const byKind = {};
    for (const option of message.options) {
      const secondary = option.kind.startsWith("reject") ? "secondary" : "";
      const button = element("button", secondary, option.label);
      button.type = "button";
      button.addEventListener("click", () => choose(message.id, option.optionId));
      byKind[option.kind] = option.optionId;
      actions.appendChild(button);
    }
    card.appendChild(actions);

    const hints = message.options.map((option) => KEY_HINT[option.kind]).filter(Boolean);
    if (byKind.allow_always) {
      hints.push("Always allow is saved for this project");
    }
    if (hints.length) {
      card.appendChild(element("div", "approval-hint", hints.join(" · ")));
    }

    card.addEventListener("keydown", (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) {
        return;
      }
      const kind = event.key === "Escape" ? "reject_once" : KEYS[event.key.toLowerCase()];
      const optionId = kind && byKind[kind];
      if (optionId) {
        event.preventDefault();
        choose(message.id, optionId);
      }
    });

    cards.set(message.id, { card, actions, reviews });
    // The card never takes focus by itself, so a key meant for the message
    // box cannot answer it. Click a button, or focus the card for the keys.
    chat.addBlock(card);
  }

  function choose(id, optionId) {
    const entry = cards.get(id);
    if (!entry || entry.answered) {
      return;
    }
    entry.answered = true;
    for (const button of entry.actions.querySelectorAll("button")) {
      button.disabled = true;
    }
    vscode.postMessage({ type: "approve", id, optionId });
  }

  function resolveCard(message) {
    const entry = cards.get(message.id);
    if (!entry) {
      return;
    }
    entry.answered = true;
    const hadFocus = entry.card.contains(document.activeElement);
    entry.actions.remove();
    entry.card.querySelector(".approval-hint")?.remove();
    for (const review of entry.reviews) {
      review.remove();
    }
    entry.card.dataset.state = /denied|expired/i.test(message.outcome) ? "denied" : "allowed";
    entry.card.appendChild(element("div", "approval-outcome", message.outcome));
    if (hadFocus) {
      input.focus();
    }
  }

  function showToolDiffs(message) {
    const block = chat.toolBlock(message.id);
    if (!block) {
      return;
    }
    let row = diffRows.get(message.id);
    if (!row) {
      row = element("div", "diff-links");
      block.after(row);
      diffRows.set(message.id, row);
    }
    row.replaceChildren(
      ...message.files.map((file, index) => {
        const link = element("button", "secondary diff-button");
        link.append(window.crumbIcon("edit"), element("span", "", "Open diff"), element("span", "diff-file", file));
        link.type = "button";
        link.title = "Open the changes to " + file + " in the diff editor";
        link.addEventListener("click", () => {
          vscode.postMessage({ type: "viewDiff", toolId: message.id, index });
        });
        return link;
      }),
    );
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    switch (message.type) {
      case "approval":
        addCard(message);
        break;
      case "approvalResolved":
        resolveCard(message);
        break;
      case "toolDiffs":
        showToolDiffs(message);
        break;
      case "reset":
        cards.clear();
        diffRows.clear();
        break;
    }
  });
})();
