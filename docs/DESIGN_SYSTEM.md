# Design System Guidelines

This document defines the repeatable design patterns, component guidelines, and styling rules for ConfigIQ. Follow these standards for all new pages and components to maintain consistency.

## Typography System

### Fonts
- **Display** (headings, big numbers): "Red Hat Display"
- **Body** (descriptions, labels, UI text): "Red Hat Text"
- **Mono** (numbers in context, code, technical labels): "Red Hat Mono"

**Critical rule**: Red Hat Mono is for **numbers and technical labels only** — never for long-form text, descriptions, or explanatory copy.

### Type Scale

```css
/* Page structure */
--page-title: 30px / 700 / Red Hat Display   /* every page h1; .gc-page-title */
--card-title: 16px / 600 / Red Hat Display
--section-title: 16px / 600 / Red Hat Display

/* Metrics & data display */
--metric-large: 32px / 700 / Red Hat Display  /* Hero numbers */
--metric-medium: 26px / 700 / Red Hat Display /* Scenario values */
--metric-small: 13px / 600 / Red Hat Mono    /* Inline numbers */

/* Body text */
--body: 14px / 400 / 1.5 / Red Hat Text
--body-large: 15px / 400 / 1.5 / Red Hat Text
--caption: 11.5px / 400 / Red Hat Mono

/* Labels */
--label-mono: 12px / 500 / 0.06em / uppercase / Red Hat Mono
--label-sans: 13px / 500 / Red Hat Text

/* Minimum allowed */
--minimum: 11.5px  /* Absolute floor — nothing smaller */
```

### Hard Limits
- **No font-size below 11.5px** anywhere
- **No uppercase label lighter than #3c3f42** (--text-secondary)
- **Letter-spacing on uppercase labels ≤ 0.08em**
- All number displays: `font-variant-numeric: tabular-nums`
- Hero panels keep the same floors on their own ladder: `--gc-hero-text-2`
  (#3c3f42) for labels and values, `--gc-hero-text-3` (#54585c) for captions.
  Never reuse the page's `--gc-text-*` inside a hero — in dark mode the hero is
  a light surface and page text would vanish.

## Color System

### Text Colors
```css
--text-primary: #151515      /* Body copy, values, labels */
--text-secondary: #3c3f42    /* Descriptions, secondary labels */
--text-tertiary: #54585c     /* Captions only (lightest allowed) */
--text-link: #0066cc         /* Links, interactive elements */
```

**Contrast rule**: Body copy, descriptions, table/detail values, and constraint rows must be `--text-secondary` (#3c3f42) or darker. `--text-tertiary` (#54585c) is only for short uppercase captions.

### Surface Colors
```css
--gc-bg:    #ffffff   /* Highlight surfaces: cards, tiles, popovers */
--gc-bg-2:  #f5f5f5   /* The app canvas behind everything */
--gc-bg-3:  #e0e0e0   /* Tracks, disabled fills */
--gc-bg-inset: #fafafa /* Inset rows and read-only blocks */
```

**Canvas rule**: the app has one gray canvas (`--gc-bg-2`) with white
highlight surfaces (`--gc-bg`). Pages do not repaint the canvas. The
PatternFly page main container shows `--gc-bg-2`, every `PageSection` is
transparent, and pages create emphasis with cards instead of a different
background shade. Do not add `backgroundColor` to a page wrapper or
`minHeight: 100vh` to a section. A framed page is the one exception: it borrows
the host console's surface ladder instead (see Themes).

The dark scheme re-points the same tokens (canvas `#151515`, cards `#1f1f1f`,
borders `#4d4d4d`) so modules written against these tokens need no
per-theme branching.

### Hero (inverse) surface
A primary result panel — the GPU count on Predict, the sizing result on
Recommend, the KV-cache and routing heroes, the monthly-cost hero — is the
loudest block on the page, so it is the **inverse of the canvas**: black on a
light page, light on a dark one.

```css
--gc-hero-bg       /* black in light, #f2f2f2 in dark   */
--gc-hero-bg-back  /* flipped tile's back face           */
--gc-hero-border   /* matches the fill, so one surface    */
--gc-hero-text / -2 / -3   /* the hero's own text ladder  */
--gc-hero-accent   /* formula highlights                  */
--gc-hero-success  /* savings figures                     */
--gc-hero-shadow   /* hover lift                          */
```

**Inverse rule**: never spell a hero surface as a literal hex. `#151515` is the
dark canvas itself, so a hardcoded fill disappears into the page exactly
(contrast 1:1) and the panel stops reading as the primary result. Paint heroes
with `--gc-hero-*` only, including their text: the hero's text ladder is not the
page's, because a light panel in dark mode needs dark ink. Helpers rendered
inside a hero (the glossary "?" button) pick up `--gc-hero-text-3` from the
`--t3` re-point in the hero class.

Accent and success are part of the ladder too: in dark mode they sit on a light
face, so they are darker than their page values and must clear 4.5:1 on both
tile faces and on any tinted panel inside the hero. Do not copy `#0066cc` or
`#3e8635` into the dark hero.

`lib/hero-surface.test.ts` enforces both halves of that rule for
`.tileDark`, `.heroDark` and `.hero` blocks, and pins the dark accent/success
contrast.

### Border Colors
```css
--gc-border: #d2d2d2
--gc-border-strong: #b8bbbe
```

### Themes
The masthead carries a segmented System / Light / Dark toggle. System follows
`prefers-color-scheme`; Light and Dark are explicit. The preference is stored
in `localStorage` under `configiq-color-scheme` and applied before first paint
by a boot script, so a dark reload never flashes white.

- Theme plumbing lives in `lib/theme/color-scheme.ts` and
  `contexts/ThemeContext.tsx`.
- PatternFly's `pf-v6-theme-dark` class on `<html>` is the switch. `theme.css`
  re-points the `--gc-*` tokens under that class.
- Keep the dark masthead and sidebar in both schemes: they are chrome, not
  content.
- Style with `--gc-*` tokens. Raw hex surfaces (`#fff`, `#f5f5f5`) do not
  follow the theme and will strand light patches in dark mode.
- Hero panels are the exception that inverts: they use `--gc-hero-*` so they
  stay the loudest surface in either scheme (see Hero (inverse) surface). A
  framed page keeps that behaviour — the hero tokens follow the color scheme,
  not the host's surface ladder, because a dark host has no surface bright
  enough to read as "primary result".
- Filled controls with white labels use `--gc-link-fill` (and
  `--gc-link-fill-hover`), which stays the strong brand blue in dark mode even
  though `--gc-link` goes pale for text.
- When ConfigIQ is embedded in a host (for example the RHOAI dashboard), render
  `ThemeProvider` with `ownTheme={false}`. It then mirrors the host's class,
  hides the masthead toggle, and lets the host own the preference.
- A framed page also borrows the host's PatternFly surface ladder instead of
  ConfigIQ's standalone canvas: the page canvas is
  `--pf-t--global--background--color--secondary--default` and cards are
  `--pf-t--global--background--color--primary--default`. `theme.css` applies
  that under `html[data-framed]`, so a tool page matches the dashboard pages
  around it (gray canvas with white cards in light, `#151515` with `#292929`
  cards in dark) and does not paint a second, differently shaded surface inside
  the console's page area.

### Status Colors
```css
--success: #3d7317
--success-bg: color-mix(in srgb, #3d7317 12%, transparent)

--warning: #f0ab00
--warning-bg: #fdf7e7
--warning-text: #795600

--danger: #c9190b
--danger-bg: color-mix(in srgb, #c9190b 12%, transparent)

--info: #0066cc
--info-bg: color-mix(in srgb, #0066cc 12%, transparent)
```

### Chart/Data Colors
```css
--chart-1: #0066cc  /* Blue */
--chart-2: #009596  /* Cyan */
--chart-3: #5752d1  /* Purple */
--chart-4: #ec7a08  /* Orange */
```

## Spacing Scale

Use a consistent 4px-based scale:

```css
--space-1: 4px
--space-2: 8px
--space-3: 12px
--space-4: 16px
--space-5: 20px
--space-6: 24px
--space-8: 32px
--space-10: 40px
--space-12: 48px
--space-16: 64px
```

### Common Applications
- Card padding: `20px` (--space-5)
- Section margin-bottom: `24px` (--space-6)
- Grid gap: `16px` (--space-4)
- Input height: `42px`
- Border-radius (cards): `6px`
- Border-radius (buttons): `4px`

## Layout Patterns

### Page width

A page root fills the app shell. It owns padding, never a pixel `max-width`;
the shell (viewport minus the navigation) is the only outer bound. Do not write
`max-width: 1920px` or a page-specific column width on `.page` — a block already
fills its container, so the number either does nothing or creates an arbitrary
column.

If a block needs a readable measure, put it on the content element (for example
`max-width: 70ch` on prose), not on the page. If a genuine global ultra-wide cap
becomes necessary, define it once in `app/globals.css` and reference it; never
repeat the value per page. See
[decisions/2026-11-30-page-width.md](decisions/2026-11-30-page-width.md).

### Page header actions

A page's header actions (save, deploy, copy link, tour) live in
`components/layout/PageActions`, so they stay reachable while results render and
the page scrolls. Render it as the **first child of the page container**, before
the title, and leave the title and subtitle as a plain block:

```tsx
<div className={styles.page}>
  <PageActions>
    <SaveToComparisonButton … />
    <CopyLinkButton … />
    <TourButton />
  </PageActions>
  <div className={styles.header}>
    <h1 className="gc-page-title">…</h1>
    <p className={styles.subtitle}>…</p>
  </div>
```

- At rest the group floats to the right of the title and the heading text wraps
  around it. Once the page scrolls it stays pinned just below the top of the
  pane and gains a pill surface (`--gc-bg`, `--gc-border`, PatternFly shadow),
  so it reads over the content beneath it in both color schemes.
- It must be a direct child of a container that spans the page. Sticky
  positioning is limited to the parent's box, so putting it inside the header
  row makes it scroll away with that row.
- The container needs at least 13px of top padding, or `--page-actions-inset-x`
  and `--page-actions-inset-y` set on it when it has none (see GPU explorer).
  Less than that clips the group at rest and it reads as pinned.
- Content that used to sit beside the actions, such as source badges, floats
  with `clear: right` so it stacks beneath them. A float cannot rise above an
  earlier block, so put such content before the title in the DOM.
- While pinned, `TourButton` shrinks to an icon with a tooltip. Save, deploy and
  copy keep their labels: they are the controls someone scrolls back for.
- Below 768px the group is static and wraps; a pinned bar would cost too much
  of a small screen.
- It sits at PatternFly's `--md` z-index, below modals, popovers and tooltips.

### Card Structure
```tsx
<div className={styles.card}>
  <div className={styles.cardHead}>
    <h2 className={styles.cardTitle}>Card title</h2>
    <span className={styles.cardHint}>Optional hint text</span>
  </div>
  <div className={styles.cardBody}>
    {/* Content */}
  </div>
</div>
```

```css
.card {
  background: var(--bg-card);
  border: 1px solid var(--border-default);
  border-radius: 6px;
}

.cardHead {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 18px 20px 0;
  flex-wrap: wrap;
}

.cardTitle {
  font-size: 16px;
  font-weight: 600;
  font-family: "Red Hat Display";
}

.cardBody {
  padding: 20px;
}
```

### Grid Layouts

**Result Tiles Grid** (responsive 4-column)
```css
.tilesGrid {
  display: grid;
  grid-template-columns: 1.4fr 1fr 1fr 1fr;
  gap: 16px;
  margin-bottom: 24px;
}

@media (max-width: 1100px) {
  .tilesGrid { grid-template-columns: 1fr 1fr; }
}

@media (max-width: 600px) {
  .tilesGrid { grid-template-columns: 1fr; }
}
```

**Two-Column Split**
```css
.twoCol {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
  margin-bottom: 24px;
}

@media (max-width: 980px) {
  .twoCol { grid-template-columns: 1fr; }
}
```

**Input Row with Aligned Controls**
```css
.inputRow {
  display: grid;
  grid-template-columns: minmax(280px, 1.6fr) minmax(220px, 1fr) auto;
  grid-template-rows: auto auto auto;
  column-gap: 16px;
  row-gap: 6px;
  align-items: center;
}
```

## Component Patterns

### Flip Tiles (Interactive Result Cards)

Tiles that flip on click to reveal the math/formula behind a metric.

```tsx
<FlipTile
  dark={boolean}  // hero tile: inverse of the page, not "dark background"
  front={<>/* Display value */}</>}
  back={<>/* Formula/explanation */}</>}
/>
```

**Front face structure:**
```tsx
<>
  <span className={styles.tileLabel}>
    <Icon /> Label text <Term k="glossaryKey" />
  </span>
  <span className={styles.tileValue}>
    {animatedNumber}
    <span className={styles.tileUnit}>unit</span>
  </span>
  <span className={styles.tileSub}>Supporting detail</span>
</>
```

**Back face structure:**
```tsx
<>
  <div className={styles.backTitle}>HOW WE GOT {value}</div>
  <div className={styles.formula}>
    step 1 = <span className={styles.em}>value</span><br />
    step 2 = <span className={styles.em}>value</span><br />
    result = <span className={styles.em}>final</span>
  </div>
</>
```

### Search with Live Filtering

```tsx
const [searchQuery, setSearchQuery] = useState('');
const [debouncedQuery, setDebouncedQuery] = useState('');

// Debounce search input
useEffect(() => {
  const timer = setTimeout(() => setDebouncedQuery(searchQuery), 120);
  return () => clearTimeout(timer);
}, [searchQuery]);

const matchesSearch = (keywords: string) => {
  if (!debouncedQuery.trim()) return true;
  return keywords.toLowerCase().includes(debouncedQuery.toLowerCase());
};

// Wrap sections with dimming
<div className={!matchesSearch('keywords for this section') ? styles.dimmed : ''}>
  {/* Content */}
</div>
```

```css
.dimmed {
  opacity: 0.35;
  transition: opacity 0.2s ease;
}

@media (prefers-reduced-motion: reduce) {
  .dimmed { transition: none; }
}
```

### Accordions with Inline Summaries

```tsx
<Accordion>
  <AccordionItem>
    <AccordionToggle onClick={() => toggle('id')} isExpanded={expanded.includes('id')}>
      <div className={styles.assumptionsHead}>
        <h3 className={styles.assumptionsTitle}>Section Title</h3>
        {!expanded.includes('id') && (
          <div className={styles.accSummary}>
            <span><span className={styles.k}>Key:</span> value</span>
            <span><span className={styles.k}>Key:</span> value</span>
          </div>
        )}
      </div>
    </AccordionToggle>
    <AccordionContent>
      {/* Detailed controls */}
    </AccordionContent>
  </AccordionItem>
</Accordion>
```

**Rule**: Closed accordions MUST show current values inline so users can read state without expanding.

### Warning/Info Strips

```tsx
<div className={styles.warn}>
  <ExclamationTriangleIcon style={{ color: 'var(--warning)', flexShrink: 0 }} />
  <span>Message text with context.</span>
  <button className={styles.warnLink} onClick={action}>Action →</button>
</div>
```

```css
.warn {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  background: var(--warning-bg);
  border: 1px solid var(--warning);
  border-left-width: 4px;
  border-radius: 6px;
  font-size: 14px;
}
```

### Status Pills/Badges

```tsx
<span className={`${styles.conPill} ${styles.pillOk}`}>OK</span>
<span className={`${styles.conPill} ${styles.pillWatch}`}>WATCH</span>
<span className={`${styles.conPill} ${styles.pillBottleneck}`}>BOTTLENECK</span>
```

```css
.conPill {
  font-family: "Red Hat Mono";
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  padding: 3px 10px;
  border-radius: 10px;
}

.pillOk {
  color: var(--success);
  background: var(--success-bg);
}
```

### Glossary Popovers (Term Tooltips)

```tsx
import { Term } from './helpers';

<label>
  KV cache / request <Term k="kvPerReq" />
</label>
```

Every technical term should have a popover explanation. Add new terms to `GLOSSARY` in helpers file.

### Field Help Popovers

Field-specific explanations — defaults, ranges, formulas, option semantics, or
how a computed value was derived — belong in a "?" popover beside the label,
not in a persistent paragraph below the control.

```tsx
import { FieldHelp } from '@/components/ui/FieldHelp';

<div className={styles.fieldLabel}>
  <label htmlFor="demand-rate">Demand (req/s)</label>
  <FieldHelp
    label="Demand (req/s)"
    body={`The default is ${DEFAULT_DEMAND_RATE} req/s; adjust it for your peak traffic.`}
  />
</div>
<input id="demand-rate" type="number" … />
```

Use `Term` for reusable glossary vocabulary and `FieldHelp` for page-specific
or dynamic help. The control's `id` belongs on the `<label htmlFor>`, and the
`?` trigger sits beside it as a sibling, so the label names the input rather
than the help button. Show resolved defaults directly in the control, for example
`Simulator default (roce-200g)`. Keep validation errors, empty/unavailable
states, loading status, disabled reasons, and section-level methodology notes
visible. See
[2026-12-03-field-help-popovers.md](decisions/2026-12-03-field-help-popovers.md).

## Animation & Transitions

### Count-Up Animation
```tsx
const animatedValue = useCountUp(targetValue, 750, decimals);
```

Animate headline numbers from 0 → target on mount. Must respect `prefers-reduced-motion`.

### Flip Transitions
```css
.flipFace {
  transition: opacity 0.3s ease, transform 0.6s cubic-bezier(0.4, 0, 0.2, 1);
  backface-visibility: hidden;
}

@media (prefers-reduced-motion: reduce) {
  .flipFace { transition: none; }
}
```

### Smooth Transitions
- **Fast**: 0.2s (hover states, dimming)
- **Medium**: 0.3s (opacity changes)
- **Slow**: 0.6s (transforms, flips)
- **Easing**: `ease` for simple, `cubic-bezier(0.4, 0, 0.2, 1)` for complex

**Always provide reduced-motion fallback:**
```css
@media (prefers-reduced-motion: reduce) {
  .animated { transition: none; animation: none; }
}
```

## Product Tour Component

Reusable tour for onboarding users. Lives in `/components/ProductTour/`.

```tsx
import { ProductTour, type TourStep } from '@/components/ProductTour';

const TOUR_STEPS: TourStep[] = [
  {
    target: '[data-tour="selector"]',  // CSS selector
    title: 'Step title',
    description: 'Explanation of this element.',
    position: 'bottom' | 'top' | 'left' | 'right'
  },
  // ...
];

// In component:
const [showTour, setShowTour] = useState(false);
const [tourSeen, setTourSeen] = useState(false);

useEffect(() => {
  const seen = localStorage.getItem('page-tour-seen');
  if (seen) {
    setTourSeen(true);
  } else {
    setTimeout(() => setShowTour(true), 1000);
  }
}, []);

const handleTourComplete = () => {
  setShowTour(false);
  setTourSeen(true);
  localStorage.setItem('page-tour-seen', 'true');
};

return (
  <>
    {showTour && (
      <ProductTour
        steps={TOUR_STEPS}
        tourId="page-id"
        onComplete={handleTourComplete}
      />
    )}
    
    {/* Tour trigger button */}
    <div style={{ position: 'relative' }}>
      <Button variant="link" onClick={() => setShowTour(true)}>
        Take a tour
      </Button>
      {!tourSeen && <div className={styles.tourBeacon} />}
    </div>
  </>
);
```

**Tour beacon CSS** (periodic blinking attention-getter):
```css
.tourBeacon {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 100%;
  height: 100%;
  pointer-events: none;
}

.tourBeacon::before {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #0066cc;
  animation: beaconBlinkPeriodic 3s ease-in-out infinite;
}

.tourBeacon::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 2px solid #0066cc;
  animation: beaconBlinkPeriodic 3s ease-in-out infinite;
}

@keyframes beaconBlinkPeriodic {
  0% { opacity: 1; transform: translate(-50%, -50%) scale(1); }
  5% { opacity: 0.15; transform: translate(-50%, -50%) scale(0.8); }
  10% { opacity: 1; transform: translate(-50%, -50%) scale(1); }
  15% { opacity: 0.15; transform: translate(-50%, -50%) scale(0.8); }
  20% { opacity: 1; transform: translate(-50%, -50%) scale(1); }
  25% { opacity: 0.15; transform: translate(-50%, -50%) scale(0.8); }
  30%, 100% { opacity: 1; transform: translate(-50%, -50%) scale(1); }
}

@media (prefers-reduced-motion: reduce) {
  .tourBeacon::before,
  .tourBeacon::after {
    animation: none;
  }
}
```

## Accessibility Requirements

### Keyboard Navigation
- All interactive elements must be keyboard accessible
- Flip tiles: flip on click and through their keyboard-operable chart/table button
- Tour: closes on Esc key
- Proper `tabIndex` on custom interactive elements

### Screen Readers
- All icons need `aria-label` when standalone
- Form inputs must have associated labels
- Status messages should use `role="status"` or `aria-live`

### Reduced Motion
- **Every animation and transition** must have a `prefers-reduced-motion` fallback
- Fallback = `transition: none; animation: none;`
- Applies to: flips, count-ups, pulses, fades, transforms

### Focus Styles
```css
.interactive:focus-visible {
  outline: 2px solid var(--text-link);
  outline-offset: 2px;
  border-radius: 4px;
}
```

## Form Patterns

### Input Styling (Consistency)
All text inputs should match:
```css
.input {
  width: 100%;
  height: 42px;
  border: 1px solid var(--border-strong);
  border-radius: 4px;
  padding: 7px 11px;
  font-size: 14px;
  font-family: "Red Hat Text";
  background: var(--bg-page);
  box-sizing: border-box;
}

.input:focus {
  border: 2px solid var(--text-link);
  outline: none;
  padding: 6px 10px; /* Adjust for 2px border */
}
```

### Field Labels
```tsx
<label className={styles.fieldLabel} htmlFor="input-id">
  Label Text
  <InfoCircleIcon style={{ width: 12, height: 12, opacity: 0.7 }} />
</label>
```

```css
.fieldLabel {
  font-family: "Red Hat Mono";
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--text-secondary);
  display: flex;
  align-items: center;
  gap: 6px;
}
```

## Usage Guidelines

### When to Use Each Font
- **Red Hat Display**: Headings and prominent metric values
- **Red Hat Text**: UI text, labels, descriptions, and body copy
- **Red Hat Mono**: Numbers in tables/metrics, code snippets, and technical uppercase labels ONLY

### When to Use Each Component
- **Flip Tile**: Any metric where users might want to see "how it's calculated"
- **Search**: Pages with 4+ sections or information-dense content
- **Accordion**: Grouped settings, optional details, progressive disclosure
- **Tour**: First-time onboarding for pages with 3+ distinct UI areas
- **Warning Strip**: Default assumptions, important context, actionable notices
- **Icon-only action**: A dense row or table header where a repeated label would
  crowd out the content. See *Icon-only actions* below.

### Icon-only actions
A control with no visible text still has to read as a button and name what it
acts on. Use PatternFly's `control` variant (bordered, with hover and clicked
states from the global tokens), and keep the box square:

```css
/* Two classes: PatternFly's base button stylesheet loads after a CSS module in
   a production build and sets the same size and padding at one class. */
.iconButton.iconButton {
  width: 30px;
  height: 30px;
  min-width: 30px;
  padding: 0;
  border-radius: 4px;
}
```

```tsx
<Tooltip content="Details">
  <Button
    variant="control"
    size="sm"
    className={styles.iconButton}
    icon={<InfoCircleIcon />}
    aria-label={`Details for ${result.name}`}
  />
</Tooltip>
```

- The tooltip repeats the label the text control would have shown; the
  `aria-label` adds the target (`Details for <result>`), so two columns never
  present two identically named buttons.
- 30px square clears the WCAG pointer-target minimum. Icon-only controls suit a
  pointer and a keyboard; a touch reader gets the accessible name but no
  tooltip, so do not hide the only way to act behind one.
- A disabled icon needs an explanation: wrap the button in a span with
  `tabIndex={0}` inside the tooltip, because a disabled button receives neither
  hover nor focus. PatternFly's disabled icon is lighter than the legibility
  floor, so override it to `--gc-text-3` and keep a visible border.
- Destructive icon actions use the solid `danger` variant, matching the
  destructive text buttons on the same page: red fill with the on-danger
  (white) glyph. Set removal apart from the neutral `control` actions beside it
  with extra inline space, so a destructive control never reads as one more
  information or deployment action.

### Deploy and download controls
One action vocabulary covers every page that can turn a result into something
runnable (Recommend sizing, Predict performance, Saved results, and any page that
offers a ready-made manifest):

| Where | Control | What it does |
|---|---|---|
| Framed, and the dashboard allows a deployment | **Deploy** | Reviews, then creates the serving resource as the signed-in user. The dialog also offers **Download files**. |
| Otherwise, when the deployment can render | **Download** | Saves the manifest or bundle. A framed page the dashboard does not allow to deploy shows this too. |
| Neither | nothing | The control is absent. |

- The visible label stays one word. The accessible name and the tooltip carry the
  rest and always contain the visible text: `Download manifest`, or
  `Download manifest for <result>` where a page shows several results.
- A control that cannot act in this deployment is absent, never disabled. A
  control that is unavailable for this result (a calculation in flight, stale
  inputs) is disabled with its reason, following *Icon-only actions* above.
- Availability is a capability read from `/api/capabilities` (`deploy`) or the
  dashboard's reply, never a preference and never inferred from where the page
  is running. There is no setting that turns these controls on.
- Framed and standalone controls never render together.

### Color Usage
- **Blue (#0066cc)**: Primary actions, links, selected states, tour highlights
- **Red is destructive only**: `--gc-danger` (#c9190b) is for removing or
  clearing data — a solid `variant="danger"` button or an outlined destructive
  icon action. Never a primary action, a navigation link, or a brand accent.
  The brand red (#ee0000) stays logo-only.
- **Status colors**: Only for status pills, constraint indicators, success/warning messages

## File Organization

```
app/
  [page]/
    page.tsx              # Main component
    [Page].module.css     # Page-specific styles
    [page]Helpers.tsx     # Helper components (FlipTile, Term, etc.)

components/
  ProductTour/            # Reusable tour component
    ProductTour.tsx
    ProductTour.module.css
    index.ts
```

## CSS Module Patterns

### Variable Definitions
```css
.page {
  /* Token fallbacks */
  --t: var(--gc-text, #151515);
  --t2: var(--gc-text-2, #3c3f42);
  --t3: var(--gc-text-3, #54585c);
  --bg: var(--gc-bg, #ffffff);
  --blue: var(--gc-link, #0066cc);
  
  /* Fonts */
  --display: "Red Hat Display", system-ui, sans-serif;
  --sans: "Red Hat Text", system-ui, sans-serif;
  --mono: "Red Hat Mono", ui-monospace, monospace;
  
  /* Shared values */
  --radius: 6px;
}
```

### Section Comments
```css
/* ---------- section name ---------- */
.selector { }
```

Use ASCII comment dividers to separate major sections in CSS files.

## Testing Checklist

Before shipping a new page/component:

- [ ] All text is readable at stated sizes (nothing below 11.5px)
- [ ] All interactive elements work with keyboard
- [ ] Tour (if present) highlights correct elements
- [ ] All animations have reduced-motion fallbacks
- [ ] Colors meet contrast requirements (WCAG AA minimum)
- [ ] Layout is responsive (test 1920px, 1280px, 768px)
- [ ] Flip tiles flip correctly on click and through their chart/table button
- [ ] Search (if present) dims non-matching sections
- [ ] Form inputs are 42px tall and styled consistently
- [ ] Numbers use tabular-nums
- [ ] Icons have appropriate aria-labels

---

**Summary**: This design system prioritizes readability, consistency, and accessibility. Every pattern here has been battle-tested in the Performance page. Use these guidelines as the foundation for all new pages — don't invent new patterns unless there's a clear gap.
