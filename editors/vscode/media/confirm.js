// Crumb's own dialog for loosening what it may do without asking.
(function () {
  "use strict";

  let modal = null;
  let opener = null;

  function node(tag, className, text) {
    const created = document.createElement(tag);
    created.className = className;
    if (text !== undefined) {
      created.textContent = text;
    }
    return created;
  }

  function answer(allow) {
    if (!modal) {
      return;
    }
    modal.remove();
    modal = null;
    opener?.focus();
    window.crumbPost({ type: "confirmed", allow });
  }

  function show({ title, body, points, action, danger }) {
    modal?.remove();
    opener = document.activeElement;
    modal = node("div", "preview-modal");
    const panel = node("div", danger ? "confirm-panel danger" : "confirm-panel");
    panel.setAttribute("role", "alertdialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", title);
    const head = node("div", "confirm-title");
    head.append(window.crumbIcon(danger ? "unlock" : "bolt"), node("span", "", title));
    const list = node("ul", "");
    list.append(...points.map((point) => node("li", "", point)));
    const cancel = node("button", "", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => answer(false));
    const go = node("button", "go", action);
    go.type = "button";
    go.addEventListener("click", () => answer(true));
    const actions = node("div", "confirm-actions");
    actions.append(cancel, go);
    panel.append(head, node("p", "", body), list, actions);
    panel.addEventListener("keydown", (event) => {
      if (event.key === "Tab") {
        event.preventDefault();
        (document.activeElement === cancel ? go : cancel).focus();
      }
    });
    modal.appendChild(panel);
    modal.addEventListener("click", (event) => {
      if (event.target === modal) {
        answer(false);
      }
    });
    document.body.appendChild(modal);
    // A stray Enter must not loosen anything.
    cancel.focus();
  }

  window.crumbPopups.push(() => {
    const open = !!modal;
    answer(false);
    return open;
  });

  window.addEventListener("message", (event) => {
    if (event.data.type === "confirm") {
      show(event.data);
    }
  });
})();
