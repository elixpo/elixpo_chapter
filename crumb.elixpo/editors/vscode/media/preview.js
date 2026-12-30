// Image attachments: a chip with a thumbnail that opens a larger view.
(function () {
  "use strict";

  const icon = window.crumbIcon;
  let modal = null;
  let opener = null;

  function node(tag, className, text) {
    const created = document.createElement(tag);
    created.className = className || "";
    if (text !== undefined) {
      created.textContent = text;
    }
    return created;
  }

  function control(name, label, run) {
    const button = node("button", "icon");
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.appendChild(icon(name));
    button.addEventListener("click", run);
    return button;
  }

  function close() {
    modal?.remove();
    modal = null;
    opener?.focus();
  }

  function show(label, src) {
    close();
    opener = document.activeElement;
    modal = node("div", "preview-modal");
    const panel = node("div", "preview-panel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", label);
    const head = node("div", "preview-head");
    const expand = control("maximize", "Toggle full size", () => {
      expand.setAttribute("aria-pressed", String(modal.classList.toggle("full")));
    });
    const shut = control("close", "Close (Esc)", close);
    head.append(
      icon("file"),
      node("span", "preview-name", label),
      control("external", "Open in editor", () => {
        window.crumbPost({ type: "openImage", src });
        close();
      }),
      expand,
      shut,
    );
    const image = node("img");
    image.src = src;
    image.alt = label;
    const body = node("div", "preview-body");
    body.appendChild(image);
    panel.append(head, body);
    modal.appendChild(panel);
    modal.addEventListener("click", (event) => {
      if (event.target === modal) {
        close();
      }
    });
    document.body.appendChild(modal);
    shut.focus();
  }

  window.crumbPopups.push(() => {
    if (!modal) {
      return false;
    }
    close();
    return true;
  });

  window.crumbImageChip = (label, src) => {
    const chip = node("span", "chip image");
    const view = node("button", "chip-view");
    view.type = "button";
    view.setAttribute("aria-label", "Preview " + label);
    const thumb = node("img");
    thumb.src = src;
    thumb.alt = "";
    view.append(thumb, node("span", "", label));
    view.addEventListener("click", () => show(label, src));
    chip.appendChild(view);
    return chip;
  };
})();
