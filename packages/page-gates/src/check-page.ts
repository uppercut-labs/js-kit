import type { ElementHandle, JSHandle, Locator, Page } from "playwright-core";
import { createProbe } from "./probe.js";
import type { FocusAttempt, PageProbe, PageSize, PictureTile, ProbeFinding, ProbeResult } from "./probe.js";
import type { ColorScheme, CustomTheme, Finding, GateName, PageGateOptions, PageReport, SkippableGate, Theme } from "./types.js";

const DEFAULT_TIMEOUT_MS: number = 10_000;
const DEFAULT_MIN_TEXT_PX: number = 12;
const DEFAULT_MIN_TARGET_PX: number = 24;
const DEFAULT_MIN_FOCUS_CONTRAST: number = 3;
/** Chromium cannot draw a picture taller than its largest texture, so a long page is read in pieces. */
const TILE_HEIGHT_PX: number = 4_000;
const SKIPPABLE_GATES: readonly SkippableGate[] = [
  "sideways-overflow", "clipped-text", "text-size", "tap-target", "raw-text", "contrast", "focus", "theme", "scroll-cue", "layout",
];

/** Collects findings and counts for one page in one state. */
type Tally = {
  readonly findings: Finding[];
  readonly examined: Partial<Record<GateName, number>>;
};

function readTheme(theme: Theme): CustomTheme {
  return typeof theme === "string" ? { name: theme, colorScheme: theme } : theme;
}

/** Refuses options that would quietly check less than the caller thinks. */
function assertOptions(options: PageGateOptions): void {
  const named: readonly string[] = [...(options.skip ?? []), ...(options.exempt ?? []).map(({ gate }: { readonly gate: SkippableGate }): string => gate)];
  for (const gate of named) {
    if (!SKIPPABLE_GATES.some((known: SkippableGate): boolean => known === gate)) throw new TypeError(`page-gates: there is no check called "${gate}"`);
  }
  for (const { gate, selector, reason } of options.exempt ?? []) {
    if (reason.trim() === "") throw new TypeError(`page-gates: the exemption of ${selector} from ${gate} has no reason`);
  }
  if (options.themes?.length === 0) throw new TypeError("page-gates: themes is empty, so no theme would be checked");
  const { contain = [], separate = [], inViewport = [] }: NonNullable<PageGateOptions["layout"]> = options.layout ?? { inViewport: ["html"] };
  if (contain.length + separate.length + inViewport.length === 0) throw new TypeError("page-gates: layout has no rules, so nothing would be checked");
}

async function waitForReady(page: Page, selector: string, timeoutMs: number): Promise<Finding | null> {
  const target: Locator = page.locator(selector).filter({ visible: true }).first();
  try {
    await target.waitFor({ state: "visible", timeout: timeoutMs });
    return null;
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") return { gate: "rendered", selector, reason: `nothing visible matched ${selector} within ${timeoutMs} ms` };
    throw error;
  }
}

async function readColorScheme(page: Page): Promise<ColorScheme> {
  return await page.evaluate((): ColorScheme => matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
}

async function takeTiles(page: Page, size: PageSize): Promise<readonly PictureTile[]> {
  let tiles: PictureTile[] = [];
  for (let top: number = 0; top < size.height; top += TILE_HEIGHT_PX) {
    const height: number = Math.min(TILE_HEIGHT_PX, size.height - top);
    const png: Buffer = await page.screenshot({ fullPage: true, clip: { x: 0, y: top, width: size.width, height }, scale: "css", animations: "disabled", caret: "hide" });
    tiles.push({ top, pngBase64: png.toString("base64") });
  }
  return tiles;
}

async function checkContrast(page: Page, probe: JSHandle<PageProbe>): Promise<ProbeResult> {
  const size: PageSize = await probe.evaluate((inPage: PageProbe): PageSize => inPage.hideText());
  try {
    const tiles: readonly PictureTile[] = await takeTiles(page, size);
    // The letters come back only after they were judged, so the text sits where the picture shows it.
    return await probe.evaluate((inPage: PageProbe, read: readonly PictureTile[]): Promise<ProbeResult> => inPage.contrast(read), tiles);
  } finally {
    await probe.evaluate((inPage: PageProbe): void => inPage.showText());
  }
}

async function checkFocus(page: Page, probe: JSHandle<PageProbe>, minContrast: number): Promise<ProbeResult> {
  const count: number = await probe.evaluate((inPage: PageProbe): number => inPage.focusCount());
  const previous: ElementHandle | null = (await page.evaluateHandle((): Element | null => document.activeElement)).asElement();
  let findings: ProbeFinding[] = [];
  // A key press puts the browser in keyboard mode, so :focus-visible applies when a script moves focus.
  await page.keyboard.press("Shift");
  for (let index: number = 0; index < count; index += 1) {
    const attempt: FocusAttempt = await probe.evaluate((inPage: PageProbe, at: number): Promise<FocusAttempt> => inPage.focusOn(at), index);
    if (attempt.kind === "refused") {
      findings.push({ selector: attempt.selector, reason: attempt.reason });
      continue;
    }
    const focused: Buffer = await page.screenshot({ clip: attempt.clip, scale: "css", animations: "disabled", caret: "hide" });
    await probe.evaluate((inPage: PageProbe): Promise<void> => inPage.blurFocus());
    const rest: Buffer = await page.screenshot({ clip: attempt.clip, scale: "css", animations: "disabled", caret: "hide" });
    const changed: number = await probe.evaluate(
      (inPage: PageProbe, [before, after, contrast]: readonly [string, string, number]): Promise<number> => inPage.focusChange(before, after, contrast),
      [rest.toString("base64"), focused.toString("base64"), minContrast] as const,
    );
    if (changed >= Math.max(1, attempt.neededPixels)) continue;
    const seen: string = changed === 0 ? "looks the same" : `changes only ${changed} px`;
    findings.push({ selector: attempt.selector, reason: `${attempt.label} ${seen} when the keyboard focuses it (pixels that change by ${minContrast}:1 or more are counted)` });
  }
  await probe.evaluate((inPage: PageProbe): void => inPage.finishFocus());
  await previous?.evaluate((element: Element | SVGElement | HTMLElement): void => { if (element instanceof HTMLElement) element.focus({ preventScroll: true }); });
  return { examined: count, findings };
}

/** Adds a check's result, leaving out what the caller exempted, and fails a check that had nothing to look at. */
async function record(tally: Tally, probe: JSHandle<PageProbe>, gate: SkippableGate, result: ProbeResult, options: PageGateOptions, theme?: string): Promise<void> {
  const place: Pick<Finding, "theme"> = theme === undefined ? {} : { theme };
  tally.examined[gate] = (tally.examined[gate] ?? 0) + result.examined;
  if (result.examined === 0) {
    tally.findings.push({ gate, selector: "html", reason: `there was nothing to check; if that is right for this page, leave the check out with skip: ["${gate}"]`, ...place });
  }
  const exempt: readonly string[] = (options.exempt ?? []).filter((entry: { readonly gate: SkippableGate }): boolean => entry.gate === gate).map(({ selector }: { readonly selector: string }): string => selector);
  for (const finding of result.findings) {
    let isExempt: boolean = false;
    for (const selector of exempt) {
      isExempt ||= await probe.evaluate((inPage: PageProbe, [found, allowed]: readonly [string, string]): boolean => inPage.within(found, allowed), [finding.selector, selector] as const);
    }
    if (!isExempt) tally.findings.push({ gate, ...finding, ...place });
  }
}

function report(tally: Tally): PageReport {
  return { passed: tally.findings.length === 0, findings: tally.findings, examined: tally.examined };
}

/**
 * Runs the checks on a page that is already open and in the state to be judged. The page is put back as
 * it was: scroll places, focus and the emulated color scheme.
 */
export async function checkPage(page: Page, options: PageGateOptions = {}): Promise<PageReport> {
  assertOptions(options);
  let tally: Tally = { findings: [], examined: {} };
  const skipped: ReadonlySet<GateName> = new Set(options.skip);

  if (options.ready !== undefined) {
    const missing: Finding | null = await waitForReady(page, options.ready, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (missing) {
      tally.findings.push(missing);
      return report(tally);
    }
  }
  let probe: JSHandle<PageProbe> = await page.evaluateHandle(createProbe);
  await probe.evaluate((inPage: PageProbe): Promise<void> => inPage.settle());
  const blank: readonly ProbeFinding[] = await probe.evaluate((inPage: PageProbe, status: number | undefined): readonly ProbeFinding[] => inPage.rendered(status), options.status);
  tally.examined.rendered = 1;
  if (blank.length > 0) {
    tally.findings.push(...blank.map((finding: ProbeFinding): Finding => ({ gate: "rendered", ...finding })));
    return report(tally);
  }

  const { minTextPx = DEFAULT_MIN_TEXT_PX, minTargetPx = DEFAULT_MIN_TARGET_PX, minFocusContrast = DEFAULT_MIN_FOCUS_CONTRAST, scrollCue, layout }: PageGateOptions = options;
  const run: (gate: SkippableGate, check: () => Promise<ProbeResult>, theme?: string) => Promise<void> = async (gate: SkippableGate, check: () => Promise<ProbeResult>, theme?: string): Promise<void> => {
    if (!skipped.has(gate)) await record(tally, probe, gate, await check(), options, theme);
  };
  await run("sideways-overflow", (): Promise<ProbeResult> => probe.evaluate((inPage: PageProbe): ProbeResult => inPage.sidewaysOverflow()));
  await run("clipped-text", (): Promise<ProbeResult> => probe.evaluate((inPage: PageProbe): ProbeResult => inPage.clippedText()));
  await run("text-size", (): Promise<ProbeResult> => probe.evaluate((inPage: PageProbe, least: number): ProbeResult => inPage.textSize(least), minTextPx));
  await run("tap-target", (): Promise<ProbeResult> => probe.evaluate((inPage: PageProbe, least: number): ProbeResult => inPage.tapTargets(least), minTargetPx));
  await run("raw-text", (): Promise<ProbeResult> => probe.evaluate((inPage: PageProbe): ProbeResult => inPage.rawText()));
  if (scrollCue !== undefined) {
    await run("scroll-cue", (): Promise<ProbeResult> => probe.evaluate((inPage: PageProbe, cue: string): ProbeResult => inPage.scrollCues(cue), scrollCue));
  }
  if (layout !== undefined) {
    await run("layout", (): Promise<ProbeResult> => probe.evaluate((inPage: PageProbe, rules: NonNullable<PageGateOptions["layout"]>): ProbeResult => inPage.layout(rules), layout));
  }

  if (!skipped.has("contrast") || !skipped.has("focus") || !skipped.has("theme")) {
    const before: ColorScheme = await readColorScheme(page);
    let painted: Map<string, string> = new Map();
    try {
      for (const theme of (options.themes ?? ["light", "dark"]).map(readTheme)) {
        if (theme.colorScheme !== undefined) await page.emulateMedia({ colorScheme: theme.colorScheme });
        if (theme.apply) {
          await theme.apply(page);
          // The page may have been loaded again, which throws the probe away.
          probe = await page.evaluateHandle(createProbe);
        }
        await probe.evaluate((inPage: PageProbe): Promise<void> => inPage.settle());
        const colors: string = await probe.evaluate((inPage: PageProbe): string => inPage.colorFingerprint());
        const twin: string | undefined = painted.get(colors);
        const same: readonly ProbeFinding[] = twin === undefined ? [] : [{ selector: "html", reason: `${theme.name} is painted in exactly the colors of ${twin}, so one of them was never checked; if the page has one theme, pass themes: ["${twin}"]` }];
        painted.set(colors, theme.name);
        await run("theme", (): Promise<ProbeResult> => Promise.resolve({ examined: 1, findings: same }), theme.name);
        if (twin !== undefined) continue;
        await run("contrast", (): Promise<ProbeResult> => checkContrast(page, probe), theme.name);
        await run("focus", (): Promise<ProbeResult> => checkFocus(page, probe, minFocusContrast), theme.name);
      }
    } finally {
      await page.emulateMedia({ colorScheme: before });
    }
  }
  await probe.dispose();
  return report(tally);
}
