# Canvas Accessibility Baseline (Issue #213)

This document establishes a **targeted WCAG 2.2 baseline**, current keyboard, pointer-drag, focus-visibility, and screen-reader gap analysis, prior-art comparison, and a **proposed** accessibility model and design roadmap (for mentor review) aligned with Issue [#213](https://github.com/elixpo/sketch.elixpo/issues/213) and future considerations for Issue [#235](https://github.com/elixpo/sketch.elixpo/issues/235).

> **Targeted Baseline Scope:** Interactive canvas surface only (`#freehand-canvas` SVG, viewport overlays around the canvas, and proposed focus/semantic architecture, reading order, keyboard/single-pointer alternatives, shape connection, and live status announcements). This is **not** a complete WCAG 2.2 conformance audit of the application (criteria such as color contrast, text spacing, reflow, captions, and non-canvas routes are outside scope). Toolbar, menu, modal, and sidebar chrome previously received accessibility improvements under `#152`, `#166`–`#168`, `#220`, `#232`, `#246`, and `#249`. All design targets, architecture choices, ARIA mappings, algorithms, shortcuts, and rollout phases in Sections 2 and 4–7 are **proposals for mentor discussion** — **no implementation code or `mcp/scene.js` changes are included in this documentation baseline.**

---

## 1. Repository Interaction Reality

Although early notes referenced `src/core/interaction.js`, that file does not exist in this repository. Canvas interaction, shortcuts, and rendering are distributed across the core engine package (`packages/lixsketch`) and the Next.js host app (`src/`):

- **Canvas surface (dual React wrappers):**
  - `src/components/canvas/SVGCanvas.jsx` (`<svg id="freehand-canvas">`)
  - `packages/lixsketch/src/react/components/canvas/SVGCanvas.jsx` (`<svg id="freehand-canvas">`)
- **Imperative engine & pointer dispatch:**
  - `packages/lixsketch/src/SketchEngine.js`
  - `packages/lixsketch/src/core/EventDispatcher.js`
  - `packages/lixsketch/src/core/Selection.js` (`MultiSelection`, marquee selection, `deleteSelectedShapes`)
  - `packages/lixsketch/src/core/SceneSerializer.js` (serialization, `setArrowBinding`, `findTextOnCanvas`)
- **Keyboard shortcuts & post-selection commands:**
  - `packages/lixsketch/src/core/CanvasCommands.js` (`nudgeSelection`, `applyLayerAction`, `copyStyles`, `pasteStyles`, `editSelectedLabel`, `clearSelection`)
  - `packages/lixsketch/src/EngineShortcuts.js` (`installEngineShortcuts`, `SHORTCUT_MAP`)
  - `src/hooks/useKeyboardShortcuts.js` (app-level + canvas shortcuts)
  - Individual tool listeners (`packages/lixsketch/src/tools/arrowTool.js`, `packages/lixsketch/src/core/UndoRedo.js`, etc.)
- **Existing pure scene data models:**
  - `packages/lixsketch/src/mcp/scene.js` (MCP headless scene schema, `validateScene`, `applyScenePatch` — currently marked "coming soon" and untouched by this baseline)
  - `packages/lixsketch/src/core/collab/SceneDoc.js` (OT flat records, `sceneRecords`, `docToScene`)
- **Proposed addition (for mentor discussion; not yet implemented):**
  - `packages/lixsketch/src/core/SceneAccessibilityModel.js` *(proposed pure scene accessibility tree and descriptor module)*

---

## 2. Targeted WCAG 2.2 Baseline (2.1.1, 2.4.3, 2.4.7, 2.4.11, 2.5.1, 2.5.7, 4.1.2, 4.1.3)

### Audit Methodology & Evidence Standard

This document preserves a strict boundary between three validation stages:

1. **Repository & code inspection (performed in this baseline):** Static inspection of `packages/lixsketch/` and `src/` source files, React JSX markup, event listeners, focus classes, overlay z-index/overflow layout, and shortcut handlers.
2. **Live browser verification (NOT performed in this baseline):** Interactive rendering checks, keyboard focus traversal checks, computed focus-indicator contrast, viewport obscuration checks across overlays/split modes, and single-pointer interaction checks in a running browser session.
3. **Screen-reader / assistive-technology testing (NOT performed in this baseline):** Manual verification with NVDA, VoiceOver, JAWS, switch/voice/pointer assistive tech, or automated accessibility test runners.

No formal WCAG 2.2 conformance claim is made for the baseline or for any candidate design. The summary table and per-criterion subsections below pair **observed code-inspection findings** with **proposed design targets** for mentor review; upcoming implementation PRs remain pending until live browser and AT verification are performed.

| Success Criterion | Level | Current Finding |
| :--- | :--- | :--- |
| **[2.1.1 Keyboard](#211-keyboard)** | A | **Partial (post-selection only).** Once selected, shapes support keyboard edits and nudging, but no keyboard path reaches, selects, or connects shapes without a pointer. |
| **[2.4.3 Focus Order](#243-focus-order)** | A | **Gap observed (code inspection).** App chrome uses roving `tabindex`, while `#freehand-canvas` lacks `tabIndex` and shapes expose no keyboard focus sequence. |
| **[2.4.7 Focus Visible](#247-focus-visible)** | AA | **Gap observed (canvas surface).** Chrome buttons style `:focus-visible`, while `#freehand-canvas` and individual shapes show no visible keyboard focus indicator. |
| **[2.4.11 Focus Not Obscured](#2411-focus-not-obscured)** | AA | **Risk observed (not yet runtime-testable).** Floating overlays cover full-viewport `#freehand-canvas`, `SplitLayout` crops it, and `sr-only` focus raises obscuration risk. |
| **[2.5.1 Pointer Gestures](#251-pointer-gestures)** | A | **Path-dependent gesture observed.** Ordinary freehand stroke creation depends on traced pointer paths and has no single-pointer non-path-based alternative. |
| **[2.5.7 Dragging Movements](#257-dragging-movements)** | AA | **Gaps observed across drag workflows.** Shape move/resize/rotate, endpoint-following shape creation, marquee selection, panning, and split-pane resizing lack non-dragging click controls. |
| **[4.1.2 Name, Role, Value](#412-name-role-value)** | A | **Gap observed (code inspection).** `#freehand-canvas` and shape DOM nodes expose no ARIA roles, accessible names, selection state, or relationships. |
| **[4.1.3 Status Messages](#413-status-messages)** | AA | **Gap observed (code inspection).** Visual toasts exist for select actions, whereas traversal, selection, nudging, zoom, deletion, and connections emit no `aria-live` status. |

### 2.1.1 Keyboard

- **Level:** A
- **Observed implementation (code inspection):** Once selected by pointer (or `Ctrl+A`), shapes can be nudged (`Arrow*` / `Shift+Arrow*`), reordered (`Ctrl+[/]`), labeled (`Enter`), duplicated (`Ctrl+D`), styled (`Ctrl+Alt+C/V`), grouped (`Ctrl+G`), and deleted (`Delete` / `Backspace`). Across inspected shortcut/command handlers (`packages/lixsketch/src/core/CanvasCommands.js`, `packages/lixsketch/src/EngineShortcuts.js`, and `src/hooks/useKeyboardShortcuts.js`), **no keyboard path exists to reach, cycle, select, or initiate/complete individual shape connections without a pointer**. Separately, `packages/lixsketch/src/tools/arrowTool.js` registers `Ctrl+D` to detach arrows, colliding with Duplicate (`Ctrl+D`). *(Existing shortcut/listener collisions noted in Section 3 are tracked outside this documentation PR.)*
- **Proposed design target (pending mentor sign-off):** Define non-trapping shortcuts to reach/select shapes in reading order, follow/initiate arrow connections (`source -> target`), edit labels, delete, and resolve shortcut collisions. *(Separate from **SC 2.5.1** / **SC 2.5.7** single-pointer requirements.)*
- **Verification status:** Live browser keyboard traversal and assistive-technology testing have **not** been performed.

### 2.4.3 Focus Order

- **Level:** A
- **Observed implementation (code inspection):** Host UI chrome (`src/components/toolbar/Toolbar.jsx`, `src/components/header/Header.jsx`, menus) implements roving `tabindex` and arrow/`Home`/`End` navigation, whereas `<svg id="freehand-canvas">` in both `src/components/canvas/SVGCanvas.jsx` and `packages/lixsketch/src/react/components/canvas/SVGCanvas.jsx` has no `tabIndex` attribute and individual shapes expose no keyboard focus sequence in inspected JSX or engine files.
- **Proposed design target (pending mentor sign-off):** Integrate the canvas region into page tab order without trapping `Tab` (**SC 2.1.2**), and expose a deterministic hierarchical reading order (candidate design: `Frame` containers before ordered children; top-to-bottom row bands, left-to-right) with roving `tabindex` within the mentor-selected focus architecture (Section 5.1).
- **Verification status:** Live browser tab-order and assistive-technology focus traversal testing have **not** been performed.

### 2.4.7 Focus Visible

- **Level:** AA
- **Observed implementation (code inspection):** App chrome buttons style `:focus-visible` via `.lixsketch-tool-btn:focus-visible` (`packages/lixsketch/src/react/styles.css`) and Tailwind `focus-visible:ring-2` (`Toolbar.jsx`, `Header.jsx`), while `#freehand-canvas` has no `:focus-visible` rule observed in `SVGCanvas.jsx`, `styles.css`, or `src/app/globals.css`, and individual shapes have no visible keyboard focus indicator. *(Note: a clipped `sr-only` element does not itself produce a visible focus indicator at the shape location on `#freehand-canvas`.)* `biome.jsonc` keeps `a11y` rules (`useButtonType`, `useAltText`, `useValidAriaValues`, `noSvgWithoutTitle`, `useSemanticElements`) at `"info"`.
- **Proposed design target (pending mentor sign-off):** Adopt a focus architecture (Section 5.1) whose keyboard focus renders a clear, high-contrast visual indicator—distinct from **SC 2.4.11** obscuration checks on the focused user-interface component itself—without claiming pass/fail prior to live browser verification.
- **Verification status:** Live browser focus-indicator contrast and visual inspection have **not** been performed.

### 2.4.11 Focus Not Obscured

- **Level:** AA (Minimum)
- **Observed implementation (code inspection — not yet runtime-testable on shapes):** Distinct from **SC 2.4.7** (whether a visible focus indicator exists), **SC 2.4.11** evaluates whether the **focused user-interface component itself** is not entirely (`100%`) hidden by author-created content (`document.activeElement` identifies the DOM focus target, while WCAG assesses visibility of that focused user-interface component—not merely a separate focus graphic). Canvas shapes are not yet focusable for runtime testing; however, `<svg id="freehand-canvas">` renders full-viewport (`absolute inset-0` in `src/components/canvas/SVGCanvas.jsx` and `src/app/c/[sessionId]/page.jsx`) behind floating overlays: `src/components/header/Header.jsx` (`fixed z-[1001]`), `src/components/toolbar/Toolbar.jsx` (`z-[1000]`), `src/components/canvas/CanvasRulers.jsx` (`z-[900]`), `src/components/canvas/MultiSelectActions.jsx` (`z-[1000]`), `src/components/canvas/FindBar.jsx` (`fixed z-[1000]`), `src/components/footer/Footer.jsx` (`z-[1000]`), and `src/components/sidebars/ShapeSidebar.jsx` (`z-[999]` / `z-[10050]`). Existing viewport helpers (`FindBar.jsx` centering on `vb.width / 2, vb.height / 2`; `packages/lixsketch/src/core/ZoomPan.js` `fitBoundsToViewport`) do not inset for floating chrome, and `src/components/docs/SplitLayout.jsx` crops the `100vw` SVG inside an `overflow-hidden` pane. Option A's clipped `sr-only` `treeitem` also introduces an unresolved **SC 2.4.11** risk because the focused component itself is visually hidden (Section 5.1).
- **Proposed design target (pending mentor sign-off):** Compute an overlay-safe viewport pan-into-view offsetting the canvas `viewBox` for floating overlays (`Header`, `Toolbar`, `Footer`, sidebars, rulers) and visible `SplitLayout` bounds, paired with mentor selection of a focus architecture verified in live browsers (no pass/fail claim before testing).
- **Verification status:** Not yet runtime-testable on shapes; live browser overlay obscuration and assistive-technology testing have **not** been performed.

### 2.5.1 Pointer Gestures

- **Level:** A
- **Criterion scope & independent pointer rule:** Per [Understanding SC 2.5.1](https://www.w3.org/WAI/WCAG22/Understanding/pointer-gestures.html), functionality using multipoint or **path-based gestures** (where movement along a specific path matters) requires an equivalent **single-pointer alternative without a path-based gesture**, unless essential. Evaluated independently from **SC 2.5.7** dragging movements and **SC 2.1.1** keyboard operability (**SC 2.1.1** shortcuts satisfy neither **SC 2.5.1** nor **SC 2.5.7**). Classify an interaction under both **SC 2.5.1** and **SC 2.5.7** only if inspected behavior independently satisfies both W3C definitions; when both apply, any fallback must be **single-pointer, non-path-based, and non-dragging**.
- **Observed implementation (code inspection):** Ordinary freehand stroke creation in `packages/lixsketch/src/tools/freehandTool.js` (`isPaintToolActive`) does not engage an existing element to reposition it until `mouseup`; instead, it initializes `points = [[x, y, pressure]]` and records continuous pointer trajectory coordinates along `mousemove` (`minDistance = 2` world units plus velocity pressure, discarding `< 2`-point taps on `mouseup`). Because the **traced pointer trajectory determines the resulting stroke**, ordinary freehand stroke creation is a **path-based gesture assessed under SC 2.5.1**—and is **not automatically classified under SC 2.5.7** merely because the pointer button stays down. Conversely, structured `Shift` straight segments (`freehandTool.js`, discarding intermediate points via `points = [points[0], [x, y, pressure]]` with `snapToAngle`) and `packages/lixsketch/src/tools/lineTool.js` depend only on endpoints, so they fall under **SC 2.5.7**, as are post-creation movement, resizing, and rotation of existing `FreehandStroke` shapes.
- **Proposed design target (pending mentor sign-off):** Review with mentors whether unconstrained freehand stroke creation carries an explicitly justified **SC 2.5.1** *essential* rationale (never assumed automatically), and whether optional discrete click-placed polyline/polygon modes (which avoid both path-based gestures and dragging) should also be scoped alongside freehand drawing. *(No non-path-based alternative is currently implemented.)*
- **Verification status:** Live browser and pointer-assistive testing have **not** been performed.

### 2.5.7 Dragging Movements

- **Level:** AA
- **Criterion scope & independent pointer rule:** Per [Understanding SC 2.5.7](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html), a *dragging movement* occurs when the pointer **engages an element on the down-event and the element (or a representation of its position) follows the pointer until an up-event**, requiring a **single-pointer alternative without dragging** (unless essential or user-agent-controlled). Evaluated independently from **SC 2.5.1** and **SC 2.1.1**; **keyboard alternatives alone (`CanvasCommands.nudgeSelection` or SC 2.1.1 shortcuts) do NOT satisfy SC 2.5.7.** Keeping the pointer down while moving does not classify an operation under SC 2.5.7 unless this W3C definition is met; when both SC 2.5.1 and SC 2.5.7 independently apply, any fallback must be **single-pointer, non-path-based, and non-dragging**.
- **Observed implementation (code inspection):** Click controls already exist for zoom (`src/components/footer/Footer.jsx`: `zoomFromCenter`, `zoomReset`, `zoomFit`) and layer order (`src/components/sidebars/ShapeSidebar.jsx` `LayerControls`). In contrast, five canvas and layout operations meet W3C's dragging-movement definition in inspected code without click-based alternatives:
  1. **Shape movement (translation):** `mousedown` engages an existing shape and updates coordinates to follow pointer movement until `mouseup` (`packages/lixsketch/src/tools/rectangleTool.js`, `arrowTool.js`, `lineTool.js`, `freehandTool.js` `isDraggingStroke` on existing `FreehandStroke` shapes, and `packages/lixsketch/src/core/Selection.js`); inspected sidebars (`src/components/sidebars/RectangleSidebar.jsx`, `ArrowSidebar.jsx`, `ShapeSidebar.jsx`) expose no click-to-move controls. *(Existing `CanvasCommands.nudgeSelection` is keyboard-only.)*
  2. **Shape resizing & rotation:** Engaging resize or rotation handles on `mousedown` (`packages/lixsketch/src/core/ResizeShapes.js` with `setPointerCapture`, `rectangleTool.js`, and `freehandTool.js` `isResizingStroke` / `isRotatingStroke` on existing `FreehandStroke` shapes) moves the handle/dimension representation with the pointer until `mouseup`; inspected sidebars lack width/height/angle numeric inputs or steppers.
  3. **Geometric shape, arrow & straight-line creation (and marquee selection):** Drawing rectangles discards zero-area clicks (`width` or `height` of `0` on `mouseup` in `rectangleTool.js`), and drawing arrows or straight lines discards drags shorter than `5 / currentZoom` (`arrowTool.js`, `lineTool.js`). During pointer movement, `currentShape.width`/`height`, `currentArrow.endPoint`, or `currentLine.endPoint` acts as a position representation following the pointer from down-event to up-event (`Selection.js` marquee selection similarly drags a selection box). Structured straight lines (`lineTool.js` and `Shift` segments in `freehandTool.js`, discarding intermediate trajectory via `points = [points[0], [x, y, pressure]]` + `snapToAngle`) depend only on endpoints rather than intermediate path trajectory, keeping them under **SC 2.5.7** separately from **SC 2.5.1**.
  4. **Canvas panning:** `packages/lixsketch/src/core/ZoomPan.js` engages `#freehand-canvas` on `mousedown` (`isPanningToolActive`, middle-button, or `Space`+drag) and shifts `currentViewBox` (`panStart`) until `mouseup`; `packages/lixsketch/src/core/EventDispatcher.js` edge auto-scroll runs only while `buttons & 1` is held.
  5. **Split-pane adjustment:** `src/components/docs/SplitLayout.jsx` engages the divider element on `onMouseDown` and drags `ratio` (`0.35`–`0.65`) on `mousemove` until `mouseup`, with no single-pointer click adjustments on the divider (aside from full mode tabs in `Header.jsx`).
- **Proposed design target (pending mentor sign-off):** Evaluate per-operation **single-pointer, non-dragging** controls (none currently implemented): click-based directional move buttons or X/Y coordinate steppers (including post-creation `FreehandStroke` transforms); numeric dimension inputs or increment/decrement steppers for resize/rotation; click-to-place default dimensions for geometric shapes and sequential source/destination clicks for arrows and straight lines (click start point/shape -> move without holding -> click end point/shape); click-based directional pan step controls or click-to-center navigation alongside `Footer.jsx` zoom buttons; and click-based ratio presets (e.g., `35/65`, `50/50`, `65/35`) or expansion controls on `SplitLayout.jsx`.
- **Verification status:** Live browser and single-pointer assistive testing have **not** been performed.

### 4.1.2 Name, Role, Value

- **Level:** A
- **Observed implementation (code inspection):** `<svg id="freehand-canvas">` has no `role`, `aria-label`, or `aria-roledescription` in either `SVGCanvas.jsx` copy (`src/components/canvas/SVGCanvas.jsx`, `packages/lixsketch/src/react/components/canvas/SVGCanvas.jsx`). Shape `<g>`/`<image>`/`<text>` DOM nodes across `packages/lixsketch/src/shapes/*.js` expose no ARIA roles, computed accessible names, selection state, `parentFrame` containment, or arrow relationships. Only `ImageShape.showAIBadge()` (`packages/lixsketch/src/shapes/ImageShape.js`) sets `aria-label`/`<title>` on its synthetic-media badge.
- **Proposed design target (pending mentor sign-off):** Define a pure semantic accessibility model (`SceneAccessibilityModel` proposal, Section 5) and UI bridge exposing consistent `role`, accessible `name`, `description`, selection state, `Frame` containment, and arrow bindings—exact ARIA architecture pending mentor sign-off.
- **Verification status:** Live browser accessibility-tree inspection and screen-reader testing have **not** been performed.

### 4.1.3 Status Messages

- **Level:** AA
- **Observed implementation (code inspection):** Visual toasts exist for select actions (grouping, style copy, ruler toggle), while selection changes, shape traversal, nudging, layer ordering, deletion, zoom changes, and connection prompts do not dispatch `aria-live` status announcements across `src/hooks/useKeyboardShortcuts.js`, `packages/lixsketch/src/EngineShortcuts.js`, or `packages/lixsketch/src/core/CanvasCommands.js`.
- **Proposed design target (pending mentor sign-off):** Add a polite `aria-live="polite"` / `role="status"` announcer messaging focus/selection changes, connection workflow prompts, deletions, and structural updates without flooding rapid nudges.
- **Verification status:** Live browser screen-reader live-region verification has **not** been performed.
  - Individual tool listeners (`packages/lixsketch/src/tools/arrowTool.js`, `UndoRedo.js`, etc.)
- **Pure scene data models:**
  - `packages/lixsketch/src/mcp/scene.js` (MCP headless scene schema, `validateScene`, `applyScenePatch`)
  - `packages/lixsketch/src/core/collab/SceneDoc.js` (OT flat records, `sceneRecords`, `docToScene`)
  - `packages/lixsketch/src/core/SceneAccessibilityModel.js` *(added in Phase A)*

---

## 2. WCAG Baseline Audit (2.1.1, 2.4.3, 2.4.7, 4.1.2, 4.1.3)

| Success Criterion | Level | Current Baseline State | Observed Evidence | Target Baseline Requirement |
| :--- | :--- | :--- | :--- | :--- |
| **2.1.1 Keyboard** | A | **Partial (post-selection only).** Once selected by pointer (or `Ctrl+A`), shapes can be nudged (`Arrow*` / `Shift+Arrow*`), reordered (`Ctrl+[/]`), labeled (`Enter`), duplicated (`Ctrl+D`), styled (`Ctrl+Alt+C/V`), grouped (`Ctrl+G`), and deleted (`Delete`/`Backspace`). **No keyboard path exists to reach, cycle, select, or connect individual shapes without a mouse.** | `CanvasCommands.js`, `EngineShortcuts.js`, `useKeyboardShortcuts.js`, `arrowTool.js` (`Ctrl+D` detach collides with Duplicate) | Non-trapping shortcuts to reach/select shapes in reading order, follow/initiate arrow connections (`source -> target`), edit/delete, and avoid existing shortcut collisions. |
| **2.4.3 Focus Order** | A | **Fails on canvas.** App chrome (`Toolbar.jsx`, `AppMenu.jsx`, `Header.jsx`) uses roving `tabindex` and arrow/Home/End navigation, but `#freehand-canvas` is absent from the tab order (`tabIndex` unset) and shapes expose no focus sequence. `Escape` drops `currentShape` without restoring focus cleanly. | `SVGCanvas.jsx` (both copies), `Toolbar.jsx`, `Header.jsx` | Canvas region participates as a single tab stop; an accessible shape-tree mirror exposes a deterministic hierarchical reading order (Frames before children; top-to-bottom row bands, left-to-right) with roving `tabindex` so `Tab` never traps focus (**2.1.2**). |
| **2.4.7 Focus Visible** | AA | **Fails on canvas.** Toolbar and header buttons style `:focus-visible` via `.lixsketch-tool-btn:focus-visible` (`styles.css`) and Tailwind `focus-visible:ring-2`. `<svg id="freehand-canvas">` has no `:focus-visible` styling, and off-screen keyboard-traversed shapes would not be brought into view. `biome.jsonc` sets `a11y` rules (`useButtonType`, `useAltText`, `useValidAriaValues`, `noSvgWithoutTitle`, `useSemanticElements`) to `"info"`. | `packages/lixsketch/src/react/styles.css`, `src/app/globals.css`, `SVGCanvas.jsx`, `biome.jsonc` | Visible high-contrast focus indicator on the canvas region and active focused shape, paired with viewport pan-into-view when focusing off-screen shapes. |
| **4.1.2 Name, Role, Value** | A | **Fails on canvas.** `<svg id="freehand-canvas">` has no `role`, `aria-label`, or `aria-roledescription`. Individual `<g>`/`<image>`/`<text>` shape elements expose no ARIA role, computed accessible name, selection state, containment hierarchy (`parentFrame`), or connection relationships. Only `ImageShape.showAIBadge()` sets `aria-label`/`<title>` on its synthetic-media badge. | `SVGCanvas.jsx` (both copies), `packages/lixsketch/src/shapes/*.js`, `ImageShape.js` | Semantic DOM shape-tree mirror backed by `SceneAccessibilityModel.js` providing consistent `role`, accessible `name`, `description` (geometry/bounds/tags), selection state (via `role="tree"` / `role="treeitem"` with `aria-selected`), Frame parent-child structure, and arrow bindings. |
| **4.1.3 Status Messages** | AA | **Fails on canvas.** Visual toasts exist for select actions (grouping, style copy, ruler toggle), but selection changes, shape focus traversal, nudging, layer changes, deletion, zoom changes, and connection prompts emit zero `aria-live` announcements. | `useKeyboardShortcuts.js`, `EngineShortcuts.js`, `CanvasCommands.js` | Dedicated polite `aria-live="polite"` / `role="status"` live region announcing focus/selection changes, connection workflow prompts, deletions, and structural updates without flooding rapid nudges. |

---

## 3. Current Keyboard Accessibility Gaps & Conflicts

1. **Unreachable shapes & disconnected workflow:**
   - Users must click to select a shape or drag-draw an arrow between endpoints (`arrowTool.js`). While `FindBar` (`Ctrl+F` -> `SceneSerializer.findTextOnCanvas`) can locate shapes that contain `<text>`/`<tspan>`/`foreignObject` or `frameName`, shapes without text (rectangles, circles, arrows, lines, icons, images, freehand strokes) cannot be reached by keyboard at all.
2. **Focus trap hazard if `Tab` is overloaded naively:**
   - Directly making every SVG `<g>` `tabindex="0"` would force users to tab through dozens or hundreds of diagram nodes to cross the canvas, and could interfere with drag handlers, `Frame` `clipGroup` clipping, and imperative SVG `viewBox` updates.
3. **Existing keyboard listener conflicts & unguarded listeners:**
   - `packages/lixsketch/src/tools/arrowTool.js` registers a global `keydown` handler for `Ctrl+D` (`detachSelectedArrow`), colliding with Duplicate (`Ctrl+D`) in `useKeyboardShortcuts.js` and `EngineShortcuts.js` (also documented as `Ctrl+D` in `src/components/modals/CommandPalette.jsx`).
   - `packages/lixsketch/src/core/UndoRedo.js` registers a global `keydown` handler for `Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z` without checking `isTypingTarget` (`input`, `textarea`, `contentEditable`) or active UI controls.
   - Individual tool modules (`arrowTool.js`, `circleTool.js`, `frameTool.js`, `freehandTool.js`, `iconTool.js`, `imageTool.js`, `lineTool.js`) attach separate `Delete` listeners on `document` alongside centralized deletion in `Selection.js`, `EngineShortcuts.js`, and `useKeyboardShortcuts.js`.
   - `packages/lixsketch/src/EngineShortcuts.js` and `src/hooks/useKeyboardShortcuts.js` maintain parallel shortcut handlers, while `src/components/canvas/SVGCanvas.jsx` and `packages/lixsketch/src/react/components/canvas/SVGCanvas.jsx` mirror the canvas wrapper. Any future accessibility changes must keep both layers consistent.
4. **Already-claimed keys constraining navigation design:**
   - Unmodified single keys claimed in `SHORTCUT_MAP` / hooks: `a b d e f h i k l o p q r s t v w`, digits `0 1 2 4 5 6 7 8 9`, `?`, `Space`, `Enter`, `Delete`, `Backspace`, `Escape`, and `ArrowUp/Down/Left/Right` (plus `Shift+Arrow*` for nudging).
   - Plain `]` / `[` (without `Ctrl`) and plain `c` (without `Ctrl`/`Alt`) are currently unclaimed and align with `Ctrl+]`/`Ctrl+[` layer shortcuts as **candidate proposals** for mentor review.
5. **Pointer dragging workflows (`SC 2.5.7`) & path-based gestures (`SC 2.5.1`):**
   - Operations matching W3C's dragging-movement definition lack single-pointer, non-dragging alternatives under **SC 2.5.7**, while path-dependent ordinary freehand stroke creation falls under **SC 2.5.1** without automatically triggering SC 2.5.7 merely because the pointer stays down (see Sections [2.5.1](#251-pointer-gestures) and [2.5.7](#257-dragging-movements)). Keyboard shortcuts (**SC 2.1.1**) satisfy neither requirement, and if any operation independently satisfies both definitions, its alternative must be **single-pointer, non-path-based, and non-dragging**.
6. **Focus indicator visibility vs focused user-interface component obscuration risk (WCAG 2.4.7 & 2.4.11):**
   - No visible focus indicator exists yet for canvas shapes (Section [2.4.7](#247-focus-visible)), floating overlays overlap full-viewport `#freehand-canvas` without safe-inset panning, and `SplitLayout.jsx` crops the SVG in `split` mode (Section [2.4.11](#2411-focus-not-obscured)). Placing DOM focus onto a clipped `sr-only` `treeitem` also makes that hidden `treeitem` (`document.activeElement`) the focused user-interface component separate from any SVG focus ring, leaving an unresolved **SC 2.4.11** risk requiring mentor review and live browser verification (Section 5.1; no pass/fail claim before testing).
   - `packages/lixsketch/src/EngineShortcuts.js` and `src/hooks/useKeyboardShortcuts.js` maintain parallel shortcut handlers, while `src/components/canvas/SVGCanvas.jsx` and `packages/lixsketch/src/react/components/canvas/SVGCanvas.jsx` mirror the canvas wrapper. Accessibility changes must keep both layers consistent.
4. **Already-claimed keys constraining navigation design:**
   - Unmodified single keys claimed in `SHORTCUT_MAP` / hooks: `a b d e f h i k l o p q r s t v w`, digits `0 1 2 4 5 6 7 8 9`, `?`, `Space`, `Enter`, `Delete`, `Backspace`, `Escape`, and `ArrowUp/Down/Left/Right` (plus `Shift+Arrow*` for nudging).
   - Plain `]` / `[` (without `Ctrl`) and plain `c` (without `Ctrl`/`Alt`) are currently free and align cleanly with `Ctrl+]`/`Ctrl+[` layer shortcuts.

---

## 4. Prior Art Comparison: Excalidraw vs tldraw

| Dimension | Excalidraw | tldraw | Proposed LixSketch Options (For Discussion) |
| :--- | :--- | :--- | :--- |
| **Rendering Surface** | HTML5 `<canvas>` bitmap (no native DOM nodes per shape); accessible React chrome/dialogs; experimental DOM-in-canvas tracked in [`excalidraw#11378`](https://github.com/excalidraw/excalidraw/issues/11378) | DOM/HTML + CSS/SVG shape containers inside editor viewport ([tldraw accessibility docs](https://tldraw.dev/docs/accessibility)) | SVG canvas (`#freehand-canvas`) managed imperatively by `SketchEngine` |
| **Shape Accessibility Tree & Focus Visibility** | No per-shape ARIA DOM tree on the `<canvas>` surface; exported SVGs embedding scene JSON caused screen-reader friction ([`excalidraw#7338`](https://github.com/excalidraw/excalidraw/issues/7338)); open a11y gaps tracked under [`label:a11y`](https://github.com/excalidraw/excalidraw/issues?q=is%3Aissue+label%3Aa11y) | Shape descriptors via `ShapeUtil.getText()`, `ShapeUtil.getAriaDescriptor()` (including media `altText`), and `ShapeUtil.canTabTo()` ([`accessibility.mdx`](https://github.com/tldraw/tldraw/blob/main/apps/docs/content/sdk-features/accessibility.mdx)) | **Candidate architectures (open for mentor choice):** (a) `sr-only` ARIA tree paired with a synchronized visible SVG focus ring on `#freehand-canvas`, (b) a visible shape navigation panel, or (c) direct focusable SVG/overlay shape controls—each backed by proposed `SceneAccessibilityModel` descriptors without touching `clipGroup` or hit-testing |
| **Reading Order** | N/A for per-shape canvas traversal; keyboard workflows center on shortcuts (`?`, `Ctrl+/`, `Alt+Arrow*`) documented in [Excalidraw Docs](https://docs.excalidraw.com/docs) | Row-banded top-to-bottom, left-to-right sequence exposed via `Editor.getCurrentPageShapesInReadingOrder()`, including locked shapes ([tldraw docs](https://tldraw.dev/docs/accessibility)) | **Candidate:** hierarchical reading order (top-level row bands top-to-bottom, left-to-right, with `Frame` containers immediately preceding their ordered children) — pending mentor confirmation |
| **Focus & Tab Model** | Chrome controls focusable; canvas relies on pointer selection and `Ctrl+A` / shortcut palette | `Tab` / `Shift+Tab` traversal across shapes in reading order plus directional/UI keyboard controls ([`accessibility.mdx`](https://github.com/tldraw/tldraw/blob/main/apps/docs/content/sdk-features/accessibility.mdx)) | **Candidate:** **roving `tabindex`** on the chosen semantic shape list/tree (`tabIndex={0}` on active item, `-1` on siblings) + non-trapping `]` / `[` traversal (subject to mentor sign-off) |
| **Announcements** | Chrome action feedback; no live per-shape canvas selection narrator | Visually hidden live region via `DefaultA11yAnnouncer` (`"[description], [shape type]. [position] of [total]"`) + `useA11y()` + `prefers-reduced-motion` ([tldraw docs](https://tldraw.dev/docs/accessibility)) | **Candidate:** name/description formatter feeding a polite `aria-live="polite"` status announcer |
| Dimension | Excalidraw | tldraw | Recommended LixSketch Model |
| :--- | :--- | :--- | :--- |
| **Rendering Surface** | HTML5 `<canvas>` bitmap (no native DOM nodes per shape); accessible React chrome/dialogs; experimental DOM-in-canvas tracked in [`excalidraw#11378`](https://github.com/excalidraw/excalidraw/issues/11378) | DOM/HTML + CSS/SVG shape containers inside editor viewport ([tldraw accessibility docs](https://tldraw.dev/docs/accessibility)) | SVG canvas (`#freehand-canvas`) managed imperatively by `SketchEngine` |
| **Shape Accessibility Tree** | No per-shape ARIA DOM tree on the `<canvas>` surface; exported SVGs embedding scene JSON caused screen-reader friction ([`excalidraw#7338`](https://github.com/excalidraw/excalidraw/issues/7338)); open a11y gaps tracked under [`label:a11y`](https://github.com/excalidraw/excalidraw/issues?q=is%3Aissue+label%3Aa11y) | Shape descriptors via `ShapeUtil.getText()`, `ShapeUtil.getAriaDescriptor()` (including media `altText`), and `ShapeUtil.canTabTo()` ([`accessibility.mdx`](https://github.com/tldraw/tldraw/blob/main/apps/docs/content/sdk-features/accessibility.mdx)) | Visually hidden (`sr-only`) semantic **ARIA shape-tree mirror** synchronized from `SceneAccessibilityModel.js` so SVG rendering, `clipGroup`, and hit-testing remain untouched |
| **Reading Order** | N/A for per-shape canvas traversal; keyboard workflows center on shortcuts (`?`, `Ctrl+/`, `Alt+Arrow*`) documented in [Excalidraw Docs](https://docs.excalidraw.com/docs) | Row-banded top-to-bottom, left-to-right sequence exposed via `Editor.getCurrentPageShapesInReadingOrder()`, including locked shapes ([tldraw docs](https://tldraw.dev/docs/accessibility)) | Hierarchical reading order: top-level shapes ordered by transitive row bands (top-to-bottom, left-to-right), with `Frame` containers immediately preceding their ordered children |
| **Focus & Tab Model** | Chrome controls focusable; canvas relies on pointer selection and `Ctrl+A` / shortcut palette | `Tab` / `Shift+Tab` traversal across shapes in reading order plus directional/UI keyboard controls ([`accessibility.mdx`](https://github.com/tldraw/tldraw/blob/main/apps/docs/content/sdk-features/accessibility.mdx)) | **Roving `tabindex`** on the shape-tree mirror (`tabIndex={0}` on active item, `-1` on siblings) + non-trapping `]` / `[` traversal (keeps `Tab` exiting cleanly per WCAG 2.1.2 and leaves `Arrow*` free for nudge) |
| **Announcements** | Chrome action feedback; no live per-shape canvas selection narrator | Visually hidden live region via `DefaultA11yAnnouncer` (`"[description], [shape type]. [position] of [total]"`) + `useA11y()` + `prefers-reduced-motion` ([tldraw docs](https://tldraw.dev/docs/accessibility)) | Shared `SceneAccessibilityModel` name/description builder feeding a polite `aria-live="polite"` status announcer |

### Authoritative References

- **Excalidraw:**
  - Repository: https://github.com/excalidraw/excalidraw
  - Documentation hub: https://docs.excalidraw.com/docs
  - Accessibility issue tracker (`label:a11y`): https://github.com/excalidraw/excalidraw/issues?q=is%3Aissue+label%3Aa11y
  - Screen-reader issue with SVG embedded payloads: https://github.com/excalidraw/excalidraw/issues/7338
  - HTML-in-Canvas accessibility tree exploration: https://github.com/excalidraw/excalidraw/issues/11378
- **tldraw:**
  - Accessibility documentation: https://tldraw.dev/docs/accessibility
  - SDK accessibility documentation source (`accessibility.mdx`): https://github.com/tldraw/tldraw/blob/main/apps/docs/content/sdk-features/accessibility.mdx
  - Repository (`DefaultA11yAnnouncer`, `Editor.getCurrentPageShapesInReadingOrder`, `ShapeUtil`): https://github.com/tldraw/tldraw
- **W3C WCAG 2.2 & WAI-ARIA Specifications (reference targets for upcoming phases):**
  - WCAG 2.2 Specification: https://www.w3.org/TR/WCAG22/
  - Understanding SC 2.4.7 Focus Visible: https://www.w3.org/WAI/WCAG22/Understanding/focus-visible.html
  - Understanding SC 2.4.11 Focus Not Obscured (Minimum): https://www.w3.org/WAI/WCAG22/Understanding/focus-not-obscured-minimum.html
  - Understanding SC 2.5.1 Pointer Gestures: https://www.w3.org/WAI/WCAG22/Understanding/pointer-gestures.html
  - Understanding SC 2.5.7 Dragging Movements: https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html
- **W3C WAI-ARIA Specifications (for role & attribute validation):**
  - WAI-ARIA 1.2 (`tree`, `treeitem`, `figure`, `group`, `note`, `img`, `region`, `aria-selected`, `aria-current`, `aria-pressed`): https://www.w3.org/TR/wai-aria-1.2/
  - WAI-ARIA Graphics Module 1.0 (`graphics-document`, `graphics-object`, `graphics-symbol`): https://www.w3.org/TR/graphics-aria-1.0/
  - WAI-ARIA 1.3 (`code` role `Name From: prohibited` constraint): https://www.w3.org/TR/wai-aria-1.3/

---

## 5. Proposed Scene Accessibility Model & Mentor Discussion Topics

> **Status:** Everything in this section describes a **proposed design** to review with `@ez-vivek`, `@divyanshuj91`, and maintainers before implementation code lands. Exact metadata fields, ARIA mirror pattern, traversal rules, and snapshot immutability behavior are open for agreement.

### 5.1 Candidate Scene Metadata & ARIA Role Mapping (Pending Mentor Approval)

To avoid duplicating screen-reader formatting across React components and imperative engine tools, one candidate approach is a pure descriptor builder (`packages/lixsketch/src/core/SceneAccessibilityModel.js`) producing normalized metadata per shape: canonical `bounds` (`{ x, y, width, height }`), `role`, `roleLabel`, extracted `label`/`alt` text (without leaking SVG markup or raw `data:` image URLs), computed accessible `name`, `description`, `zIndex`, `readingOrder`, `depth`, `locked`, `language` (for `code`), `arrowheads`, and structural `relationships`. **All field names and role choices below are candidates for mentor review:**

**Candidate Role & Label Mapping (Open for Discussion):**

| Shape / Variant | Candidate `role` | Candidate `roleLabel` | Candidate Rationale (WAI-ARIA 1.2 / Graphics Module 1.0) |
## 5. ARIA Role Mapping, Reading-Order Tie-Breaking, and Immutability Contracts

### 5.1 Shape ARIA Role Mappings (`SceneAccessibilityModel.js`)

| Shape / Variant | `role` | `roleLabel` | Rationale (WAI-ARIA 1.2 / Graphics Module 1.0) |
| :--- | :--- | :--- | :--- |
| `rectangle`, `circle`, `line`, `arrow`, `freehandStroke` | `graphics-symbol` | `Rectangle`, `Circle`, `Line`, `Arrow`, `Freehand stroke` | Atomic vector symbols (`graphics-aria-1.0`); no required context role, supports `Name From: author`, and keeps internal RoughJS stroke/fill paths presentational. |
| `frame` (default, `_diagramType` / `diagram`, `web-embed`) | `group` | `Frame`, `Diagram frame`, `Embedded web frame` | Avoids `region` landmark bloat in screen-reader landmark rotors (many frames/subgraphs exist per diagram) while exposing containment hierarchy and supporting `aria-label`. |
| `code` | `figure` | `Code block` | Avoids `region` landmark bloat and avoids WAI-ARIA 1.3 `role="code"` (`Name From: prohibited`, which forbids `aria-label`). WAI-ARIA 1.2 `figure` explicitly covers code snippets and supports `Name From: author`. |
| `text` | `note` | `Text` | Non-landmark annotation role supporting `Name From: author` (`aria-label`) in WAI-ARIA 1.2/1.3. |
| `image` (default, `graph`, `aiGenerated`) | `img` | `Image`, `Graph`, `AI-generated image` | Standard graphic role with `Name From: author` (`altText` / `ariaLabel` / synthetic-media label). |
| `icon` | `img` | `Icon` | Atomic graphical icon with `Name From: author`. |

> **Candidate Focus & DOM Mirror Architecture Comparison (Open for Mentor Sign-Off):**
>
> **Core design question:** *If an interactive `treeitem` is visually hidden with `sr-only` styling, how will keyboard users see the corresponding focus state on the actual canvas?* Moreover, **`document.activeElement` identifies the DOM focus target, while WCAG SC 2.4.11 evaluates visibility of the focused user-interface component**. When an `sr-only` `treeitem` receives DOM focus, **that clipped or visually hidden `treeitem` remains the focused user-interface component (the `treeitem`)**. Because **SC 2.4.11** evaluates whether the *focused user-interface component itself* is not entirely hidden by author-created content—not merely whether a separate visual focus indicator is drawn elsewhere—Option A carries an **unresolved architectural risk requiring mentor review and live browser verification**. Three candidate architectures are compared below—**none is finalized or claimed WCAG-conformant (passing or failing) without browser verification**:
>
> | Candidate Focus Architecture | Sighted Focus Indicator (`2.4.7`) & Focused User-Interface Component Risk (`2.4.11`) | Screen-Reader & Engineering Trade-offs |
> | :--- | :--- | :--- |
> | **Option A: Visually hidden (`sr-only`) semantic tree + synchronized visible SVG focus indicator on `#freehand-canvas`** | Moving DOM focus onto a [`role="tree"`](https://www.w3.org/TR/wai-aria-1.2/#tree) / [`role="treeitem"`](https://www.w3.org/TR/wai-aria-1.2/#treeitem) mirror node triggers a synchronized high-contrast SVG focus ring drawn around the corresponding shape on `#freehand-canvas` and pans the shape clear of floating overlays. **Critical distinction:** while that synchronized SVG ring may provide a visible focus indicator relevant to **SC 2.4.7**, `document.activeElement` identifies the clipped/visually hidden `sr-only` `treeitem` as the **focused user-interface component (the `treeitem`)**. Drawing the SVG ring **does not automatically demonstrate** that the focused `treeitem` meets **SC 2.4.11**, because SC 2.4.11 evaluates visibility of the focused user-interface component rather than only a separate focus indicator; Option A is neither claimed to pass nor to fail without browser verification. | Keeps canvas chrome uncluttered and aligns with WAI-ARIA 1.2 [`aria-selected`](https://www.w3.org/TR/wai-aria-1.2/#aria-selected) semantics (`treeitem` supports `aria-selected`). **Unresolved risk:** clipped `1x1` bounds of the focused user-interface component (the `treeitem` at `document.activeElement`) diverge from visual SVG shape bounds, affecting **SC 2.4.11** interpretation, browser scroll-into-view, screen magnifiers, and voice/focus-tracking AT; requires mentor review and live browser verification. |
> | **Option B: Visible shape navigation panel (toggleable or docked outline list)** | Users navigate visible shape controls inside a rendered UI panel whose focused row (`document.activeElement`) renders native `:focus-visible` outlines (`2.4.7`) directly on that unclipped, visible user-interface component, while highlighting/panning the paired canvas shape clear of panel and chrome overlays (`2.4.11`). | `document.activeElement` coincides with a visible user-interface component, helping keep **2.4.7** and **2.4.11** observations aligned for browsers, magnifiers, and AT without off-screen clipping tricks (still unverified in live browser/AT testing). **Trade-off:** consumes viewport area over smaller screens and locates initial keyboard shape traversal inside panel chrome rather than on the SVG canvas itself. |
> | **Option C: Direct focusable SVG/overlay controls or `aria-activedescendant` (or mentor-approved alternative)** | Either focusable SVG/HTML overlay wrappers sit at the visual shape bounds (making the visible shape control at `document.activeElement` the focused user-interface component for **2.4.7** and **2.4.11**), or `#freehand-canvas` acts as the focus target using `aria-activedescendant` paired with a rendered SVG focus ring and safe-inset viewport pan. | Co-locates focus or active-descendant visual geometry with the canvas shape so magnifiers and bounding-box checks align with what sighted users see (not declared WCAG-conformant prior to browser/AT validation). **Trade-off:** direct per-shape `tabindex` risks `Tab` overload (**2.4.3** / **2.1.2**) or hit-testing/drag interference with `RoughJS` and `Frame` `clipGroup`, while `aria-activedescendant` support across screen readers and SVG requires live browser and AT testing across `src/` and `packages/lixsketch/src/react/`. |
>
> - **ARIA selection & cursor states (applicable across mirror/tree candidates):**
>   - [`aria-current`](https://www.w3.org/TR/wai-aria-1.2/#aria-current) identifies the active traversal cursor rather than canvas multi-selection (though both can coexist on a `treeitem`), whereas [`aria-pressed`](https://www.w3.org/TR/wai-aria-1.2/#aria-pressed) belongs only on toggle buttons.
>   - Future UI state should separate **(1) keyboard focus** (`document.activeElement` / visual focus indicator), **(2) traversal cursor** (`aria-current`), and **(3) canvas selection** (`aria-selected` synced with `currentShape` / `MultiSelection`).

**Open Questions for Mentors (Focus Architecture, Metadata & SC 2.5.1 / 2.5.7 Scope):**
1. **Canvas Focus Visibility & `sr-only` User-Interface Component Risk (`2.4.7` / `2.4.11`):** Because `document.activeElement` identifies the clipped/visually hidden `sr-only` `treeitem` as the focused user-interface component (even when a synchronized SVG focus ring is drawn for **SC 2.4.7**), leaving **SC 2.4.11** unresolved without live browser testing, which focus architecture should we pursue after mentor review: **Option A** (`sr-only` tree + synchronized SVG ring), **Option B** (visible shape navigation panel), **Option C** (direct focusable SVG/overlay controls or `aria-activedescendant`), or another mentor-approved focus pattern?
2. **Metadata verbosity:** Should default accessible `description` strings always speak world coordinates and dimensions (e.g., `at (x, y), W by H`), or reserve raw coordinates for a verbose/inspect command while keeping traversal announcements focused on label, role, containment, and connections?
3. **Runtime bounds for text/code:** When measuring live `text` and `code` shapes at runtime, should a future UI bridge inject DOM `getBBox()` measurements when available, or rely on pure character-width estimation?
4. **SC 2.5.1 / SC 2.5.7 Single-Pointer Scope:** Remembering that SC 2.5.1 (single-pointer alternative without a path-based gesture) and SC 2.5.7 (single-pointer alternative without dragging) apply independently—and if both apply to a given interaction, the alternative must meet both rules (**single-pointer, non-path-based, and non-dragging**), while keyboard shortcuts (**2.1.1**) satisfy neither—which controls should be scoped into upcoming phases across canvas and host chrome:
   - Under **SC 2.5.7**, shape movement (including existing `FreehandStroke` shapes) via click-based directional move controls?
   - Under **SC 2.5.7**, shape resizing/rotation (including existing `FreehandStroke` shapes) via numeric dimension inputs or step buttons?
   - Under **SC 2.5.7**, arrow and straight-line creation (`arrowTool.js`, `lineTool.js`, and `Shift` straight segments) via sequential source/destination clicks (non-drag)?
   - Under **SC 2.5.7**, canvas panning via click-based directional pan buttons alongside existing `Footer.jsx` zoom buttons?
   - Under **SC 2.5.7**, `SplitLayout.jsx` adjustment via click-based ratio presets or expansion controls?
   - Under **SC 2.5.1**, explicit essential-exception justification review for unconstrained path-dependent freehand stroke creation (and whether optional click-placed polyline modes should also be offered)?

### 5.2 Proposed Reading Order, Frame/Group Containment & Arrow Relationships

* **Candidate Reading-Order Algorithm (Open for Discussion):**
  * Within each container level (top-level canvas, and children inside each `Frame`), one candidate approach sorts shapes top-to-bottom into transitive horizontal row bands (`y - rowAnchorY <= rowTolerance`, with `24` world units as an initial candidate) so naive pairwise tolerance comparisons do not violate transitivity in `Array.prototype.sort`.
  * Shapes within a band could sort left-to-right (`x`), then top-to-bottom (`y`) on identical `x`.
  * When two shapes overlap at **identical `(x, y)` coordinates**, tying on `zIndex` (ascending source-array position) followed by `id` matches LixSketch's back-to-front paint/stacking order across `LayerOrder.js`, `SceneSerializer.js`, and ascending `@z` in `SceneDoc.js`.
  * *Mentor discussion points:* Should `Frame` children appear inline immediately after their enclosing `Frame` (preorder), or should traversal stay flat at top level until the user explicitly enters a container? Should `rowTolerance` use a fixed candidate value (such as `24` world units) or scale proportionally with shape height? Should overlapping `(x, y)` shapes read back-to-front or front-to-back?
* **Candidate Frame & Group Containment (Open for Discussion):**
  * A pure builder could accept both `parentFrame` (string ID or live object ref) and `Frame` child lists (`containedShapeIDs` / live `containedShapes`) without mutating inputs, guard against self-parenting, non-frame parents, or mutual `Frame` parent cycles, and expose `groupId` / `groupMemberIds`.
  * *Mentor discussion points:* How should multi-shape `groupId` groups behave during keyboard traversal (step shape-by-shape with group context announced, vs treating the group as one focus stop until entered)?
* **Candidate Arrow Relationships (Open for Discussion):**
  * One candidate design normalizes both serialized bindings (`startBinding`/`endBinding`, `startAttachmentID`/`endAttachmentID`) and runtime attachments (`attachedToStart`/`attachedToEnd`) via `ArrowHeads.js` into bidirectional adjacency (`incomingArrowIds`, `outgoingArrowIds`, `connectedShapeIds`) and readable arrow names (`"Arrow: reads, from Client App to Cache"`).
  * *Mentor discussion points:* When an arrow endpoint references a deleted or missing `shapeID`, should traversal/descriptions treat that binding as unbound (`null`) or preserve a `"disconnected"` / dangling warning?

### 5.3 Proposed Snapshot Immutability & Performance Trade-offs

* **Candidate constraint:** Keep all descriptor and traversal helpers **pure and non-mutating** on live engine shape objects, saved `.lixsketch` v1 scenes, and `SceneDoc` OT docs (no `window`, `document`, DOM, or RoughJS globals).
* One candidate option is returning **deeply frozen snapshot trees** (`Object.freeze` recursively across model, `bounds`, `nodes`, `roots`, `nodesById`, `readingOrderIds`, `connections`, and `relationships`) so UI consumers cannot mutate shared metadata accidentally.
* *Mentor discussion point:* Is recursive deep-freezing desirable across large scenes (e.g., 2,000+ shapes), or should `SketchEngine` opt for shallow/structural sharing or incremental per-shape caching instead to minimize allocation overhead during rapid drag/nudge updates?

---

## 6. Design Considerations for Issue #235 (MCP Scene Model)

Issue [#235](https://github.com/elixpo/sketch.elixpo/issues/235) (*LixSketch collaborative agent editing: rebase, diffs and a diagram benchmark*) operates over the same `.lixsketch` v1 scene schema and OT normalization (`packages/lixsketch/src/core/collab/SceneDoc.js`):

* **Current MCP Boundary (`mcp/scene.js` remains untouched):**
  * Because the MCP connector is currently marked *"coming soon"*, **`packages/lixsketch/src/mcp/scene.js` stays completely untouched** in this baseline and no MCP refactoring or integration has been implemented.
* **Future Design Considerations (Pending Mentor Agreement):**
  * **Shared schema:** Both canvas accessibility (`#213`) and headless agent editing (`#235`) read the same shape fields (`shapeID`, `type`/`shapeName`, `parentFrame`, `containedShapeIDs`, `groupId`, arrow `startBinding`/`endBinding`/`startAttachmentID`/`endAttachmentID`, labels/text, `docBlockIds`, and `link`).
  * **Possible future shared geometry and markup-text helpers:** Today, `packages/lixsketch/src/mcp/scene.js` maintains its own `shapeBounds`, `getSceneBounds`, and `extractText` functions, while `ViewportMath.unionBounds` lives in `packages/lixsketch/src/core/`. Once the accessibility scene model design is finalized with mentors and MCP work is active again, maintainers may evaluate whether canonical bounds (`shapeBounds`, `getSceneBounds`) and markup text extraction (including nested `<tspan>` lines in `text`/`code` shapes) should live in a shared pure `core/` helper imported by both `core/` and `mcp/scene.js`.
  * **Future graph/containment reuse:** A normalized, non-mutating relationship tree (containment, reading order, bidirectional arrow edges) could similarly inform future `#235` tasks (`canvas_diff`, structural diagram benchmarks) without re-implementing graph/containment logic inside `mcp/`.
  * **Layering principle:** Any future core accessibility module under `packages/lixsketch/src/core/` should keep zero DOM, `window`, or RoughJS dependencies so it remains cleanly layered below higher-level consumers such as `packages/lixsketch/src/mcp/`.

---

## 7. Proposed Phased Rollout Plan (For Mentor Review)

* **Docs Baseline (Current Documentation-Only PR):** Land `docs/accessibility-canvas-baseline.md` to establish the compact WCAG 2.2 baseline summary and per-criterion assessments (**2.1.1, 2.4.3, 2.4.7, 2.4.11, 2.5.1, 2.5.7, 4.1.2, 4.1.3**), focus architecture trade-offs (**2.4.7** vs **2.4.11**), prior art, open mentor questions, and `#235` design considerations (`packages/lixsketch/src/mcp/scene.js` and engine source files remain untouched).
* **Proposed Phase 1 — Pure Accessibility Scene Model (Held Pending Mentor Sign-Off):** Implement `packages/lixsketch/src/core/SceneAccessibilityModel.js` and focused Node/Vitest unit tests without modifying `packages/lixsketch/src/mcp/scene.js`, reflecting mentor decisions on roles, metadata verbosity, reading order, relationships, and snapshot immutability.
* **Proposed Phase 2 — Focus Architecture, Visible Focus & Safe Viewport Pan (Pending Mentor Sign-Off):** Implement the mentor-approved focus architecture (Option A, B, or C in Section 5.1, resolving Option A's unresolved **SC 2.4.11** focused user-interface component risk if selected) with visible high-contrast focus styling (**SC 2.4.7**), canvas region semantics and non-trapping reading-order traversal (candidate `]` / `[` and scoped `Home` / `End` under **SC 2.1.1 / 2.4.3**), and overlay-safe viewport pan-into-view (**SC 2.4.11**) across `src/` and `packages/lixsketch/src/react/`, followed by live browser verification.
* **Proposed Phase 3 — Keyboard Connection (SC 2.1.1), Single-Pointer Alternatives (SC 2.5.1 / 2.5.7) & Listener Cleanup (Pending Mentor Sign-Off):**
  * *SC 2.1.1 keyboard work:* Add keyboard shape connection (candidate `c` -> select target -> `Enter`), resolve `arrowTool.js`'s `Ctrl+D` detach collision with Duplicate, and add typing-target guards to `UndoRedo.js`.
  * *SC 2.5.1 / 2.5.7 single-pointer work (independent of SC 2.1.1 keyboard shortcuts):* For **SC 2.5.7** dragging movements, add mentor-scoped **single-pointer, non-dragging** alternatives—such as click-based directional move/pan controls, numeric or step resize/rotate inputs (including post-creation `FreehandStroke` transforms), sequential source/destination clicks for arrows/straight lines, and click presets/expansion buttons on `SplitLayout.jsx`. For **SC 2.5.1** path-dependent freehand creation, document any justified essential rationale or scope optional discrete click-placed polyline/polygon modes that satisfy both **SC 2.5.1** and **SC 2.5.7** if both apply, and verify all pointer modes in live browser testing.
* **Proposed Phase 4 — Live Announcements (SC 4.1.3), Shortcut Reference & Screen-Reader / AT Verification (Pending Mentor Sign-Off):** Add an `aria-live="polite"` status announcer (`CanvasCommands.js`, `EngineShortcuts.js`, `useKeyboardShortcuts.js`), document approved shortcuts in `src/components/modals/CommandPalette.jsx`, and perform live browser + assistive-technology validation (NVDA, VoiceOver, and pointer-assistive interactions).
> **Phase B Mirror Selection Note:**
> - **Recommended selectable tree pattern:** Per WAI-ARIA 1.2 ([`aria-selected`](https://www.w3.org/TR/wai-aria-1.2/#aria-selected)), `aria-selected` is only valid on `gridcell`, `option`, `row`, `tab`, `columnheader`, `rowheader`, and `treeitem` (not on document/graphic roles such as `graphics-symbol`, `group`, `figure`, `note`, or `img`). When Phase B implements selectable items in the DOM shape-tree mirror, use a [`role="tree"`](https://www.w3.org/TR/wai-aria-1.2/#tree) container with [`role="treeitem"`](https://www.w3.org/TR/wai-aria-1.2/#treeitem) nodes carrying `aria-selected` (exposing `node.roleLabel` in the accessible name or `aria-roledescription`, and Frame containment via `aria-owns` / nested tree groups).
> - **Why `aria-current` and `aria-pressed` are not substitutes for selection:**
>   - Per WAI-ARIA 1.2 ([`aria-current`](https://www.w3.org/TR/wai-aria-1.2/#aria-current)), `aria-current` identifies the *current* item within a container or set of related elements (e.g., active navigation step or location) and is explicitly distinct from `aria-selected`; both can coexist on a `treeitem` with different meanings, so `aria-current` is not a generic replacement for selection state.
>   - Per WAI-ARIA 1.2 ([`aria-pressed`](https://www.w3.org/TR/wai-aria-1.2/#aria-pressed)), `aria-pressed` is only appropriate when an element is implemented as a toggle `button` (`role="button"` / `<button>`), not on tree items or graphic roles.
> - **Three distinct states to preserve in Phase B:** Keep (1) **keyboard focus** (roving `tabIndex={0}` / `document.activeElement` on the mirror `treeitem`), (2) **current navigation position** (active reading-order traversal cursor, optionally denoted via `aria-current="true"`), and (3) **actual canvas shape selection** (`aria-selected="true" | "false"` synchronized with `currentShape` / `MultiSelection`, where multiple shapes can be selected while focus rests on one item, or focus moves without altering selection) explicitly separated.

### 5.2 Reading-Order Tie-Breaking Contract

- Top-level siblings (and children within each `Frame`) are partitioned into transitive horizontal bands (`y - rowAnchorY <= rowTolerance`, default `24`) and sorted left-to-right (`x`), then top-to-bottom (`y`) on identical `x`.
- When two shapes overlap at **identical `(x, y)` coordinates**, `SceneAccessibilityModel` intentionally breaks ties by `zIndex` (ascending source-array index) with `id` as a final defensive tie-breaker. Across LixSketch (`LayerOrder.js`, `SceneSerializer.js`, and ascending `@z` in `SceneDoc.js`), source-array position is the canonical back-to-front stacking/paint order, so background layers precede foreground overlays deterministically.

### 5.3 Immutability Contract

- Every function in `SceneAccessibilityModel.js` is **pure and non-mutating** on inputs: input scenes, live `Frame`/`Arrow`/shape wrappers, and `SceneDoc` objects are never modified.
- `buildAccessibleSceneTree` returns a **deeply frozen snapshot tree** (`Object.freeze` recursively across the returned model, `bounds`, `nodes`, `roots`, `nodesById`, `readingOrderIds`, `connections`, and `relationships`), ensuring consumers cannot accidentally mutate shared descriptors.

---

## 6. Connection to Issue #235 (Agent Scene Model & Shared Code)

Issue [#235](https://github.com/elixpo/sketch.elixpo/issues/235) (*LixSketch collaborative agent editing: rebase, diffs and a diagram benchmark*) operates over the same `.lixsketch` v1 scene representation used by the MCP server (`packages/lixsketch/src/mcp/scene.js`) and collaboration OT layer (`packages/lixsketch/src/core/collab/SceneDoc.js`):

- **Shared data model:**
  - Shapes in both pipelines share `shapeID`, `type` (`shapeName` at runtime), `parentFrame`, `containedShapeIDs`, `groupId`, arrow bindings (`startAttachmentID`/`startBinding`, `endAttachmentID`/`endBinding`), labels/text (`label`, `frameName`, `mcpText`, `groupHTML`), and `docBlockIds` / `link`.
- **Code shared starting in Phase A (`SceneAccessibilityModel.js`):**
  1. **Single source of geometry (`shapeBounds`, `getSceneBounds`):** Previously private/duplicated inside `packages/lixsketch/src/mcp/scene.js`, bounding-box calculation now lives in pure `packages/lixsketch/src/core/SceneAccessibilityModel.js` (reusing `ViewportMath.unionBounds`) and is imported and re-exported by `mcp/scene.js`. Both MCP layout/preview/diffing (`#235`) and keyboard traversal / viewport pan-into-view (`#213`) compute identical bounds.
  2. **Single markup text extractor (`extractMarkupText`):** Shared between `mcp/scene.js` (for text updates and bounds estimation) and `SceneAccessibilityModel.js` (for accessible shape names and summaries), including nested `<tspan>` handling for syntax-highlighted code blocks.
  3. **Normalized relationship & reading-order model (`buildAccessibleSceneTree`):** Produces pure, deeply frozen nodes containing `parentFrameId`, ordered `childIds`, bidirectional arrow `incomingArrowIds`/`outgoingArrowIds`/`connectedShapeIds`, group siblings, and deterministic reading order. Future `#235` work (`canvas_diff`, structural diagram benchmarks checking edge connectivity and containment) can query this same pure model instead of re-deriving containment or graph edges.
- **Layering guarantee:** `SceneAccessibilityModel.js` sits in `packages/lixsketch/src/core/` with **zero DOM, `window`, or RoughJS globals**, below `packages/lixsketch/src/mcp/`, matching how `mcp/scene.js` already imports `core/ArrowHeads.js`.

---

## 7. Phased Rollout Plan (Beyond Phase A)

* **Phase A (this baseline):** Baseline documentation (`docs/accessibility-canvas-baseline.md`), pure shared `SceneAccessibilityModel.js` wired with `mcp/scene.js`, and unit tests (`scene-accessibility-model.test.js`).
* **Phase B (next PR step):** Canvas root ARIA semantics & focus ring (`SVGCanvas.jsx` in both `src/` and `packages/lixsketch/src/react/`), DOM shape-tree mirror, `]`/`[` & `Home`/`End` traversal, and off-screen pan-into-view.
* **Phase C:** Keyboard shape connection workflow (`c` -> target -> `Enter`) and cleanup of the `arrowTool.js` `Ctrl+D` conflict + `UndoRedo.js` typing guard.
* **Phase D:** Polite `aria-live` announcer (`CanvasCommands.js` / `EngineShortcuts.js` / `useKeyboardShortcuts.js`) and `CommandPalette.jsx` shortcut documentation.
