"use strict";

// The bar above a chat: back to the start screen, and the chat's name.
(() => {
  const bar = document.getElementById("chatHeader");
  const name = document.getElementById("chatName");

  const show = (text) => {
    name.textContent = text;
    bar.hidden = false;
  };

  document.getElementById("back").addEventListener("click", () => window.crumbPost({ type: "back" }));
  name.addEventListener("click", () => window.crumbPost({ type: "renameChat", title: name.textContent }));

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message.type === "reset") {
      bar.hidden = true;
    } else if (message.type === "title") {
      show(message.text);
    } else if (message.type === "user" && bar.hidden) {
      show(message.text.trim().split("\n")[0].slice(0, 80) || "New chat");
    }
  });
})();
