// Esc closes whatever is open; Shift+Esc hands focus back to the editor.
(function () {
  "use strict";

  /** Each closes its popup and says whether it had one open. */
  const popups = (window.crumbPopups = []);

  // Captured first, so Esc closes a popup without also stopping the turn.
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || event.isComposing) {
        return;
      }
      const handled = event.shiftKey || popups.map((close) => close()).includes(true);
      if (!handled) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.shiftKey) {
        window.crumbPost({ type: "leave" });
      }
    },
    true,
  );
})();
