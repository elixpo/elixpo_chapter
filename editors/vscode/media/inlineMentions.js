// `@file` mentions shown in colour, in the message box and in sent messages.
// The box is a plain textarea, so a copy of its text sits behind it with each
// mention wrapped in a tinted mark; the textarea's own text stays on top.
(function (root) {
  "use strict";

  /** A mention: `@` at the start of a word, then a path with a dot or slash in it. */
  const MENTION = /(^|\s)(@[^\s@]*[./][^\s@]*[^\s@.,;:!?)])/g;

  /** `text` split into plain and mention parts, in order. */
  function mentionParts(text) {
    const parts = [];
    let at = 0;
    for (const match of String(text).matchAll(MENTION)) {
      const start = match.index + match[1].length;
      if (start > at) {
        parts.push({ text: text.slice(at, start), mention: false });
      }
      parts.push({ text: match[2], mention: true });
      at = start + match[2].length;
    }
    if (at < text.length) {
      parts.push({ text: text.slice(at), mention: false });
    }
    return parts;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { mentionParts };
    return;
  }

  /** Fills `node` with `text`, mentions in their own colour. */
  function fill(node, text) {
    node.replaceChildren(
      ...mentionParts(text).map((part) => {
        if (!part.mention) {
          return document.createTextNode(part.text);
        }
        const mark = document.createElement("span");
        mark.className = "mention";
        mark.textContent = part.text;
        return mark;
      }),
    );
  }

  root.crumbMentionText = fill;
  root.crumbMentionParts = mentionParts;

  const input = document.getElementById("input");
  if (!input) {
    return;
  }
  const mirror = document.createElement("div");
  mirror.className = "input-mirror";
  mirror.setAttribute("aria-hidden", "true");
  input.before(mirror);
  const COPIED = [
    "fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "tabSize",
    "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
  ];

  function sync() {
    const style = getComputedStyle(input);
    for (const name of COPIED) {
      mirror.style[name] = style[name];
    }
    mirror.style.top = input.offsetTop + "px";
    mirror.style.left = input.offsetLeft + "px";
    mirror.style.width = input.offsetWidth + "px";
    mirror.style.height = input.offsetHeight + "px";
    // A trailing newline needs a character after it to take up a line.
    fill(mirror, input.value + "\u200b");
    mirror.scrollTop = input.scrollTop;
    input.classList.toggle("has-mentions", mirror.querySelector(".mention") !== null);
  }

  input.addEventListener("input", sync);
  input.addEventListener("scroll", () => {
    mirror.scrollTop = input.scrollTop;
  });
  new ResizeObserver(sync).observe(input);
  root.crumbSyncMentions = sync;
})(typeof window !== "undefined" ? window : globalThis);
