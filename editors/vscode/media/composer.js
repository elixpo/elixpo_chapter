// Small pure helpers for the composer's controls: the open-file chip and the
// model pack label. chat.js and pickers.js use them in the webview; the tests
// load them with require().
(function (root) {
  "use strict";

  /** Longest open-file name shown before its middle gives way to "…". */
  const FILE_CHARS = 22;

  /**
   * `text` cut to `max` characters by dropping its middle, so a long file
   * name keeps its start and its extension: "agent_runti…me.rs".
   */
  function middleTruncate(text, max) {
    const chars = Array.from(String(text));
    if (chars.length <= max) {
      return chars.join("");
    }
    if (max <= 1) {
      return "…";
    }
    const tail = Math.floor((max - 1) / 2);
    const head = max - 1 - tail;
    return chars.slice(0, head).join("") + "…" + chars.slice(chars.length - tail).join("");
  }

  /**
   * What the open-file chip shows for the active editor's file `active`
   * ({name, path}, or nothing) given the attached context `items`. The file
   * counts as attached when a whole-file chip has its path; that chip is then
   * left out of the chip list, as the open-file chip already shows it.
   */
  function fileChipState(active, items) {
    const list = Array.isArray(items) ? items : [];
    if (!active || typeof active.name !== "string" || !active.name) {
      return { hidden: true, included: false, attachedId: "", label: "", title: "", ariaLabel: "", removeLabel: "", shown: list };
    }
    const path = typeof active.path === "string" && active.path ? active.path : active.name;
    const attached = list.find((item) => item && item.kind === "file" && item.detail === path);
    const included = Boolean(attached);
    // With text selected, the chip names the selection instead of the file.
    const selected = Number.isInteger(active.selection) && active.selection > 0 ? active.selection : 0;
    return {
      hidden: false,
      included,
      attachedId: attached ? String(attached.id) : "",
      label: selected ? `${selected} ${selected === 1 ? "line" : "lines"} selected` : middleTruncate(active.name, FILE_CHARS),
      title: included
        ? `${path}\nAttached to the next message. Click to take it off.`
        : `${path}\nCrumb knows this file is open. Click to attach its contents too.`,
      ariaLabel: included ? `Open file ${active.name}, attached. Remove from context` : `Attach open file ${active.name}`,
      removeLabel: `Remove ${active.name}`,
      shown: attached ? list.filter((item) => item !== attached) : list,
    };
  }

  /** A model pack's name without the trailing "Crumb": "Balanced Crumb" reads as "Balanced". */
  function packLabel(name) {
    const short = String(name).replace(/\s+(crumb|pack)$/i, "").trim();
    return short || String(name);
  }

  /** Context use (percent) at which Crumb compacts the conversation on its own. */
  const COMPACT_AT = 80;

  /**
   * The context ring's colour level and tooltip for `percent` of the window
   * used: "low" under half, "mid" from half, "high" from where compaction
   * starts.
   */
  function usageLevel(percent) {
    const used = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    const level = used >= COMPACT_AT ? "high" : used >= 50 ? "mid" : "low";
    const text =
      used >= COMPACT_AT
        ? `${used}% used · compaction is due (from ${COMPACT_AT}%)`
        : `${used}% used · compacts at ${COMPACT_AT}%`;
    return { level, text };
  }

  /** Longest session title shown on the welcome screen's resume button. */
  const TITLE_CHARS = 40;

  /**
   * The welcome screen's "Resume last session" button for `last`
   * ({show, title}, or nothing): hidden without an earlier session.
   */
  function resumeStarter(last) {
    if (!last || last.show !== true) {
      return { hidden: true, label: "Resume last session", detail: "", ariaLabel: "" };
    }
    const title = typeof last.title === "string" ? last.title.trim() : "";
    return {
      hidden: false,
      label: "Resume last session",
      detail: title ? middleTruncate(title, TITLE_CHARS) : "",
      ariaLabel: title ? `Resume last session: ${title}` : "Resume last session",
    };
  }

  /**
   * Whether the composer may send `text` with `attached` context chips. Blank
   * text needs attachments, and while Crumb works (`busy`) a follow-up needs
   * text, as steering and queueing carry words.
   */
  function canSend(text, attached, busy) {
    const words = typeof text === "string" && text.trim() !== "";
    return busy ? words : words || attached > 0;
  }

  /**
   * One step through sent prompts with the arrow keys. `state` is
   * `{ index, draft }`: `index` is -1 while not browsing. Returns the next
   * state and the text to show, or `null` when the key should move the caret.
   */
  function historyStep(entries, state, direction, current) {
    const list = Array.isArray(entries) ? entries.filter((entry) => typeof entry === "string" && entry.trim()) : [];
    if (direction < 0) {
      if (!list.length || state.index === 0) {
        return null;
      }
      const index = state.index === -1 ? list.length - 1 : state.index - 1;
      const draft = state.index === -1 ? current : state.draft;
      return { state: { index, draft }, text: list[index] };
    }
    if (state.index === -1) {
      return null;
    }
    if (state.index + 1 >= list.length) {
      return { state: { index: -1, draft: "" }, text: state.draft };
    }
    return { state: { index: state.index + 1, draft: state.draft }, text: list[state.index + 1] };
  }

  const api = { historyStep, middleTruncate, fileChipState, packLabel, usageLevel, resumeStarter, canSend, FILE_CHARS, COMPACT_AT };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
    return;
  }
  root.crumbComposer = api;
})(typeof window !== "undefined" ? window : globalThis);
