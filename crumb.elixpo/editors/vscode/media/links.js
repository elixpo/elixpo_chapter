// Turns `path`, `path:line` and `path:line:col` in rendered chat HTML into
// links. It only works on text between tags, and the HTML it gets has every
// `&`, `<`, `>`, `"` and `'` of the agent's text escaped already. Paths are
// made of characters that are none of those, so a match never splits an
// entity and is safe to put in an attribute as it is.
(function (root) {
  "use strict";

  const SEP = "[\\\\/]";
  const SEGMENT = "(?:\\.{1,2}|\\.?[\\w+~@-]+(?:\\.[\\w+~@-]+)*)";
  const PATH = "(?:[A-Za-z]:" + SEP + "|~" + SEP + "|" + SEP + ")?(?:" + SEGMENT + SEP + ")*" + SEGMENT;
  // URLs come first so their paths are left alone.
  const TOKEN = new RegExp(
    "(\\b[A-Za-z][\\w+.-]*:\\/\\/[^\\s<]*|\\bwww\\.[^\\s<]*)" +
      "|(?<![\\w.\\\\/:@~+-])(" +
      PATH +
      ")(?::(\\d+)(?:-(\\d+)|:(\\d+))?)?(?![\\w\\\\/@~+-])",
    "g",
  );

  /** File types a bare name in inline code is likely to be. */
  const KNOWN = new Set(
    (
      "rs toml md json jsonc ts tsx js jsx mjs cjs py go c h cc cpp hpp java kt swift rb php cs " +
      "sh bash zsh fish ps1 yml yaml lock txt html css scss svg xml sql proto nix vue svelte ini " +
      "cfg conf gradle cmake lua dart ex exs hs ml scala zig"
    ).split(" "),
  );

  function accept(path, hasLine, inCode) {
    const last = path.split(/[\\/]/).pop();
    if (!last || /^\.{1,2}$/.test(last) || !/[A-Za-z]/.test(path) || /^[\\/]{2}/.test(path)) {
      return false;
    }
    const extension = /\.([A-Za-z][\w-]*)$/.exec(last);
    if (/[\\/]/.test(path)) {
      // `src/main.rs`, `src/main.rs:42`; `and/or` stays text.
      return hasLine || Boolean(extension) || (inCode && /^(?:[A-Za-z]:|~|\.{1,2})?[\\/]/.test(path));
    }
    // A bare name: `Cargo.toml:3`, or `main.rs` in inline code.
    return Boolean(extension) && (hasLine || (inCode && KNOWN.has(extension[1].toLowerCase())));
  }

  function linkifyText(text, inCode) {
    return text.replace(TOKEN, (match, url, path, line, endLine, col) => {
      if (url !== undefined || !accept(path, line !== undefined, inCode)) {
        return match;
      }
      let attributes = ' data-path="' + path + '"';
      if (line) {
        attributes += ' data-line="' + line + '"';
      }
      if (endLine) {
        attributes += ' data-end-line="' + endLine + '"';
      }
      if (col) {
        attributes += ' data-col="' + col + '"';
      }
      return '<a href="#" class="file-link"' + attributes + ">" + match + "</a>";
    });
  }

  /** Links file references in `html`, skipping code blocks and existing links. */
  function linkify(html) {
    const parts = html.split(/(<[^>]*>)/);
    let pre = 0;
    let anchor = 0;
    let code = 0;
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index];
      if (index % 2 === 1) {
        const tag = /^<(\/?)(\w+)/.exec(part);
        if (tag) {
          const step = tag[1] ? -1 : 1;
          const name = tag[2].toLowerCase();
          if (name === "pre") {
            pre = Math.max(0, pre + step);
          } else if (name === "a") {
            anchor = Math.max(0, anchor + step);
          } else if (name === "code") {
            code = Math.max(0, code + step);
          }
        }
      } else if (part && pre === 0 && anchor === 0) {
        parts[index] = linkifyText(part, code > 0);
      }
    }
    return parts.join("");
  }

  const api = { linkify };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.crumbLinks = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
