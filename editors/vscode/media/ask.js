// The card for Crumb's `ask_user` questions: radios or checkboxes, one tab per question.
(function () {
  "use strict";

  let card = null;
  let askId = 0;
  let tabs = [];
  let current = 0;

  function node(tag, className, text) {
    const created = document.createElement(tag);
    created.className = className;
    if (text !== undefined) {
      created.textContent = text;
    }
    return created;
  }

  function button(className, text, onClick) {
    const created = node("button", className, text);
    created.type = "button";
    created.addEventListener("click", onClick);
    return created;
  }

  function close() {
    card?.remove();
    card = null;
  }

  function reply(answers) {
    close();
    window.crumbPost({ type: "answered", askId, answers });
    document.getElementById("input").focus();
  }

  /** One tab's answer, or null while it has none. */
  function answerOf(tab) {
    const typed = tab.typed.trim();
    if (!tab.options.length) {
      return typed ? { text: typed } : null;
    }
    const selected = [...tab.picked].filter((index) => index < tab.options.length).map((index) => tab.options[index].label);
    const other = tab.picked.has(tab.options.length) ? typed : "";
    if (!selected.length && !other) {
      return null;
    }
    return other ? { selected, text: other } : { selected };
  }

  function next() {
    if (!answerOf(tabs[current])) {
      return;
    }
    for (let offset = 1; offset < tabs.length; offset++) {
      const index = (current + offset) % tabs.length;
      if (!answerOf(tabs[index])) {
        current = index;
        render();
        return;
      }
    }
    reply(tabs.map(answerOf));
  }

  /** The footer button and tab ticks follow what is filled in. */
  function refresh() {
    const open = tabs.filter((tab) => !answerOf(tab)).length;
    const go = card.querySelector(".ask-go");
    go.disabled = !answerOf(tabs[current]);
    go.textContent = open > (answerOf(tabs[current]) ? 0 : 1) ? "Next" : "Submit";
    card.querySelectorAll(".ask-tab").forEach((tab, index) => tab.classList.toggle("done", !!answerOf(tabs[index])));
  }

  function field(tab, placeholder) {
    const input = node("input", "ask-text");
    input.type = "text";
    input.value = tab.typed;
    input.placeholder = tab.placeholder ? `${tab.placeholder}  (Tab)` : placeholder;
    input.setAttribute("aria-label", placeholder);
    input.addEventListener("input", () => {
      tab.typed = input.value;
      refresh();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Tab" && !event.shiftKey && !input.value && tab.placeholder) {
        event.preventDefault();
        input.value = tab.placeholder;
        input.dispatchEvent(new Event("input"));
      }
    });
    return input;
  }

  function choice(tab, index, label, description, recommended) {
    const row = node("label", "ask-option");
    const mark = node("input", "");
    mark.type = tab.kind === "multiple" ? "checkbox" : "radio";
    mark.name = `ask-${askId}-${current}`;
    mark.checked = tab.picked.has(index);
    mark.addEventListener("change", () => {
      if (tab.kind !== "multiple") {
        tab.picked.clear();
      }
      if (mark.checked) {
        tab.picked.add(index);
      } else {
        tab.picked.delete(index);
      }
      refresh();
    });
    const words = node("span", "ask-words");
    const name = node("span", "ask-label", label);
    if (recommended) {
      name.appendChild(node("span", "ask-badge", "Recommended"));
    }
    words.appendChild(name);
    if (description) {
      words.appendChild(node("span", "ask-detail", description));
    }
    row.append(mark, words);
    return row;
  }

  function render() {
    const tab = tabs[current];
    const parts = [node("div", "ask-title", "Crumb asks")];
    if (tabs.length > 1) {
      const bar = node("div", "ask-tabs");
      bar.setAttribute("role", "tablist");
      tabs.forEach((each, index) => {
        const open = button("ask-tab", each.header || `Question ${index + 1}`, () => {
          current = index;
          render();
        });
        open.setAttribute("role", "tab");
        open.setAttribute("aria-selected", String(index === current));
        bar.appendChild(open);
      });
      parts.push(bar);
    }
    parts.push(node("div", "ask-prompt", tab.prompt));
    const body = node("div", "ask-body");
    if (!tab.options.length) {
      body.appendChild(field(tab, "Type your answer"));
    } else {
      tab.options.forEach((option, index) => {
        body.appendChild(choice(tab, index, option.label, option.description, option.recommended));
      });
      if (tab.allowOther) {
        const other = choice(tab, tab.options.length, "Other", "", false);
        const input = field(tab, "Type your own answer");
        input.addEventListener("input", () => {
          const mark = other.querySelector("input");
          if (!mark.checked) {
            mark.click();
          }
        });
        body.append(other, input);
      }
    }
    const actions = node("div", "ask-actions");
    actions.append(
      button("ask-skip", "Skip", () => reply(null)),
      button("ask-go", "Submit", next),
    );
    parts.push(body, actions);
    card.replaceChildren(...parts);
    refresh();
    (body.querySelector("input:checked") || body.querySelector("input"))?.focus();
  }

  function show(message) {
    close();
    askId = message.askId;
    current = 0;
    tabs = message.tabs.map((tab) => {
      const options = tab.kind === "text" ? [] : tab.options;
      const recommended = options.flatMap((option, index) => (option.recommended ? [index] : []));
      return {
        ...tab,
        options,
        typed: "",
        picked: new Set(tab.kind === "multiple" ? recommended : recommended.slice(0, 1)),
      };
    });
    card = node("div", "ask-card");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", "Crumb asks");
    card.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        reply(null);
      } else if (event.key === "Enter" && event.target.tagName === "INPUT" && !event.isComposing) {
        event.preventDefault();
        next();
      }
    });
    document.getElementById("composer").before(card);
    render();
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message.type === "ask") {
      show(message);
    } else if (message.type === "reset" || (message.type === "askClose" && message.askId === askId)) {
      close();
    }
  });
})();
