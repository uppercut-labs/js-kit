/** The page every fault below is planted in. It passes every check in both themes. */
const STYLE: string = `
:root { color-scheme: light dark; --ink: #1b1f24; --paper: #ffffff; --accent: #0b57d0; --on-accent: #ffffff; }
@media (prefers-color-scheme: dark) { :root { --ink: #e8eaed; --paper: #14171a; --accent: #a8c7fa; --on-accent: #062e6f; } }
* { box-sizing: border-box; }
html, body { margin: 0; }
body { background: var(--paper); color: var(--ink); font: 16px/1.5 sans-serif; padding: 16px; }
a { color: var(--accent); }
button, .button { background: var(--accent); color: var(--on-accent); border: 0; border-radius: 8px; font: inherit; min-height: 44px; padding: 8px 16px; }
input { background: var(--paper); color: var(--ink); border: 1px solid var(--ink); font: inherit; min-height: 44px; padding: 8px; }
input::placeholder { color: var(--ink); opacity: 0.8; }
:focus-visible { outline: 3px solid var(--ink); outline-offset: 2px; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.scroller { width: 200px; overflow-x: auto; }
.scroller div { width: 900px; }
.closed { height: 0; overflow: hidden; }
.tight { line-height: 1; overflow: hidden; }
.card { opacity: 0.9; background: var(--ink); color: var(--paper); padding: 8px; }
.gradient { background: linear-gradient(90deg, #0b57d0, #0842a0); -webkit-background-clip: text; background-clip: text; color: transparent; }
@media (prefers-color-scheme: dark) { .gradient { background-image: linear-gradient(90deg, #a8c7fa, #d3e3fd); } }
.drawer { position: fixed; top: 0; right: -300px; width: 300px; }
.skip { position: absolute; left: 16px; top: -80px; transition: top 200ms; }
.skip:focus { top: 16px; background: var(--paper); padding: 12px; }
.small-face { position: relative; min-height: 0; width: 16px; height: 16px; padding: 0; }
.small-face::after { content: ""; position: absolute; inset: -14px; }
`;

const BODY: string = `
<a class="skip" href="#main">Skip to the list</a>
<main id="main">
  <h1 class="tight">Your trips</h1>
  <p>Plan a trip, or <a id="inline" href="#help">read how it works</a> first.</p>
  <label>Search <input id="search" placeholder="City"></label>
  <p><button id="save">Save trip</button></p>
  <p style="padding: 20px"><button id="tiny" class="small-face" aria-label="Close"></button></p>
  <p><label for="done" style="display: inline-block; padding: 10px 0">Done with this trip</label> <input id="done" type="checkbox" style="min-height: 0"></p>
  <div class="scroller" tabindex="0" role="group" aria-label="Days"><div>Monday, Tuesday, Wednesday, Thursday, Friday, Saturday, Sunday</div></div>
  <div class="closed"><p>Hidden until it is opened</p></div>
  <p class="card">Two trips this month</p>
  <h2 class="gradient">Next month</h2>
  <p><code>{name} is undefined</code></p>
  <p><button disabled style="opacity: 0.4">Send</button></p>
  <span class="sr-only">Loaded</span>
</main>
<nav class="drawer" aria-label="Menu"><p>Settings</p></nav>
`;

export type PagePlant = {
  /** Styles added after the page's own. */
  readonly style?: string;
  /** Markup added at the end of the page's main part. */
  readonly markup?: string;
  /** Replaces the whole body. */
  readonly body?: string;
};

export function pageHtml(plant: PagePlant = {}): string {
  const body: string = plant.body ?? BODY.replace("</main>", `${plant.markup ?? ""}</main>`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Trips</title><style>${STYLE}${plant.style ?? ""}</style></head><body>${body}</body></html>`;
}
