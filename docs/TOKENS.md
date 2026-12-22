# Design tokens

Every colour, radius, type size, shadow and duration in the interface comes from
`src/styles/tokens.css`. Components consume semantic roles (`surface-*`, `ink-*`,
`line*`, `fill*`, `accent*`, `shadow-*`) rather than ad-hoc opacity washes.

## 1. Primitives

Raw inputs published by `src/lib/appearance.ts` and `tokens.css`:

| Group | Tokens |
| --- | --- |
| HSL tint inputs | `--theme-hue` (240), `--theme-saturation` (0%), `--theme-dark-lightness` (9%) |
| Scheme lightness | `--background-lightness` (9% dark / 97% light), `--content-lightness` (92% dark / 13% light) |
| Radius (concentric) | `--radius-xs`/`keycap` `6px` · `--radius-sm` `8px` · `--radius-md`/`control` `10px` · `--radius-lg` `12px` · `--radius-card` `14px` · `--radius-xl`/`popover`/`panel` `16px` · `--radius-2xl`/`dialog`/`composer` `20px` · `--radius-3xl`/`shell` `24px` |
| Type | `--text-2xs 11/16` · `--text-ui 13/20` (the rest is Tailwind's scale) |
| Shadows | `--shadow-card` · `--shadow-card-hover` · `--shadow-composer` · `--shadow-menu` · `--shadow-dialog` |
| Motion | `--ease cubic-bezier(.22,1,.36,1)` · `--dur-1 120ms` · `--dur-2 180ms` · `--dur-3 320ms` |

Concentric geometry rule (`R_outer = R_inner + inset_padding`):
- Composer double-bezel shell: `24px` (`rounded-shell`, `p-1`) → `20px` inner card (`rounded-composer`).
- Popovers, menus & palettes: `16px` (`rounded-popover`, `p-1.5`) → `10px` inner rows (`rounded-control`).
- Feature cards (`TurnChangesCard`, Settings `Group`): `14px` (`rounded-card`) → `8–10px` inner buttons.
- Segmented tracks: `10px` (`rounded-control`, `p-0.5`) → `8px` active segment (`rounded-sm`).
- Inset main stage canvas: `16px` (`rounded-panel`); Dialogs/Modals: `20px` (`rounded-dialog`).

Named workspace themes (`workspaceThemes.ts`) write `--wt-*` variables and
`orbit-theme.css` remaps the semantic layer under `html.has-workspace-theme`.

## 2. Semantics

Orbit uses a **two-tone inset paper shell**: outer chrome (`--surface-sunken`:
sidebar + top bar) sits one step off the inset stage sheet (`--surface-canvas`),
so the content area stands out without heavy grid dividers.

| Token | Dark (default) | Light (default) |
| --- | --- | --- |
| `--surface-sunken` (chrome / rail / title strip) | `#121212` | `#f7f7f7` |
| `--surface-canvas` (inset main stage) | `#171717` | `#ffffff` |
| `--surface-card` (composer, elevated cards, active tab) | `#202022` | `#ffffff` |
| `--surface-raised` (chips, secondary controls, dark user bubble) | `#28282b` | `#f4f4f5` |
| `--surface-overlay` (menus, popovers, dialogs) | `#303034` | `#ffffff` |
| `--ink-1` (primary text) | `#ebebeb` (15:1) | `#212121` (15–16:1) |
| `--ink-2` (secondary text) | `#acacac` (7.7:1) | `#5c5c5c` (6.2–6.7:1) |
| `--ink-3` (muted, timestamps, section headers) | `#858585` (4.8:1) | `#717171` (4.6–4.9:1) |
| `--line` / `--line-strong` | content at 8% / 18% | content at 8% / 16% |
| `--fill-weak` / `--fill` / `--fill-strong` | content at 5% / 9% / 12% | content at 3.5% / 6% / 8.5% |
| `--hover-bg` / `--hover-bg-strong` (`bg-hover*`) | content at 6% / 11% | content at 4.5% / 8% |
| `--active-bg` / `--active-border` (`bg-active`, `border-active-line`) | content at 9.5% / 12% | content at 6% / 9% |
| `--hover-border` / `--focus-ring` | content at 20% / accent at 44% | content at 17% / accent at 38% |
| `--bezel-bg` / `--bezel-border` / `--keycap-bg` | raised 55% / content 7.5% / 8.5% | sunken 88% / content 6.5% / 5.5% |
| `--accent` | `hsl(211 92% 62%)` (`#459bf7`) | `hsl(211 84% 46%)` (`#136dd8`, 4.7–5.0:1) |
| `--accent-fg` (text on accent) | `#0b0d13` | `#ffffff` |
| `--positive` / `--negative` / `--warning` | `#10b981` / `#f43f5e` / `#f5a524` | `#10b981` / `#f43f5e` / `#b45309` |

Rules that come with them:

- Separation comes from a surface step plus `--line`, with subtle shadows reserved
  for elevated surfaces (`--shadow-card`, `--shadow-composer`, `--shadow-menu`, `--shadow-dialog`).
- Three text roles (`ink-1`, `ink-2`, `ink-3`), all meeting WCAG AA (≥ 4.5:1) on their host surfaces.
- One accent, reserved for live focus, active modes, and links — never an entire solid chrome block.
- Status colours carry meaning only; diff rows also show a `+` or `−` glyph.

## 3. Aliases

Legacy MonoCode aliases (`--color-background-base`, `--color-content`, `--color-stroke`,
`--color-selection*`) remain resolved to the semantic tokens so older stylesheets
and third-party widgets stay in sync. Do not introduce new `*-content/NN` utilities.

## Adding a colour

1. Pick a semantic role in `tokens.css` (surface, ink, line, fill, status). If
   none fits, the design is missing a role, not a colour.
2. No new hue outside `--accent` and the three status colours.
3. Verify contrast against both `--surface-sunken` and `--surface-canvas`: body ≥ 7:1,
   muted ≥ 4.5:1, accent-as-text ≥ 4.5:1.
