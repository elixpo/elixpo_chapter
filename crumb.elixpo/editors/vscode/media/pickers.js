// The mode, model and effort pickers in the composer footer. Names and
// values come from the agent, so they are only ever set as text.
(function () {
  "use strict";

  const container = document.getElementById("pickers");
  const input = document.getElementById("input");
  let hasMode = false;

  /** chat.js owns the VS Code API; it is ready by the time the user acts. */
  function post(message) {
    if (typeof window.crumbPost === "function") {
      window.crumbPost(message);
    }
  }

  function picker(view) {
    const select = document.createElement("select");
    select.className = "picker";
    select.title = view.name;
    select.setAttribute("aria-label", view.name);
    let group = null;
    for (const choice of view.choices) {
      const option = new Option(choice.name, choice.value);
      if (choice.description) {
        option.title = choice.description;
      }
      if (choice.group) {
        if (!group || group.label !== choice.group) {
          group = document.createElement("optgroup");
          group.label = choice.group;
          select.appendChild(group);
        }
        group.appendChild(option);
      } else {
        group = null;
        select.appendChild(option);
      }
    }
    select.value = view.value;
    select.addEventListener("change", () => {
      post({ type: "pick", id: view.id, value: select.value });
    });
    return select;
  }

  function render(views) {
    container.replaceChildren(...views.map(picker));
    container.hidden = views.length === 0;
    hasMode = views.some((view) => view.isMode);
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message && message.type === "pickers" && Array.isArray(message.pickers)) {
      render(message.pickers);
    }
  });

  // Shift+Tab in the message box cycles the mode, as in Crumb's terminal.
  // Tab still moves focus on; without modes, Shift+Tab keeps its usual job.
  input.addEventListener("keydown", (event) => {
    if (event.key === "Tab" && event.shiftKey && hasMode && !event.isComposing) {
      event.preventDefault();
      post({ type: "cycleMode" });
    }
  });
})();
