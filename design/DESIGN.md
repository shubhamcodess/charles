# Design guide

The look and the rules for every product app UI built from this folder. Any screen, in any product that
uses it, follows this guide. It is product-neutral on purpose: no product name appears in a token, a class
or a rule, so another product can copy `design/` unchanged.

The visual base is the Decoy site (`shubhamcodess/rundecoy`, `src/styles/global.css` and its components),
adapted from a marketing page to a dense, working app.

| File | What it is |
|---|---|
| `tokens.json` | Source of truth for every token: primitives, global scales, light and dark themes |
| `tokens.css` | Generated CSS custom properties. Never edit by hand |
| `build-tokens.mjs` | `node design/build-tokens.mjs` regenerates `tokens.css`; `--check` fails if it is stale (run it in CI) |
| `icons/` | Custom icons the icon set lacks: `ai-mark.svg`. React copies live in each app (`ui/AiMark.tsx`) |
| `demo.html` | Reference build of the shell and the main components, using only the tokens. Open it in a browser |
| `DESIGN.md` | This guide |

## 1. Principles

1. **The product is the picture.** Real data, real UI. No illustrations, stock art, 3D blobs or people.
2. **Nearly monochrome.** Warm paper and soft charcoal, never pure white or pure black. Colour only ever
   means something: a status (ok, warn, danger, info) or a graph kind. Nothing is coloured for decoration.
3. **Flat tones, hairlines, no shadows.** Depth comes from tone steps (page, tile, card) and 1 px lines at
   7 to 13% ink. The one exception: floating layers (menus, popovers, dialogs, toasts) get `--shadow-float`
   so they read above the page.
4. **Calm, quick motion.** One ease (`--ease`), short durations, nothing bounces, nothing loops except a
   spinner. Everything is static under `prefers-reduced-motion`.
5. **Dense but breathable.** An app is used for hours: 14 px UI text, 36 px controls, generous page margins,
   one idea per card.
6. **Lossless.** Lists page with "N more", never silently cut. Unknown or unresolved things are shown with
   their reason, never hidden.
7. **No AI-slop markers.** No sparkle icons (mark AI with the AI mark, section 5 Icons), purple-to-pink gradients, glow, glassmorphism stacks,
   typing-cursor headlines, emoji in UI, or "Powered by AI" badges.

## 2. Using the tokens

- Load `tokens.css` once, before any component CSS. Every colour, size, radius, duration and z-index in
  component code is a `var(--token)`. A hex value or a raw `px` for one of these in component code is a bug.
- **Theme:** `data-theme="light"` or `"dark"` on `<html>`. With neither, the OS setting decides. Set the
  attribute before first paint (inline script) so the page never flashes. The theme toggle lives in the
  header; the choice is kept per browser.
- **Adding a token:** add it to `tokens.json` (a primitive first if it is a new raw colour, then the
  semantic role in both themes), run the build, use the role, never the primitive, in components.
- **Fonts:** Inter (variable) for UI, JetBrains Mono (variable) for code, ids, counts in tables, keyboard
  hints and small labels. The local app self-hosts both (`@fontsource-variable/inter`,
  `@fontsource-variable/jetbrains-mono`); it never calls a font CDN. `font-feature-settings: var(--font-features)`
  on `body`.

## 3. Token reference

### Colour roles (both themes)

| Role | Use for |
|---|---|
| `--bg` | Page and side panel background |
| `--bg-sunken` | A "tile": the darker tray that holds a product screen or a group of cards |
| `--surface` | Cards, screens, menus, dialogs, inputs' resting fill (`--input-bg`) |
| `--surface-2`, `--surface-3` | Panels inside a card, table header rows, disabled inputs, the header search field |
| `--hover`, `--pressed`, `--selected` | Overlays for interactive rows and quiet buttons; `--selected` marks the current nav item or row |
| `--line` | Default hairline (cards, dividers, rows) |
| `--line-strong` | Control borders (inputs, secondary buttons, select triggers) |
| `--line-focus` | Focus ring and focused control border |
| `--bar` | Neutral fill for pills, skeleton bars, progress tracks, `kbd` |
| `--text`, `--text-2`, `--text-3` | Primary, secondary and muted text. `--text-disabled` for disabled labels |
| `--primary-bg`, `--primary-fg`, `--primary-hover` | The one solid action per view (ink on paper; paper on charcoal in dark) |
| `--ok` / `--ok-soft` | Success, connected, completed |
| `--warn` / `--warn-soft` | Completed with errors, needs a look, unresolved |
| `--danger` / `--danger-soft` / `--danger-hover` | Failed, destructive actions, errors |
| `--info` / `--info-soft` | Running, in progress, neutral notices |
| `--selection` | Text selection and the 3 px focus halo on inputs |
| `--overlay` | Scrim behind dialogs and the mobile drawer |
| `--graph-1` to `--graph-8` | Node kinds in graph views (categorical, desaturated). Assign by kind, in a fixed order, never by index of appearance |
| `--graph-edge`, `--graph-edge-active` | Edge lines at rest and on the hovered or traced path |

Status colour is always paired with text (a pill says "Failed", not only red). Soft fills carry the
coloured text; solid status fills are used only for the destructive button.

### Type

| Token | Size | Use |
|---|---|---|
| `--fs-2xs` | 11 | Group labels (mono, uppercase, `--tracking-label`), counts, kbd |
| `--fs-xs` | 12 | Help text, meta, timestamps, tooltips |
| `--fs-sm` | 13 | Secondary UI, small buttons, segmented controls, table cells in dense tables |
| `--fs-md` | 14 | Default UI text, buttons, inputs, menu items |
| `--fs-lg` | 16 | Section titles (600), long-form reading text |
| `--fs-xl` | 18 | Dialog titles |
| `--fs-2xl` | 22 | Sub-page titles |
| `--fs-3xl` | 28 | Page titles (500, `--tracking-display`), stat numbers |
| `--fs-4xl` | 36 | Empty-state and onboarding headlines only |

Weights: 400 body, 500 UI and titles, 600 section titles and names. Never 700+. Titles use
`--tracking-title` or `--tracking-display`; UI text `--tracking-ui`. Numbers in tables use
`font-variant-numeric: tabular-nums`. Sentence case everywhere; uppercase only for the small mono group labels.

### Space, radius, size

- Spacing is a 4 px scale: `--space-1` (4) to `--space-16` (64). Inside controls use 6 to 12; between
  related items 8 to 12; card padding 20 (`--space-5`); between cards 12 to 16; between page sections 16 to 24.
- Radius: `--radius-xs` 6 (pills, kbd, tooltips), `--radius-sm` 8 (nav items, menu items, small controls),
  `--radius-md` 11 (buttons, inputs, menus), `--radius-lg` 16 (cards), `--radius-xl` 20 (tiles).
  Nested corners step down: a tile (20) holds a screen (12) holds rows (8).
- Controls: `--control-sm` 30, `--control-md` 36 (default), `--control-lg` 44 (touch and hero actions).
  Icons 14 / 16 / 18, stroke 1.75, round caps (Lucide set).
- Shell: `--header-height` 56, `--sidebar-width` 248, `--rail-width` 60, `--content-max` 1320,
  `--page-gutter` 16 to 32 px fluid.

### Motion and layers

`--ease` is `cubic-bezier(0.22, 1, 0.36, 1)` for everything. `--duration-fast` 150 (hover, menus,
tooltips), `--duration-base` 250 (side panel, toggles), `--duration-slow` 400 (theme change),
`--duration-reveal` 700 (first appearance of a page's content, once). Layers: `--z-sidebar` <
`--z-header` < `--z-dropdown` < `--z-dialog` < `--z-toast` < `--z-tooltip`.

## 4. Layout

### App shell

```
┌────────────┬──────────────────────────────────────────────┐
│ Brand      │ [≡] Org ▾ / Project ▾      Search ⌘K   ● ☾ AD │  header 56
│            ├──────────────────────────────────────────────┤
│ WORKSPACE  │  Page title                     [Sec] [Prim] │
│  Overview  │  One-line description                        │
│  Projects  │                                              │
│ EXPLORE    │  cards / tables / graph                      │
│  …         │                                              │
│ [« Collapse]                                              │
└────────────┴──────────────────────────────────────────────┘
```

- **Side panel** runs full height on the left with the brand at the top, navigation in labelled groups,
  and a Collapse control at the bottom. Width 248.
- **Collapse to rail:** the Collapse control, the header's panel button and the `[` key fold the panel to a
  60 px icon rail. Group labels become thin dividers. Hovering or keyboard-focusing a rail icon shows its
  name in a tooltip to the right (after ~60 ms, no delay between neighbours). The same controls expand it.
  The choice persists per browser. Width animates with `--duration-base`.
- **Under 760 px** the panel becomes an overlay drawer with a scrim; the header button opens it, Esc or the
  scrim closes it.
- **Header** (56, sticky, translucent `--bg` with blur and a bottom hairline): panel toggle; breadcrumb
  switchers (organization ▾ / project ▾) that are dropdowns; global search (`⌘K` / `Ctrl K`); then a
  connection status pill, theme toggle and the account menu. Page-specific actions never go in the header.
- **Navigation groups** are categories of work, each with a mono uppercase label. A nav item is icon +
  label (+ optional count). The current page is `--selected` with `--text` and weight 500.

### Page anatomy

1. Page head: title (`--fs-3xl`, 500), one line of description in `--text-2`, actions on the right
   (at most one primary, secondary actions beside it, the rest in a "…" menu).
2. Optional tabs or filters row.
3. Content in cards on a grid: `repeat(auto-fit, minmax(min(100%, N), 1fr))`, 12 to 16 gap. Stat cards
   ~220 min, content cards ~360 min.
4. Lists and tables inside a card or a tile+screen; long lists are virtualised and paged with "N more".

Content width is capped at `--content-max`; full-bleed views (graph canvas, source viewer) may use the whole
main area and put their controls in a floating toolbar card.

## 5. Components

Reference implementations are in `demo.html`; copy their structure and states.

**Button.** Variants: `primary` (solid `--primary-bg`; may carry the arrow tile for a forward action),
`secondary` (surface + `--line-strong` inset line, line darkens on hover), `quiet` (text only, `--hover`
fill on hover; toolbars, tables, header), `danger` (solid `--danger`; only to confirm a destructive act,
normally inside a dialog). Sizes sm / md / lg; icon-only buttons are square and always have a tooltip and
`aria-label`. States: hover, focus-visible (2 px `--line-focus` ring, 2 px offset), pressed (1 px down),
disabled (42% opacity, `not-allowed`), loading (spinner replaces the icon, label says what is happening,
`aria-busy`). One primary button per view. Labels are verbs: "Start scan", not "OK".

**Dropdown, select, menu.** Trigger looks like an input (select) or a button (menu). The panel is
`--surface`, `--radius-md`, 4 px padding, `--shadow-float`, opens downward with a 150 ms fade and 4 px
slide. Options are 32 px rows with `--radius-sm`; the active row has `--hover`; the selected row shows a
check on the right; secondary info sits right-aligned in `--text-3`. Group labels use the mono label
style; separators are a `--line` hairline. Destructive items are last, after a separator, in `--danger`.
Keyboard: ↓ opens, ↑ ↓ move, Enter or Space picks, Esc closes and returns focus to the trigger, Tab closes.
Long lists (over ~10) get a filter field at the top.

**Input.** 36 px, `--radius-md`, `--input-bg`, inset `--line-strong`; hover darkens the line; focus uses
`--line-focus` plus a 3 px `--selection` halo. Label above (13, 500), help text below (12, `--text-3`); on
error the line and help turn `--danger` and the help says how to fix it. Ids, keys, URLs and code values
use the mono font. Search fields carry a leading icon and a trailing `kbd` hint. Toggles are switches
(`role="switch"`) for on/off settings and segmented controls for 2 to 4 exclusive views.

**Card and tile.** Card: `--surface`, `--radius-lg`, 1 px `--line` ring, 20 padding. Tile: `--bg-sunken`,
`--radius-xl`, 8 padding, holding a "screen" (`--surface`, radius 12, hairline plus a 6 px soft surface
ring): use it for live lists, logs and previews. Stat cards: label, big number, one line of context.
Entity cards (project, repository): icon, name, one meta line, a footer row of pills and the last update,
a "…" menu top right.

**Pill.** 22 px, `--radius-xs`, 11.5 px 500 text with a 6 px dot. Neutral (`--bar`), ok, warn, bad, info.
Use for status and short facts ("HTTP 96"). Never as a button.

**Tooltip.** Ink on paper inverse (`--primary-bg` / `--primary-fg`), 12 px, radius 6, after 400 ms (60 ms in
the rail), may show a `kbd` shortcut. Never holds the only copy of important information except for
icon-only controls' names.

**Dialog.** Centered `--surface` card, radius 16, `--shadow-float`, over `--overlay`. Title 18, body,
actions bottom-right (secondary then primary or danger). Destructive confirms name the thing and, for
irreversible deletes, ask the user to type its name.

**Tables and lists.** Rows ≥ 40 px, hairline between rows, `--hover` on hover, `--selected` when selected,
header in `--text-3` 12 px on `--surface-2`. Right-align numbers. Row actions appear in a quiet "…" menu.

**States.** Loading: skeleton `--bar` shapes in the final layout (no spinners for whole pages). Empty: one
sentence of what will appear here and the one action that fills it. Error: what failed, in plain words, and
a retry. Partial results say how many more exist.

**Toast.** Bottom-right, `--surface` with `--shadow-float`, one line plus an optional action, auto-hides
after 5 s unless it holds an action or an error.

**Graph view.** Canvas on `--bg` (no grid, or a 4% dot grid). Nodes are small filled circles in the
`--graph-n` colour of their kind with a label in `--text-2` that appears when zoomed in or hovered; the
focused node and its edges go to `--text` / `--graph-edge-active`, everything else dims to 35%. Edges are
1 px `--graph-edge`, with arrowheads only on the focused path; dashed for declared or inferred edges.
Unresolved nodes use a hollow circle and `--warn`. A floating toolbar card holds search, depth, direction,
edge-kind filters and a legend; a side sheet shows the selected node's details. Never render the whole
graph at once: see the product plan for the loading rules.

### Icons

- **Set:** lucide (`lucide-react`), 24 px grid, 2 px stroke, round caps and joins, `currentColor`. Shown at
  16 px in buttons and rows (`.i`), 18 px beside section headings, `--text-2` unless the icon carries a status.
- **The AI mark** (`icons/ai-mark.svg`): a mind with an agent in orbit. It is the only way to mark something
  that comes from a model or an agent: a heading about agents, a line an agent wrote, an action that asks
  a model. Never the sparkle (four-point star), a wand with stars, a robot head or a brain emoji. Same
  grid and stroke as lucide, so it sits in a row with them; monochrome, never coloured, glowing or animated.
  Pair it with words ("Written by an agent", "Connect an agent"); alone it needs a tooltip and an
  accessible name. One mark per block, not one per line. Products that share this folder use this file
  as is.
- **Templates and generated files** that come from rules, not a model (a file built from the scans), use
  `LayoutTemplate`, not the AI mark and not a wand.

## 6. Accessibility

- Text contrast: `--text` and `--text-2` meet WCAG AA on every surface in both themes; `--text-3` is for
  non-essential meta only.
- Every interactive element is reachable by keyboard and shows the focus ring on `:focus-visible`.
- Icon-only buttons have `aria-label`; menus and selects use `role="menu"` / `listbox` with
  `aria-expanded`, `aria-selected`; switches use `role="switch"` and `aria-checked`.
- Status is never colour alone. Targets are ≥ 30 px in dense desktop UI and ≥ 44 px on touch.
- Respect `prefers-reduced-motion` (no transitions or animations).

## 7. Reusing in another product

Copy the whole `design/` folder. Do not rename tokens or fork values; if a product needs a new role, add it
to `tokens.json` in both products so they stay one family. Product names appear only in the app's own
brand slot (the side panel's brand), never in tokens, classes or this guide.
