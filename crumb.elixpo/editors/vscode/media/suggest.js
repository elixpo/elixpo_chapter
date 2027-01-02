// The suggestion popup above the message box, shared by the `/` command menu
// (commands.js) and the `@` file list (mentions.js): one row per item with an
// icon, a name and a muted detail; Up/Down/PageUp/PageDown move, Enter or
// Tab picks, Esc closes. Row text is only ever set with textContent.
//
// Keys are read in the capture phase on the form, so they are seen before the
// message box's own Enter handler. They are taken only while the popup is
// open; with it closed, Enter, Tab and Esc keep their usual jobs.
(function (root) {
  "use strict";

  /** Rows a PageUp or PageDown moves. */
  const PAGE = 10;

  /**
   * The selected row after `key` in a list of `count` rows, or null when the
   * key is not a move. Up and Down wrap around; PageUp and PageDown stop at
   * the ends.
   */
  function keyMove(key, index, count, page = PAGE) {
    if (count <= 0) {
      return null;
    }
    const at = Math.min(Math.max(0, index), count - 1);
    switch (key) {
      case "ArrowDown":
        return (at + 1) % count;
      case "ArrowUp":
        return (at - 1 + count) % count;
      case "PageDown":
        return Math.min(count - 1, at + page);
      case "PageUp":
        return Math.max(0, at - page);
      default:
        return null;
    }
  }

  /**
   * The `@` mention the caret is in: where its `@` is and the text typed
   * after it, or null. The `@` must start a word, so `me@host` is not one.
   */
  function mentionQuery(value, caret) {
    const text = String(value);
    let at = Math.min(caret, text.length) - 1;
    while (at >= 0 && text[at] !== "@" && !/\s/.test(text[at])) {
      at--;
    }
    if (at < 0 || text[at] !== "@" || (at > 0 && !/\s/.test(text[at - 1]))) {
      return null;
    }
    return { start: at, query: text.slice(at + 1, caret) };
  }

  /**
   * Numbers requests so only the answer to the newest one is shown; an
   * answer to an older request, or after `cancel`, is dropped.
   */
  function requestTracker() {
    let latest = 0;
    let live = 0;
    return {
      next() {
        latest += 1;
        live = latest;
        return live;
      },
      accepts(id) {
        return live !== 0 && id === live;
      },
      cancel() {
        live = 0;
      },
    };
  }

  /**
   * A popup list above the message box. `onPick(row)` runs for the chosen
   * row; `onClose()` whenever the popup closes. Rows are
   * `{ icon, name, detail, className }`.
   */
  function createPopup({ id, label, heading, form, input, onPick, onClose }) {
    const menu = document.createElement("ul");
    menu.className = "suggest-menu";
    menu.id = id;
    menu.hidden = true;
    menu.dataset.heading = heading;
    menu.setAttribute("role", "listbox");
    menu.setAttribute("aria-label", label);
    form.appendChild(menu);
    let rows = [];
    let selected = 0;

    function select(index) {
      selected = index;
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

    function show(list, keep) {
      rows = list;
      if (!rows.length) {
        close();
        return;
      }
      selected = Math.min(Math.max(0, keep ?? 0), rows.length - 1);
      menu.replaceChildren(
        ...rows.map((row, index) => {
          const item = document.createElement("li");
          item.id = `${id}-item-${index}`;
          item.className = "suggest-item" + (row.className ? " " + row.className : "");
          item.setAttribute("role", "option");
          item.dataset.index = String(index);
          const name = document.createElement("span");
          name.className = "suggest-name";
          name.textContent = row.name;
          item.append(window.crumbIcon(row.icon || "code"), name);
          if (row.detail) {
            const detail = document.createElement("span");
            detail.className = "suggest-detail";
            detail.textContent = row.detail;
            item.appendChild(detail);
          }
          return item;
        }),
      );
      menu.hidden = false;
      input.setAttribute("aria-controls", id);
      input.setAttribute("aria-expanded", "true");
      select(selected);
    }

    function close() {
      if (!menu.hidden) {
        menu.hidden = true;
        menu.replaceChildren();
        input.removeAttribute("aria-activedescendant");
        input.setAttribute("aria-expanded", "false");
        rows = [];
        onClose?.();
      }
    }

    function pick(index) {
      const row = rows[index];
      if (row) {
        onPick(row);
      }
    }

    root.crumbPopups.push(() => {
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
        const next = keyMove(event.key, selected, rows.length);
        if (next !== null) {
          select(next);
        } else if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
          pick(selected);
        } else {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
      },
      true,
    );
    input.addEventListener("blur", close);
    // Keep the focus in the message box while a row is clicked.
    menu.addEventListener("mousedown", (event) => event.preventDefault());
    menu.addEventListener("mousemove", (event) => {
      const item = event.target.closest(".suggest-item");
      if (item && Number(item.dataset.index) !== selected) {
        select(Number(item.dataset.index));
      }
    });
    menu.addEventListener("click", (event) => {
      const item = event.target.closest(".suggest-item");
      if (item) {
        pick(Number(item.dataset.index));
      }
    });

    return { show, close, isOpen: () => !menu.hidden, selected: () => rows[selected], element: menu };
  }

  const api = { keyMove, mentionQuery, requestTracker, createPopup, PAGE };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
    return;
  }
  root.crumbSuggest = api;
})(typeof window !== "undefined" ? window : globalThis);
