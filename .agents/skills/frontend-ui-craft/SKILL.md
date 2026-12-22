---
name: frontend-ui-craft
description: Systematic UI/UX, layout architecture, visual hierarchy, and craft-floor standards distilled from impeccable (pbakaus), frontend-design (Anthropic), web-interface-guidelines (Vercel), and ui-ux-pro-max. Use when designing, auditing, or refactoring web UIs, marketplaces, and component systems.
---

# Frontend UI/UX & Layout Craft

Distilled from open-source community skills (`pbakaus/impeccable`, `anthropics/skills`, `vercel-labs/web-interface-guidelines`, `nextlevelbuilder/ui-ux-pro-max-skill`).

## 1. Layout & Spatial Rhythm (`impeccable/layout`, `distill`)

- **Squint Test & Reading Order**: Blur the screen; primary, secondary, and supporting groups must read in strict priority order.
- **Tight Groups, Generous Separation**: Never repeat one spacing value everywhere (e.g., `12px` between sections AND `12px` inside sections). Keep intra-group gaps tight (`8–14px`) and inter-section gaps generous (`24–36px`), with more space above headings than below them.
- **Zero-Waste Responsive Grids**:
  - Never leave 40–75% of a row empty with fixed-width cards inside a fluid container (e.g., 2 cards in a `1141px` strip or 1 item in a 4-column grid). Use `repeat(auto-fit, minmax(..., 1fr))` or balanced column counts (`3×2` for 6 items).
  - Never nest bordered cards inside bordered cards; use spacing, typography, and alignment before adding boxes.
- **Asymmetric Split Detail Views**: For rich item pages, avoid a `2400px` single-column stack mixing bordered and unbordered blocks. Use an elevated header + 2-column asymmetric split (`1fr` primary content + `300–340px` sticky metadata/action rail), collapsing cleanly below `860px`.
- **No Unwanted `0px` Collisions**: Flex/grid containers with `gap` must be direct parents of the sections they space—never wrap sections in unclassed `<div>`s that swallow `gap`.

## 2. Visual Noise & Cognitive Load (`critique-rubric`, `craft-floor`)

- **Working Memory <= 4**: Keep simultaneous visible controls/badges per card `<= 4`. Never render 6–7 competing status pills on a single catalog row.
- **Eliminate Emoji Icons**: Never use raw Unicode emoji (e.g., `📦`) as app/product icons; use real vector/SVG assets or clean geometric SVG monograms matched to the theme palette.
- **Eliminate Duplication**: Never repeat the same hero app title twice in one banner, repeat identical section content back-to-back, or repeat verbatim strings in adjacent cards.
- **Primary CTA Contrast**: Interactive primary buttons (`Install`, `Open`, `Get`) must be visually distinct from passive status tags (`Approved`, `Free`, `Verified`) in both Dark and Light themes.
- **Native Scrollbar & Control Hygiene**: Hide chunky native horizontal scrollbars on carousels and provide clean `‹`/`›` controls. Style `<input>` and `<select>` consistently with crisp visible borders in both Light and Dark themes (never borderless gray inputs that look disabled, or stark-white borders on dark surfaces).

## 3. Typography, Bilingual Copy & States (`web-interface-guidelines`)

- **No Aggressive Truncation**: Do not concatenate long English + Chinese strings on single-line truncated titles where the secondary language disappears. Prefer localized primary labels and `text-wrap: balance` / 2-line clamps.
- **Clean Tag Lists**: Render feature/capability lists as styled inline pill chips, never raw unstyled HTML `•` bullets.
- **Explicit Stability & States**: Reserve `min-height` on dynamic strips/tab panels (`0px` layout shift on tab switch), keep empty/error states actionable, and honor `:focus-visible` + `prefers-reduced-motion`.
