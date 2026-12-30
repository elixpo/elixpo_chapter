// The language models table. Names come from the agent, so they are only ever
// set as text.
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();
  const rows = document.getElementById("rows");
  const search = document.getElementById("search");
  const empty = document.getElementById("empty");
  const collapsed = new Set();
  let models = [];
  let current;

  function node(tag, className, text) {
    const created = document.createElement(tag);
    created.className = className;
    if (text !== undefined) {
      created.textContent = text;
    }
    return created;
  }

  function size(tokens) {
    if (!tokens) {
      return "-";
    }
    return tokens >= 1_000_000 ? `${Number((tokens / 1_000_000).toFixed(2))}M` : `${Math.round(tokens / 1000)}K`;
  }

  function cost(meta) {
    if (meta.local) {
      return "Runs on this machine";
    }
    const price = meta.price;
    return price ? `In: ${price.input}   Out: ${price.output}   Cache read: ${price.cacheRead}` : "-";
  }

  function row(model) {
    const line = node("tr", model.hidden ? "off" : "");
    const eye = node("button", "eye", model.hidden ? "Hidden" : "Shown");
    eye.type = "button";
    eye.setAttribute("aria-pressed", String(!model.hidden));
    eye.title = model.hidden ? "Show in the model picker" : "Hide from the model picker";
    eye.addEventListener("click", () => vscode.postMessage({ type: "toggle", value: model.value, hidden: !model.hidden }));
    const name = node("td", "name", model.name);
    for (const [shown, label] of [[model.value === current, "in use"], [model.meta.default, "default"], [model.meta.recommended, "recommended"]]) {
      if (shown) {
        name.appendChild(node("span", "tag", label));
      }
    }
    const capabilities = node("td", "");
    for (const [key, label] of [["tools", "Tools"], ["vision", "Vision"], ["reasoning", "Reasoning"]]) {
      if (model.meta[key]) {
        capabilities.appendChild(node("span", "chip", label));
      }
    }
    const toggle = node("td", "");
    toggle.appendChild(eye);
    line.append(toggle, name, node("td", "", size(model.meta.context)), capabilities, node("td", "cost", cost(model.meta)));
    return line;
  }

  function render() {
    const wanted = search.value.trim().toLowerCase();
    const providers = new Map();
    for (const model of models) {
      if (`${model.name} ${model.provider} ${model.value}`.toLowerCase().includes(wanted)) {
        providers.set(model.provider, [...(providers.get(model.provider) || []), model]);
      }
    }
    rows.replaceChildren();
    for (const [provider, list] of providers) {
      const open = !collapsed.has(provider);
      const header = node("tr", "provider");
      const cell = node("td", "");
      cell.colSpan = 5;
      const button = node("button", "", `${open ? "\u25BE" : "\u25B8"} ${provider} (${list.length})`);
      button.type = "button";
      button.setAttribute("aria-expanded", String(open));
      button.addEventListener("click", () => {
        collapsed[open ? "add" : "delete"](provider);
        render();
      });
      cell.appendChild(button);
      header.appendChild(cell);
      rows.appendChild(header);
      if (open) {
        rows.append(...list.map(row));
      }
    }
    empty.hidden = providers.size > 0;
    empty.textContent = models.length ? "No models match." : "No models yet. Open the Crumb chat, sign in, then reopen this page.";
  }

  search.addEventListener("input", render);
  document.getElementById("add").addEventListener("click", () => vscode.postMessage({ type: "add" }));
  document.getElementById("config").addEventListener("click", () => vscode.postMessage({ type: "openConfig" }));
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing) {
      return;
    }
    if (search.value) {
      search.value = "";
      render();
    } else {
      vscode.postMessage({ type: "close" });
    }
  });
  window.addEventListener("message", (event) => {
    if (Array.isArray(event.data?.models)) {
      models = event.data.models;
      current = event.data.current;
      render();
    }
  });
  vscode.postMessage({ type: "ready" });
})();
