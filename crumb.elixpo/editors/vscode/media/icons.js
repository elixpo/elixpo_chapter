// Line icons for the webviews, built from constant path data only.
(function () {
  "use strict";

  const PATHS = {
    plus: "M8 3v10M3 8h10",
    copy: "M7.500 5.500h4.500a2 2 0 0 1 2 2V12a2 2 0 0 1-2 2H7.500a2 2 0 0 1-2-2V7.500a2 2 0 0 1 2-2ZM3.500 10.500A1.800 1.800 0 0 1 2 8.700V4a2 2 0 0 1 2-2h4.700A1.800 1.800 0 0 1 10.500 3.500",
    thumbUp: "M5 7v7H2.500V7zm0 0 2-4.500a1.400 1.400 0 0 1 2.500 1l-.5 3h3.300a1.500 1.500 0 0 1 1.500 1.800l-.8 3.500a1.500 1.500 0 0 1-1.500 1.200H5",
    thumbDown: "M5 9V2H2.500v7zm0 0 2 4.500a1.400 1.400 0 0 0 2.500-1l-.5-3h3.300a1.500 1.500 0 0 0 1.500-1.800l-.8-3.500A1.500 1.500 0 0 0 11.500 3H5",
    close: "m4 4 8 8M12 4l-8 8",
    arrow: "M3 8h10M9 4l4 4-4 4",
    enter: "M13 3v5H4M7 5 4 8l3 3",
    send: "M2.500 2.500 14 8 2.500 13.500 4.500 8ZM4.500 8H9",
    list: "M6 4h8M6 8h8M6 12h8M2.500 4h.01M2.500 8h.01M2.500 12h.01",
    bolt: "M9 1.500 3.500 9H8l-1 5.500L12.500 7H8Z",
    unlock: "M4 7h8v7H4zM6 7V4.500a2.500 2.500 0 0 1 5 0",
    maximize: "M6 3H3v3M10 3h3v3M6 13H3v-3M10 13h3v-3",
    search: "M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10Zm3.6-1.4L14 14",
    chevron: "m4 6 4 4 4-4",
    down: "M8 3v10M4 9l4 4 4-4",
    edit: "M11 2.500 13.500 5 6 12.500l-3.200.7.7-3.200L11 2.500Z",
    archive: "M2 3h12v3H2zM3 6v7h10V6M6.500 9h3",
    restore: "M3 8a5 5 0 1 0 1.500-3.500L3 6M3 2.500V6h3.500",
    chat: "M2.500 3h11v8H7l-3 2.500V11H2.500z",
    folder: "M2 4h4l1.500 2H14v7H2z",
    agent: "M5 6h6v6H5zM8 3v3M2.500 9H5m6 0h2.500M7 9h.01M9 9h.01",
    model: "M8 2v12M2 8h12M3.800 3.800l8.400 8.400m0-8.400-8.400 8.400",
    effort: "M3 13V9m3.300 4V7m3.400 6V5M13 13V3",
    context: "M8 2 2 5l6 3 6-3-6-3ZM2 8l6 3 6-3M2 11l6 3 6-3",
    shield: "M8 2 3 4v4c0 3 2.200 5 5 6 2.800-1 5-3 5-6V4L8 2Z",
    tools: "M2 5h7m3 0h2M2 11h2m3 0h7M10.500 3.500v3M5.500 9.500v3",
    paperclip: "m13 7.500-5 5a3.200 3.200 0 0 1-4.500-4.500l5.500-5.500a2 2 0 0 1 3 3L6.500 11a.8.8 0 0 1-1.200-1.200l4.700-4.700",
    code: "m5.500 4.500-3.500 3.500 3.500 3.500m5-7 3.500 3.500-3.500 3.500",
    check: "m3 8.500 3.200 3L13 4.500",
    clock: "M8 14.500A6.500 6.500 0 1 0 8 1.500a6.500 6.500 0 0 0 0 13ZM8 4.500V8l2.500 1.500",
    book: "M3 3h4l1 1 1-1h4v10H9l-1 1-1-1H3zM8 4v9",
    spark: "M8 2l1.500 4.500L14 8l-4.500 1.500L8 14l-1.500-4.500L2 8l4.500-1.500z",
    info: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12ZM8 7.500V11M8 5h.01",
    help: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12ZM6.200 6a1.800 1.800 0 1 1 2.600 1.600c-.6.3-.8.7-.8 1.400m0 2h.01",
    terminal: "m3 5 3 3-3 3m5 0h5",
    hook: "M10 2v8a3 3 0 0 1-6 0V8.500M8.500 2h3",
    plug: "M6 2v3m4-3v3M4 5h8v3a4 4 0 0 1-8 0zM8 12v2",
    box: "M8 2 2.500 5v6L8 14l5.500-3V5zM2.500 5 8 8l5.500-3M8 8v6",
    file: "M4 2h5l3 3v9H4zM9 2v3h3M6 8h4M6 11h4",
    globe: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12ZM2 8h12M8 2c-4 4-4 8 0 12 4-4 4-8 0-12",
    trash: "M3 4h10M6 4V2.500h4V4M4.500 4l.5 10h6l.5-10M7 7v4m2-4v4",
    move: "M2 8h11M9.500 4.500 13 8l-3.500 3.500",
    brain: "M8 3.500C6.500 1.500 3.500 2.500 4 5c-2.500.5-2.500 4 0 4.500-.5 3 2.500 4.500 4 3 1.500 1.500 4.500 0 4-3 2.500-.5 2.500-4 0-4.500.5-2.500-2.500-3.500-4-1.500ZM8 3.500v9",
    user: "M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-5.500 6c0-3 2.500-4.500 5.500-4.500s5.500 1.500 5.500 4.500",
    logout: "M6 3H3v10h3M10 5l3 3-3 3M13 8H6.500",
    external: "M9 3h4v4M13 3 7.500 8.500M11 9.500V13H3V5h3.500",
    cookie: "M14 8A6 6 0 1 1 8 2a3 3 0 0 0 3 3 3 3 0 0 0 3 3ZM5.500 7h.01M7.500 11h.01M10.500 9.500h.01M6 4.500h.01",
    leaf: "M3 13C3 6 7 3 13 3c0 7-4 10-10 10Zm0 0 6-6",
    undo: "M6 3.500 3 6.500l3 3M3 6.500h6.500a3.250 3.250 0 0 1 0 6.500H7.500",
    fork: "M5 2.500v11M11 2.500V5a3 3 0 0 1-3 3H6.500A1.500 1.500 0 0 0 5 9.500",
  };

  window.crumbIcon = function (name) {
    const space = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(space, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("class", "ico");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(space, "path");
    path.setAttribute("d", PATHS[name] || PATHS.spark);
    svg.appendChild(path);
    return svg;
  };
})();
