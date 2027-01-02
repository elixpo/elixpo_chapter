"use strict";

// The bar above a chat: back to the start screen, and the chat's name.
(() => {
  const bar = document.getElementById("chatHeader");
  const name = document.getElementById("chatName");
  const lines = document.getElementById("chatLines");
  let totals = { added: 0, removed: 0 };

  /** 60400 reads as "60k", 1250 as "1.3k". */
  const short = (count) =>
    count >= 10000 ? `${Math.round(count / 1000)}k` : count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);

  const drawLines = () => {
    const plus = document.createElement("span");
    plus.className = "plus";
    plus.textContent = `+${short(totals.added)}`;
    const minus = document.createElement("span");
    minus.className = "minus";
    minus.textContent = `\u2212${short(totals.removed)}`;
    lines.replaceChildren(plus, minus);
    lines.hidden = totals.added + totals.removed === 0;
  };

  window.addEventListener("crumb-lines", (event) => {
    totals = {
      added: Math.max(0, totals.added + event.detail.added),
      removed: Math.max(0, totals.removed + event.detail.removed),
    };
    drawLines();
  });

  const show = (text) => {
    name.textContent = text;
    bar.hidden = false;
  };

  const pin = document.getElementById("chatPin");
  const showPinned = (pinned) => {
    pin.classList.toggle("on", pinned);
    pin.setAttribute("aria-pressed", String(pinned));
    pin.title = pinned ? "Unpin chat" : "Pin chat";
    pin.setAttribute("aria-label", pin.title);
  };
  pin.addEventListener("click", () => window.crumbPost({ type: "pinChat" }));

  document.getElementById("back").addEventListener("click", () => window.crumbPost({ type: "back" }));
  name.addEventListener("click", () => window.crumbPost({ type: "renameChat", title: name.textContent }));

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message.type === "reset") {
      bar.hidden = true;
      totals = { added: 0, removed: 0 };
      drawLines();
    } else if (message.type === "pinned") {
      showPinned(message.pinned === true);
    } else if (message.type === "title") {
      show(message.text);
    } else if (message.type === "user" && bar.hidden) {
      show(message.text.trim().split("\n")[0].slice(0, 80) || "New chat");
    }
  });
})();
