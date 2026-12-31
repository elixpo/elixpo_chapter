/**
 * Runs one React component file inside the sandboxed frame. `scripts/build-frame.mjs`
 * bundles this into public/frame/react.js. The frame has no network and no eval:
 * the compiled code runs as an inline script.
 */
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { createRoot } from "react-dom/client";
import { transform } from "sucrase";

const MODULES: Record<string, unknown> = { react: React, "react/jsx-runtime": jsxRuntime };

function show(problem: unknown) {
  const text = problem instanceof Error ? problem.message : String(problem);
  const box = document.createElement("pre");
  box.setAttribute("role", "alert");
  box.style.cssText = "margin:0;padding:24px;font:14px/1.6 ui-monospace,monospace;white-space:pre-wrap;color:#b23a22";
  box.textContent = `This component could not run.\n\n${text}`;
  document.body.replaceChildren(box);
}

class Boundary extends React.Component<{ children: React.ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    show(error);
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function run(source: string) {
  const { code } = transform(source, {
    transforms: ["jsx", "typescript", "imports"],
    jsxRuntime: "automatic",
    production: true,
  });
  const module = { exports: {} as Record<string, unknown> };
  const load = (name: string) => {
    if (name in MODULES) return MODULES[name];
    throw new Error(`"${name}" is not available. Only "react" can be imported here.`);
  };
  const scope = window as unknown as { __component?: (run: (...args: unknown[]) => void) => void };
  scope.__component = (body) => {
    body(load, module.exports, module, React);
  };
  let failure: unknown = null;
  const caught = (event: ErrorEvent) => {
    failure = event.error ?? event.message;
  };
  window.addEventListener("error", caught);
  const script = document.createElement("script");
  script.textContent = `__component(function (require, exports, module, React) {${code}\n});`;
  document.head.appendChild(script);
  window.removeEventListener("error", caught);
  if (failure) throw failure;
  const Component = module.exports.default ?? module.exports.App;
  if (typeof Component !== "function" && typeof Component !== "object") {
    throw new Error("The file must export a component as its default.");
  }
  const root = document.createElement("div");
  document.body.replaceChildren(root);
  createRoot(root).render(<Boundary>{React.createElement(Component as React.ComponentType)}</Boundary>);
}

try {
  run(JSON.parse(document.getElementById("source")?.textContent ?? '""'));
} catch (problem) {
  show(problem);
}
