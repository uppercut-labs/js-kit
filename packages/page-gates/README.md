# @uppercut-labs/page-gates

Checks a page that is already open in Playwright and returns what is wrong with it, each with a selector and a reason: sideways overflow, cut-off text, small text, small tap targets, contrast and visible focus in each theme, values nobody filled in, and empty or error states that never showed.

It takes the `Page` you have and never starts a browser. A page that never rendered fails, and so does a check that found nothing to look at.

## Install

```sh
npm install --save-dev @uppercut-labs/page-gates playwright-core
```

Playwright is a peer dependency, so you choose the version. There are no others.

## Use

```ts
import { checkPage, formatFindings } from "@uppercut-labs/page-gates";

const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
await page.goto("http://127.0.0.1:4173/");

const report = await checkPage(page, { ready: "h1", minTargetPx: 44 });
console.log(formatFindings(report));
process.exitCode = report.passed ? 0 : 1;
```

A page with a wide table, a 30 px button with no focus style and pale small print prints:

```text
sideways-overflow: "Price list" reaches 326 px past the side of a 390 px wide page, so the page scrolls sideways
    at #prices
tap-target: "Buy" is 60 x 30 px to tap, under 44 x 44
    at #buy
contrast (light): "Prices include tax" has contrast 2.84:1, under 4.5:1 for 14 px text
    at body > main > p
focus (light): "Buy" looks the same when the keyboard focuses it (pixels that change by 3:1 or more are counted)
    at #buy
focus (dark): "Buy" looks the same when the keyboard focuses it (pixels that change by 3:1 or more are counted)
    at #buy
```

Check the states people see less often in the same way. Each state says how to reach it and what shows only then:

```ts
import { checkStates } from "@uppercut-labs/page-gates";

const report = await checkStates(page, [
  { name: "full", shows: "#trips li", arrange: (p) => open(p, "two-trips.json") },
  { name: "empty", shows: "#no-trips", arrange: (p) => open(p, "none.json") },
  { name: "failed", shows: "[role=alert]", arrange: (p) => openWithStatus(p, 503) },
], { anchors: ["header", "main"] });
```

## Checks

| Check | Fails when |
| --- | --- |
| `rendered` | Nothing was drawn, `ready` never showed, the browser shows its own error page, or the server answered 400 or more. The other checks are then not run |
| `sideways-overflow` | The page scrolls sideways, or the window cuts text, a control or a picture that nobody can scroll to. Names the deepest elements that cause it |
| `clipped-text` | Text is cut by its own box or one around it, ends in an ellipsis, or runs out of its button |
| `text-size` | Text is smaller than `minTextPx` |
| `tap-target` | A control is smaller than `minTargetPx` either way. Its labels count, and so does a larger area made with `::after`. A link inside a sentence is left out |
| `raw-text` | A person can read `undefined`, `NaN`, `null`, `[object Object]`, `Invalid Date` or a template token such as `{name}`, outside `code` and `pre` |
| `contrast` | Text is under 4.5:1, or under 3:1 when it is large, against the pixels really behind it. Runs in each theme |
| `focus` | A control looks the same with keyboard focus, cannot take it, or takes it outside the window. Runs in each theme |
| `theme` | Two themes are painted in the same colors, so one of them was never checked |
| `scroll-cue` | With `scrollCue`: a scroll area has more below, and neither a scrollbar nor your cue says so |
| `layout` | With `layout`: a part is outside its parent, two parts overlap, or a part is outside the window |
| `state` | In `checkStates`: a state never showed, had nothing to read, reads exactly like another one, or an anchor moved |

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `ready` | none | A selector that must be visible before anything is judged |
| `timeoutMs` | `10000` | How long to wait for `ready` and for a state's `shows` |
| `status` | none | The HTTP status to expect, for an error page checked on purpose |
| `themes` | `["light", "dark"]` | `"light"` and `"dark"` emulate the system's color scheme. For a page that keeps its own setting, give `{ name, colorScheme?, apply(page) }` |
| `skip` | none | Checks to leave out |
| `exempt` | none | `{ gate, selector, reason }`: leaves out everything inside the selector for one check. The reason is required |
| `minTextPx` | `12` | Smallest text |
| `minTargetPx` | `24` | Smallest tap target. 44 suits a phone page |
| `minFocusContrast` | `3` | How far a pixel must move for focus to count as seen (WCAG 1.4.11) |
| `scrollCue` | none | The selector of what your page shows beside or in a scroll area with more below |
| `layout` | none | `{ contain: [{ parent, child }], separate: [{ a, b }], inViewport: [selector] }` |
| `anchors` | none | `checkStates` only: selectors that keep their place and size in every state |

`checkPage` and `checkStates` return `{ passed, findings, examined }`. A finding is `{ gate, selector, reason, theme?, state? }`, and `page.locator(finding.selector)` leads to the element, also inside open shadow roots. `examined` says how many elements each check looked at. `formatFindings(report)` makes the text above. Options that would quietly check less, such as a check name with a typo, throw a `TypeError`.

## Rules it keeps

- Contrast is read from a picture of the page with its letters made transparent, so gradients, pictures, faded groups and parts placed behind the text all count. The worst color that covers at least 3% of the text's box is the one used.
- Focus is judged by comparing pictures with and without it, so a ring in the page's own color, or one cut away by the box around it, does not pass.
- Page width is compared with `documentElement.clientWidth`. On an emulated phone `innerWidth` grows to fit a page that is too wide, so a test against it passes until the page is four times the width of the phone.
- Only the open dialog is judged while one is open. Disabled controls and text under a cookie notice are not judged for contrast.
- The page is put back as it was: scroll places, focus and color scheme. A theme's own `apply` is yours to undo.

## Limits

- It does not check names, roles or the rest of WCAG. Run axe-core beside it.
- `tap-target` is stricter than WCAG 2.5.8, which lets a small target pass when there is empty space around it.
- Text drawn in an SVG or a canvas, and anything in an `iframe`, is not read.
- Focus takes two pictures for each control and theme, about 0.15 seconds each time. A video or GIF that plays behind a control can look like a focus change.
- A strip that slides text past its edge on purpose is reported by `clipped-text`. Exempt it.

## Tests

```sh
npm install && npm test
```

The tests drive a real browser: one page that passes everything, and one page for each fault. They use the browser named by `QA_BROWSER`, else an installed Edge or Chrome, else Playwright's own Chromium, and they fail when there is none.

## License

MIT
