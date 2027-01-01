// A tiny stand-in for the browser DOM, enough for the helpers in media/steps.js.

class ClassList {
  constructor(node) {
    this.node = node;
  }
  get items() {
    return this.node.className.split(/\s+/).filter(Boolean);
  }
  add(...names) {
    this.node.className = [...new Set([...this.items, ...names])].join(" ");
  }
  remove(...names) {
    this.node.className = this.items.filter((name) => !names.includes(name)).join(" ");
  }
  contains(name) {
    return this.items.includes(name);
  }
  toggle(name, force) {
    const on = force ?? !this.contains(name);
    if (on) {
      this.add(name);
    } else {
      this.remove(name);
    }
    return on;
  }
}

class Node {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = "";
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.listeners = {};
    this.classList = new ClassList(this);
    this.ownText = "";
  }
  get textContent() {
    return this.ownText + this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }
  set textContent(value) {
    this.ownText = String(value);
    this.children = [];
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  appendChild(node) {
    this.children.push(node);
    return node;
  }
  replaceChildren(...nodes) {
    this.ownText = "";
    this.children = nodes;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  addEventListener(type, run) {
    (this.listeners[type] ||= []).push(run);
  }
  /** Runs the listeners and returns what they returned. */
  dispatch(type, event = {}) {
    return (this.listeners[type] || []).map((run) => run({ stopPropagation() {}, preventDefault() {}, ...event }));
  }
  find(className) {
    for (const child of this.children) {
      if (typeof child === "string") {
        continue;
      }
      if (child.classList.contains(className)) {
        return child;
      }
      const deeper = child.find(className);
      if (deeper) {
        return deeper;
      }
    }
    return undefined;
  }
}

const document = { createElement: (tag) => new Node(tag) };

module.exports = { document, Node };
