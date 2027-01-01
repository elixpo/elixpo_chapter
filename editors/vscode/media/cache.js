// The prompt-cache countdown chip next to the context ring. Crumb sends
// `_meta["com.elixpo.crumb/cache"]` ({expiresAt, ttlSeconds, estimated,
// cachedTokens}) with its usage updates; the chip counts down to `expiresAt`
// locally, once a second and only while the view is visible, so the user can
// tell whether a follow-up will read the cached prompt cheaply.
(function (root) {
  "use strict";

  const LOW_MS = 60 * 1000;

  /** `ms` as `m:ss`, or `h:mm:ss` from an hour, rounded up to the second. */
  function clock(ms) {
    const total = Math.ceil(ms / 1000);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total / 60) % 60;
    const seconds = String(total % 60).padStart(2, "0");
    return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
  }

  /**
   * What the chip shows for `cache` at `now` (ms since the epoch):
   * `hidden`, `live`, `low` (under a minute left) or `expired`.
   */
  function cacheChip(cache, now) {
    const expires = cache && typeof cache.expiresAt === "string" ? Date.parse(cache.expiresAt) : NaN;
    if (Number.isNaN(expires)) {
      return { state: "hidden", text: "", title: "" };
    }
    const remaining = expires - now;
    const ttl = typeof cache.ttlSeconds === "number" ? clock(cache.ttlSeconds * 1000) : "unknown";
    const notes = [`Lifetime ${ttl}${cache.estimated ? " (estimated)" : ""}.`];
    if (typeof cache.cachedTokens === "number" && cache.cachedTokens > 0) {
      notes.push(`The last turn read ${cache.cachedTokens.toLocaleString()} tokens from the cache.`);
    }
    if (remaining <= 0) {
      return {
        state: "expired",
        text: "cache expired",
        title: ["Prompt cache expired: the next message reads the whole prompt again.", ...notes].join("\n"),
      };
    }
    return {
      state: remaining < LOW_MS ? "low" : "live",
      text: `cache ${clock(remaining)}`,
      title: ["Prompt cache: a message sent before this runs out reads the cached prompt cheaply.", ...notes].join(
        "\n",
      ),
    };
  }

  const api = { cacheChip, clock };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
    return;
  }
  root.crumbCache = api;

  const ring = document.getElementById("usage");
  if (!ring || !ring.parentNode) {
    return;
  }
  const chip = document.createElement("span");
  chip.id = "cacheChip";
  chip.className = "cache-chip";
  chip.hidden = true;
  chip.setAttribute("role", "status");
  ring.parentNode.insertBefore(chip, ring);

  let cache = null;
  let timer = null;

  function stop() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  function draw() {
    const shown = cacheChip(cache, Date.now());
    chip.hidden = shown.state === "hidden";
    chip.className = "cache-chip " + shown.state;
    chip.textContent = shown.text;
    chip.title = shown.title;
    const ticking = (shown.state === "live" || shown.state === "low") && document.visibilityState !== "hidden";
    if (!ticking) {
      stop();
    } else if (timer === null) {
      timer = setInterval(draw, 1000);
    }
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (!message) {
      return;
    }
    if (message.type === "usage") {
      cache = message.cache || null;
      draw();
    } else if (message.type === "reset") {
      cache = null;
      draw();
    }
  });
  document.addEventListener("visibilitychange", draw);
})(typeof window !== "undefined" ? window : globalThis);
