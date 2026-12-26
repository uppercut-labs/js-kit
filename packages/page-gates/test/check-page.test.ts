import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { checkPage, formatFindings } from "../src/index.js";
import type { Finding, PageGateOptions, PageReport, SkippableGate } from "../src/index.js";
import { openBrowser } from "./browser.js";
import { pageHtml } from "./pages.js";
import type { PagePlant } from "./pages.js";

let browser: Browser;
let page: Page;

beforeAll(async (): Promise<void> => {
  browser = await openBrowser();
  page = await browser.newPage({ viewport: { width: 390, height: 800 } });
});

afterAll(async (): Promise<void> => {
  await browser.close();
});

async function check(plant: PagePlant, options: PageGateOptions = {}): Promise<PageReport> {
  await page.setContent(pageHtml(plant));
  return await checkPage(page, options);
}

const EVERY_GATE: readonly SkippableGate[] = ["sideways-overflow", "clipped-text", "text-size", "tap-target", "raw-text", "contrast", "focus", "theme"];

function only(gate: SkippableGate): readonly SkippableGate[] {
  return EVERY_GATE.filter((name: SkippableGate): boolean => name !== gate);
}

describe("a sound page", (): void => {
  it("passes every check in both themes", async (): Promise<void> => {
    const report: PageReport = await check({});
    expect(formatFindings(report)).toBe("no findings");
    expect(report.passed).toBe(true);
    for (const gate of EVERY_GATE) expect(report.examined[gate], gate).toBeGreaterThan(0);
  });

  it("is left as it was: scroll place, focus and color scheme", async (): Promise<void> => {
    await page.setContent(pageHtml({ markup: `<div style="height: 3000px"></div><p>End of the list</p>` }));
    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator("#save").focus();
    await page.evaluate((): void => window.scrollTo(0, 700));
    expect((await checkPage(page)).passed).toBe(true);
    const after: readonly unknown[] = await page.evaluate((): readonly unknown[] => [window.scrollY, document.activeElement?.id, matchMedia("(prefers-color-scheme: dark)").matches, document.adoptedStyleSheets.length]);
    expect(after).toEqual([700, "save", true, 0]);
    await page.emulateMedia({ colorScheme: "light" });
  });
});

type Fault = {
  readonly gate: SkippableGate;
  readonly name: string;
  readonly plant: PagePlant;
  /** Found with `page.locator(selector)`; the id of the element at fault. */
  readonly at: string;
  readonly says: RegExp;
  readonly options?: PageGateOptions;
};

const FAULTS: readonly Fault[] = [
  { gate: "sideways-overflow", name: "a block wider than the page", plant: { markup: `<div><div id="bad" style="width: 700px">Wide table</div></div>` }, at: "bad", says: /326 px past the side of a 390 px wide page/ },
  { gate: "sideways-overflow", name: "text cut by a window that cannot scroll", plant: { style: "html, body { overflow-x: hidden; }", markup: `<p id="bad" style="white-space: nowrap">A long line that nobody can scroll to read, because the page hides what is past its edge</p>` }, at: "bad", says: /cannot be reached/ },
  { gate: "sideways-overflow", name: "a fixed bar wider than the window", plant: { markup: `<div style="position: fixed; bottom: 0; left: 0; width: 600px; text-align: right"><button id="bad" style="margin-right: 190px">Continue</button></div>` }, at: "bad", says: /cannot be reached/ },
  { gate: "clipped-text", name: "a name that ends in an ellipsis", plant: { markup: `<p id="bad" style="width: 90px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">Quarterly figures for the board</p>` }, at: "bad", says: /ends in an ellipsis/ },
  { gate: "clipped-text", name: "a paragraph cut after two lines", plant: { markup: `<p id="bad" style="display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; width: 160px">One two three four five six seven eight nine ten eleven twelve thirteen fourteen</p>` }, at: "bad", says: /cut off above or below by its own box/ },
  { gate: "clipped-text", name: "text cut by the box around it", plant: { markup: `<div id="frame" style="height: 26px; overflow: hidden"><p id="bad" style="margin: 0; padding-top: 14px">Half of this line shows</p></div>` }, at: "bad", says: /by #frame/ },
  { gate: "clipped-text", name: "a label wider than its button", plant: { markup: `<button id="bad" style="width: 60px; white-space: nowrap">Save every trip</button>` }, at: "bad", says: /outside its button/ },
  { gate: "text-size", name: "ten pixel text", plant: { markup: `<small id="bad" style="font-size: 10px">Terms apply</small>` }, at: "bad", says: /10 px text, under 12 px/ },
  { gate: "tap-target", name: "a sixteen pixel button", plant: { markup: `<p><button id="bad" style="min-height: 0; width: 16px; height: 16px; padding: 0" aria-label="Remove"></button></p>` }, at: "bad", says: /16 x 16 px to tap, under 24 x 24/ },
  { gate: "tap-target", name: "a forty pixel button on a phone page", plant: { markup: `<p><button id="bad" style="min-height: 0; height: 40px">Remove</button></p>` }, at: "bad", says: /under 44 x 44/, options: { minTargetPx: 44 } },
  { gate: "raw-text", name: "a value nobody filled in", plant: { markup: `<p id="bad">Hello undefined</p>` }, at: "bad", says: /never filled in/ },
  { gate: "raw-text", name: "a template token", plant: { markup: `<p id="bad">Hello {firstName}</p>` }, at: "bad", says: /template token/ },
  { gate: "contrast", name: "pale gray text", plant: { markup: `<p id="bad" style="color: #999; background: #fff">Optional</p>` }, at: "bad", says: /contrast 2\.84:1, under 4\.5:1/ },
  { gate: "contrast", name: "white text on a pale picture", plant: { markup: `<p id="bad" style="color: #fff; background: linear-gradient(90deg, #111, #ddd)">Over a gradient that starts dark and ends pale</p>` }, at: "bad", says: /under 4\.5:1/ },
  { gate: "contrast", name: "text over a sibling placed behind it", plant: { markup: `<div style="position: relative; height: 40px"><div style="position: absolute; inset: 0; background: #ffe08a"></div><p id="bad" style="position: relative; color: #fff; margin: 0">On a yellow card</p></div>` }, at: "bad", says: /contrast 1\.\d+:1/ },
  { gate: "contrast", name: "text faded by its parent", plant: { markup: `<div style="opacity: 0.35"><p id="bad">Faded note</p></div>` }, at: "bad", says: /under 4\.5:1/ },
  { gate: "contrast", name: "a pale placeholder", plant: { markup: `<input id="bad" class="pale" placeholder="Email" aria-label="Email"><style>.pale::placeholder { color: #bbb !important; }</style>` }, at: "bad", says: /under 4\.5:1/ },
  { gate: "contrast", name: "text scrolled out of view in its own area", plant: { markup: `<div tabindex="0" style="height: 60px; overflow-y: auto; background: #fff; color: #111"><p style="height: 200px">Top</p><p id="bad" style="color: #ccc">Bottom</p></div>` }, at: "bad", says: /contrast 1\.60:1/ },
  { gate: "focus", name: "a button with no focus style", plant: { markup: `<button id="bad" style="outline: none">Delete trip</button>` }, at: "bad", says: /looks the same when the keyboard focuses it/ },
  { gate: "focus", name: "a ring in the color of the page", plant: { markup: `<button id="bad" style="outline-color: var(--paper)">Delete trip</button>` }, at: "bad", says: /when the keyboard focuses it/ },
  { gate: "focus", name: "a ring too pale to see", plant: { markup: `<button id="bad" style="outline-color: color-mix(in srgb, var(--paper) 85%, var(--ink))">Delete trip</button>` }, at: "bad", says: /when the keyboard focuses it/ },
  { gate: "focus", name: "a ring cut away by the box around it", plant: { markup: `<div style="overflow: hidden; width: max-content"><button id="bad">Delete trip</button></div>` }, at: "bad", says: /when the keyboard focuses it/ },
  { gate: "focus", name: "a control that gives focus away", plant: { markup: `<button id="bad" onfocus="this.blur()">Delete trip</button>` }, at: "bad", says: /cannot take focus/ },
  { gate: "scroll-cue", name: "a bordered scroll area with nothing to say there is more", plant: { markup: `<div id="bad" tabindex="0" style="border: 4px solid; height: 60px; overflow-y: auto; mask-image: linear-gradient(#000, #000)"><p style="height: 300px">First of many</p></div>` }, at: "bad", says: /hides \d+ px below/, options: { scrollCue: "[data-more]" } },
];

describe("a page with one fault", (): void => {
  it.each(FAULTS)("$gate: $name", async ({ gate, plant, at, says, options }: Fault): Promise<void> => {
    const report: PageReport = await check(plant, { skip: only(gate), ...options });
    expect(report.passed).toBe(false);
    expect(new Set(report.findings.map((finding: Finding): string => finding.gate))).toEqual(new Set([gate]));
    for (const finding of report.findings) {
      expect(await page.locator(finding.selector).getAttribute("id"), formatFindings(report)).toBe(at);
      expect(finding.reason).toMatch(says);
    }
  });

  it("finds a fault that is only in the dark theme, and names the theme", async (): Promise<void> => {
    const report: PageReport = await check({ style: "@media (prefers-color-scheme: dark) { #save { color: #8ab4f8; } }" });
    expect(report.findings.map(({ gate, theme, selector }: Finding): readonly (string | undefined)[] => [gate, theme, selector])).toEqual([["contrast", "dark", "#save"]]);
  });

  it("reads the colors after a slow change of theme, not during it", async (): Promise<void> => {
    const report: PageReport = await check({ style: "body { transition: background-color 600ms, color 600ms; }" }, { skip: only("contrast") });
    expect(formatFindings(report)).toBe("no findings");
  });

  it("finds text inside an open shadow root, with a selector that leads to it", async (): Promise<void> => {
    await page.setContent(pageHtml({ markup: `<div id="host"></div>` }));
    await page.evaluate((): void => {
      let root: ShadowRoot | undefined = document.querySelector("#host")?.attachShadow({ mode: "open" });
      if (root) root.innerHTML = `<p>Fine</p><p class="note" style="font-size: 9px; color: #ccc; background: #fff">Tiny</p>`;
    });
    const report: PageReport = await checkPage(page, { themes: ["light"] });
    expect(report.findings.map((finding: Finding): string => finding.gate).sort()).toEqual(["contrast", "text-size"]);
    for (const finding of report.findings) expect(await page.locator(finding.selector).getAttribute("class")).toBe("note");
  });

  it("still sees sideways overflow when the phone widens its window to fit it", async (): Promise<void> => {
    const phone: Page = await browser.newPage({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    await phone.setContent(pageHtml({ markup: `<div id="bad" style="width: 700px">Wide table</div>` }));
    const grown: number = await phone.evaluate((): number => window.innerWidth);
    expect(grown).toBeGreaterThan(390);
    const report: PageReport = await checkPage(phone, { skip: only("sideways-overflow") });
    expect(report.findings.map((finding: Finding): string => finding.selector)).toEqual(["#bad"]);
    await phone.close();
  });
});

describe("what covers what", (): void => {
  it("judges only the open dialog, and not the page behind it", async (): Promise<void> => {
    await page.setContent(pageHtml({ markup: `<p style="color: #ccc; background: #fff">Behind the dialog</p><dialog id="ask" style="background: var(--paper); color: var(--ink)"><p>Delete this trip?</p><button>Delete</button></dialog>` }));
    await page.evaluate((): void => document.querySelector<HTMLDialogElement>("#ask")?.showModal());
    expect(formatFindings(await checkPage(page))).toBe("no findings");
  });

  it("does not judge text by the notice that lies over it", async (): Promise<void> => {
    const report: PageReport = await check({ markup: `<div style="position: fixed; left: 0; right: 0; bottom: 0; height: 780px; background: #101010; color: #fff"><p>We use cookies</p></div>` }, { themes: ["light"], skip: only("contrast") });
    expect(formatFindings(report)).toBe("no findings");
  });

  it("takes a visible cue for a scroll area, and a scroll area at its end", async (): Promise<void> => {
    const area: (after: string) => string = (after: string): string => `<div class="area" tabindex="0" style="height: 60px; overflow-y: auto"><p style="height: 300px">First of many</p></div>${after}`;
    const report: PageReport = await check({ markup: area("<p data-more>More below</p>") }, { scrollCue: "[data-more]", skip: only("scroll-cue") });
    expect(formatFindings(report)).toBe("no findings");
    await page.setContent(pageHtml({ markup: area("") }));
    await page.locator(".area").evaluate((element: Element): void => element.scrollTo(0, 9_999));
    expect(formatFindings(await checkPage(page, { scrollCue: "[data-more]", skip: only("scroll-cue") }))).toBe("no findings");
  });
});

describe("layout rules", (): void => {
  const twoParts: string = `<div id="card" style="position: relative; height: 60px"><p id="inside">Inside</p></div><div id="bar" style="height: 40px">Bar</div>`;
  const rules: NonNullable<PageGateOptions["layout"]> = { contain: [{ parent: "#card", child: "#inside" }], separate: [{ a: "#card", b: "#bar" }], inViewport: ["#main > h1"] };

  it("passes when everything is in its place", async (): Promise<void> => {
    expect(formatFindings(await check({ markup: twoParts }, { layout: rules, skip: only("layout") }))).toBe("no findings");
  });

  it.each([
    ["a child outside its parent", "#inside { position: absolute; top: 50px; }", /outside #card/],
    ["two parts that overlap", "#bar { margin-top: -20px; }", /overlaps #bar by/],
    ["a part outside the window", "#main > h1 { position: relative; top: -60px; }", /outside the window/],
    ["a part that is not there", "#bar { display: none; }", /nothing visible matches #bar/],
  ] as const)("finds %s", async (_name: string, style: string, says: RegExp): Promise<void> => {
    const report: PageReport = await check({ markup: twoParts, style }, { layout: rules, skip: only("layout") });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.reason).toMatch(says);
  });
});

describe("a page that never rendered", (): void => {
  let server: Server;
  let origin: string;

  beforeAll(async (): Promise<void> => {
    server = createServer((request: IncomingMessage, response: ServerResponse): void => {
      const status: number = Number(new URL(request.url ?? "/", "http://localhost").searchParams.get("status") ?? "200");
      response.writeHead(status, { "content-type": "text/html" }).end(pageHtml());
    });
    await new Promise<void>((resolve: () => void): void => { server.listen(0, "127.0.0.1", resolve); });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll((): void => { server.close(); });

  it.each([
    ["an empty root element", `<div id="root"></div>`],
    ["text that is still invisible", `<div style="opacity: 0"><p>Fading in</p></div>`],
    ["a script and nothing else", `<script type="application/json">{"a": 1}</script>`],
  ])("fails with %s", async (_name: string, body: string): Promise<void> => {
    const report: PageReport = await check({ body });
    expect(report.findings.map((finding: Finding): string => finding.gate)).toEqual(["rendered"]);
    expect(report.findings[0]?.reason).toContain("nothing was drawn");
    expect(report.passed).toBe(false);
  });

  it("fails on a page nobody opened", async (): Promise<void> => {
    const fresh: Page = await browser.newPage();
    expect((await checkPage(fresh)).findings[0]?.reason).toContain("never opened");
    await fresh.close();
  });

  it("fails when the address could not be opened", async (): Promise<void> => {
    const fresh: Page = await browser.newPage();
    await fresh.goto("http://127.0.0.1:1/").catch((): null => null);
    await fresh.waitForURL("chrome-error://**");
    expect((await checkPage(fresh)).findings[0]?.reason).toContain("could not be opened");
    await fresh.close();
  });

  it("fails on a server error however good the error page looks, unless it was expected", async (): Promise<void> => {
    await page.goto(`${origin}/?status=500`);
    expect((await checkPage(page)).findings[0]?.reason).toContain("the server answered 500");
    await page.goto(`${origin}/?status=404`);
    expect(formatFindings(await checkPage(page, { status: 404 }))).toBe("no findings");
    await page.goto(origin);
    expect((await checkPage(page, { status: 404 })).findings[0]?.reason).toContain("404 was expected");
  });

  it("fails when what the caller waits for never shows", async (): Promise<void> => {
    const report: PageReport = await check({}, { ready: "#results", timeoutMs: 200 });
    expect(report.findings).toEqual([{ gate: "rendered", selector: "#results", reason: "nothing visible matched #results within 200 ms" }]);
  });
});

describe("a check that had nothing to look at", (): void => {
  it("fails and says how to leave it out", async (): Promise<void> => {
    const report: PageReport = await check({ body: "<p>Only words here</p>" });
    expect(report.findings.map((finding: Finding): string => finding.gate)).toEqual(["tap-target", "focus", "focus"]);
    expect(report.findings[0]?.reason).toContain(`skip: ["tap-target"]`);
    expect((await check({ body: "<p>Only words here</p>" }, { skip: ["tap-target", "focus"] })).passed).toBe(true);
  });

  it("fails when both themes are painted the same, because one was never checked", async (): Promise<void> => {
    const plant: PagePlant = { body: `<p style="background: #fff; color: #111">One theme</p>`, style: "@media (prefers-color-scheme: dark) { :root { --ink: #1b1f24; --paper: #ffffff; } }" };
    const report: PageReport = await check(plant, { skip: ["tap-target", "focus"] });
    expect(report.findings.map((finding: Finding): string => finding.gate)).toEqual(["theme"]);
    expect(report.findings[0]?.reason).toContain(`themes: ["light"]`);
    expect((await check(plant, { skip: ["tap-target", "focus"], themes: ["light"] })).passed).toBe(true);
  });
});

describe("options", (): void => {
  it("switches a theme the page keeps itself", async (): Promise<void> => {
    const themes: PageGateOptions["themes"] = ["light", { name: "sepia", apply: async (target: Page): Promise<void> => { await target.evaluate((): void => { document.body.style.cssText = "background: #f4ecd8; color: #b8a888"; }); } }];
    const report: PageReport = await check({}, { themes, skip: only("contrast") });
    expect(new Set(report.findings.map((finding: Finding): string | undefined => finding.theme))).toEqual(new Set(["sepia"]));
  });

  it("leaves out what is exempt, and only there", async (): Promise<void> => {
    const plant: PagePlant = { markup: `<div class="legal"><p style="font-size: 9px">Exempt</p></div><p id="bad" style="font-size: 9px">Not exempt</p>` };
    const report: PageReport = await check(plant, { skip: only("text-size"), exempt: [{ gate: "text-size", selector: ".legal", reason: "set by the printer" }] });
    expect(report.findings.map((finding: Finding): string => finding.selector)).toEqual(["#bad"]);
  });

  it.each([
    ["a check that does not exist", { skip: ["contrst"] }, /no check called "contrst"/],
    ["an exemption without a reason", { exempt: [{ gate: "focus", selector: "p", reason: " " }] }, /has no reason/],
    ["no themes", { themes: [] }, /themes is empty/],
    ["layout with no rules", { layout: {} }, /layout has no rules/],
  ] as const)("refuses %s", async (_name: string, options: unknown, says: RegExp): Promise<void> => {
    await expect(checkPage(page, options as PageGateOptions)).rejects.toThrow(says);
  });
});
