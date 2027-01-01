// The slim banner shown after a session came back from a crash or after
// `crumb acp` restarted. Its buttons post to the extension; nothing is sent
// to Crumb until the user clicks Continue or types a message.
(function (root) {
  "use strict";

  /**
   * Builds the banner: `text`, then Continue and New chat, and a close
   * button. Continue sends the continue prompt only when a turn was cut off
   * (`interrupted`); otherwise it puts the cursor in the message box.
   */
  function bannerNode(document, message, post) {
    const node = document.createElement("div");
    node.className = "recovered";
    node.setAttribute("role", "status");
    const text = document.createElement("span");
    text.className = "recovered-text";
    text.textContent = message.text;
    node.append(text);
    const button = (className, label, action, title) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = className;
      item.textContent = label;
      if (title) {
        item.title = title;
      }
      item.addEventListener("click", () => post({ type: "recovery", action }));
      node.append(item);
      return item;
    };
    button(
      "recovered-action",
      "Continue",
      "continue",
      message.interrupted ? "Ask Crumb to check what was done and carry on" : "Keep working in this session",
    );
    button("recovered-action", "New chat", "new");
    const close = button("recovered-close", "×", "dismiss", "Dismiss");
    close.setAttribute("aria-label", "Dismiss");
    return node;
  }

  const api = { bannerNode };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.crumbRecovery = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
