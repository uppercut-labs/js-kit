import type { JSHandle, Page } from "playwright-core";
import { checkPage } from "./check-page.js";
import { createProbe } from "./probe.js";
import type { PageProbe } from "./probe.js";
import type { Finding, GateName, PageReport, PageState, StateGateOptions } from "./types.js";

type Place = { readonly state: string; readonly box: readonly number[] };

const DEFAULT_TIMEOUT_MS: number = 10_000;
const POLL_MS: number = 100;

/** Waits until the state's own element is visible with something to read in it. */
async function waitForWords(page: Page, selector: string, timeoutMs: number): Promise<string> {
  const deadline: number = Date.now() + timeoutMs;
  for (;;) {
    const probe: JSHandle<PageProbe> = await page.evaluateHandle(createProbe);
    const words: string = await probe.evaluate((inPage: PageProbe, wanted: string): string => inPage.readableText(wanted), selector);
    await probe.dispose();
    if (words !== "" || Date.now() >= deadline) return words;
    await page.waitForTimeout(POLL_MS);
  }
}

/**
 * Puts the page in each state in turn (empty, error, loading, full) and runs `checkPage` on it. A state
 * whose element never appears, or appears with nothing to read, is a finding, and so is one that reads
 * exactly like an earlier state: otherwise a broken error page passes by being the ordinary page.
 */
export async function checkStates(page: Page, states: readonly PageState[], options: StateGateOptions = {}): Promise<PageReport> {
  if (states.length === 0) throw new TypeError("page-gates: there are no states to check");
  const names: ReadonlySet<string> = new Set(states.map(({ name }: PageState): string => name));
  if (names.size !== states.length) throw new TypeError("page-gates: two states have the same name");
  let findings: Finding[] = [];
  let examined: Partial<Record<GateName, number>> = { state: states.length };
  let wordsByState: Map<string, string> = new Map();
  let places: Map<string, Place> = new Map();

  for (const state of states) {
    await state.arrange(page);
    const words: string = await waitForWords(page, state.shows, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (words === "") {
      findings.push({ gate: "state", selector: state.shows, state: state.name, reason: `the ${state.name} state never showed: nothing visible with words in it matches ${state.shows}` });
      continue;
    }
    const probe: JSHandle<PageProbe> = await page.evaluateHandle(createProbe);
    const pageWords: string = await probe.evaluate((inPage: PageProbe): string => inPage.readableText("body"));
    const twin: string | undefined = wordsByState.get(pageWords);
    if (twin !== undefined) findings.push({ gate: "state", selector: "body", state: state.name, reason: `reads exactly like the ${twin} state, so one of the two never showed` });
    wordsByState.set(pageWords, state.name);

    for (const anchor of options.anchors ?? []) {
      const box: readonly number[] | null = await probe.evaluate((inPage: PageProbe, selector: string): readonly number[] | null => inPage.boxOf(selector), anchor);
      const first: Place | undefined = places.get(anchor);
      if (box === null) {
        findings.push({ gate: "state", selector: anchor, state: state.name, reason: `${anchor} must stay in place in every state, and it is not on the page` });
      } else if (first === undefined) {
        places.set(anchor, { state: state.name, box });
      } else if (first.box.join() !== box.join()) {
        findings.push({ gate: "state", selector: anchor, state: state.name, reason: `moved: x, y, width, height are ${box.join(", ")}, and were ${first.box.join(", ")} in ${first.state}` });
      }
    }
    await probe.dispose();

    const pageReport: PageReport = await checkPage(page, options);
    findings.push(...pageReport.findings.map((finding: Finding): Finding => ({ ...finding, state: state.name })));
    for (const [gate, count] of Object.entries(pageReport.examined) as readonly (readonly [GateName, number])[]) examined[gate] = (examined[gate] ?? 0) + count;
  }
  return { passed: findings.length === 0, findings, examined };
}
