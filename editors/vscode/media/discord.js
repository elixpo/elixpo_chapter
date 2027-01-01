// The Discord draft card. Names and draft text come from Discord and are
// only ever set as textContent or a textarea's value.
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();
  const root = document.getElementById("card");

  /** The draft on show, its buttons, and whether a decision is under way. */
  let state = null;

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

  function button(label, secondary, onClick) {
    const node = element("button", secondary ? "secondary" : "", label);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
  }

  function render(message) {
    const draft = message.draft;
    const card = element("div", "draft");
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", "Discord reply to " + draft.author);

    const head = element("div", "draft-head");
    head.appendChild(element("span", "draft-title", "Reply to " + draft.author));
    head.appendChild(element("span", "draft-where", draft.server + " › #" + draft.channel));
    card.appendChild(head);

    const meta = element("div", "draft-meta");
    if (message.expires) {
      meta.appendChild(element("span", "", message.expires));
    }
    if (draft.link) {
      meta.appendChild(
        Object.assign(
          button("Open the message in Discord", false, () => vscode.postMessage({ type: "openLink", id: draft.id })),
          { className: "link" },
        ),
      );
    }
    card.appendChild(meta);

    const body = element("div");
    const actions = element("div", "draft-actions");
    card.appendChild(body);
    card.appendChild(actions);
    const hint = element("div", "draft-hint");
    card.appendChild(hint);

    state = { id: draft.id, text: draft.text, card, body, actions, hint, maxChars: message.maxChars, busy: false };
    if (message.editing) {
      showEditor(draft.text);
    } else {
      showText();
    }
    root.replaceChildren(card);
  }

  function showText() {
    const text = element("pre", "draft-text", state.text);
    state.body.replaceChildren(text);
    state.actions.replaceChildren(
      button("Approve", false, () => decide({ type: "approve", id: state.id })),
      button("Edit", true, () => showEditor(state.text)),
      button("Reject", true, () => vscode.postMessage({ type: "reject", id: state.id })),
    );
    state.hint.textContent = "Approve posts this reply as your bot, without pinging anyone.";
    syncBusy();
  }

  function showEditor(initial) {
    const editor = element("textarea", "draft-editor");
    editor.value = initial;
    editor.setAttribute("aria-label", "Reply text");
    const count = element("div", "draft-count");
    const post = button("Post edited reply", false, () => {
      decide({ type: "edit", id: state.id, text: editor.value });
    });
    function update() {
      const length = editor.value.length;
      count.textContent = length + " / " + state.maxChars;
      count.classList.toggle("over", length > state.maxChars);
      post.dataset.invalid = String(length > state.maxChars || !editor.value.trim());
      syncBusy();
    }
    editor.addEventListener("input", update);
    state.body.replaceChildren(editor, count);
    state.actions.replaceChildren(post, button("Cancel", true, showText));
    state.hint.textContent = "Your edited text is posted in place of the draft, without pinging anyone.";
    update();
    editor.focus();
  }

  function decide(message) {
    if (state.busy) {
      return;
    }
    vscode.postMessage(message);
  }

  function syncBusy() {
    for (const node of state.actions.querySelectorAll("button")) {
      node.disabled = state.busy || node.dataset.invalid === "true";
    }
  }

  function settle(message) {
    if (!state) {
      return;
    }
    let outcome = state.card.querySelector(".draft-outcome");
    if (!outcome) {
      outcome = element("div", "draft-outcome");
      state.card.appendChild(outcome);
    }
    outcome.textContent = message.text;
    outcome.classList.toggle("failed", message.failed);
    if (!message.failed) {
      state.actions.remove();
      state.hint.remove();
      state.card.dataset.state = "done";
      const editor = state.body.querySelector("textarea");
      if (editor) {
        editor.readOnly = true;
      }
    }
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    switch (message.type) {
      case "draft":
        render(message);
        break;
      case "busy":
        if (state) {
          state.busy = message.busy;
          syncBusy();
        }
        break;
      case "outcome":
        settle(message);
        break;
    }
  });

  vscode.postMessage({ type: "ready" });
})();
