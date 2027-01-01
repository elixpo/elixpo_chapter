// A small local syntax highlighter for code blocks. It reads a block's text
// and writes back escaped text wrapped in spans, so no markup survives.
(function () {
  "use strict";

  const KEYWORDS = new Set(
    (
      "abstract as async await bool break case catch class const continue crate def default defer del do done elif else enum " +
      "except export extends false fi final finally fn for from func function go if impl implements import in int interface " +
      "is lambda let loop match mod mut new nil none not null of or package pass pub raise ref return self static struct " +
      "super switch then this throw trait true try type typeof undefined use var void where while with yield None True False Self"
    ).split(" "),
  );
  const HASH_COMMENTS = /^(sh|bash|zsh|shell|console|py|python|toml|yaml|yml|rb|ruby|make|dockerfile|ps1|powershell)$/i;

  function escape(text) {
    return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  function highlight(code, language) {
    const comment = HASH_COMMENTS.test(language || "") ? "#[^\\n]*" : "\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/";
    const token = new RegExp(
      `(${comment})|("(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\`)|\\b(\\d[\\d_]*(?:\\.\\d+)?)\\b|([A-Za-z_]\\w*)(\\s*\\()?`,
      "g",
    );
    let out = "";
    let last = 0;
    for (const match of code.matchAll(token)) {
      const [all, note, string, number, word, call] = match;
      out += escape(code.slice(last, match.index));
      last = match.index + all.length;
      if (note) {
        out += `<span class="tok-comment">${escape(note)}</span>`;
      } else if (string) {
        out += `<span class="tok-string">${escape(string)}</span>`;
      } else if (number) {
        out += `<span class="tok-number">${escape(number)}</span>`;
      } else {
        const kind = KEYWORDS.has(word) ? "tok-keyword" : call ? "tok-call" : "";
        out += (kind ? `<span class="${kind}">${escape(word)}</span>` : escape(word)) + escape(call || "");
      }
    }
    return out + escape(code.slice(last));
  }

  /** Highlights every code block under `root` and gives it a copy button. */
  function decorate(root) {
    for (const pre of root.querySelectorAll("pre")) {
      const code = pre.querySelector("code");
      if (!code || pre.dataset.done) {
        continue;
      }
      pre.dataset.done = "true";
      const text = code.textContent;
      // Very large blocks stay plain so streaming stays smooth.
      if (text.length < 20000) {
        code.innerHTML = highlight(text, pre.dataset.lang);
      }
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "copy";
      copy.title = "Copy";
      copy.setAttribute("aria-label", "Copy code");
      const show = (copied) => {
        if (window.crumbIcon) {
          copy.replaceChildren(window.crumbIcon(copied ? "check" : "copy"));
        } else {
          copy.textContent = copied ? "Copied" : "Copy";
        }
      };
      show(false);
      copy.addEventListener("click", () => {
        navigator.clipboard.writeText(text).then(() => {
          show(true);
          copy.classList.add("copied");
          setTimeout(() => {
            show(false);
            copy.classList.remove("copied");
          }, 1500);
        });
      });
      pre.appendChild(copy);
    }
  }

  const api = { highlight, decorate };
  if (typeof module !== "undefined") {
    module.exports = api;
  } else {
    window.crumbHighlight = api;
  }
})();
