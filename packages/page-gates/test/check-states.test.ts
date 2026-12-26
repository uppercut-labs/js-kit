import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { checkStates, formatFindings } from "../src/index.js";
import type { Finding, PageReport, PageState } from "../src/index.js";
import { openBrowser } from "./browser.js";
import { pageHtml } from "./pages.js";

let browser: Browser;
let page: Page;

beforeAll(async (): Promise<void> => {
  browser = await openBrowser();
  page = await browser.newPage({ viewport: { width: 390, height: 800 } });
});

afterAll(async (): Promise<void> => {
  await browser.close();
});

function state(name: string, markup: string, style: string = ""): PageState {
  return { name, shows: `#${name}`, arrange: async (target: Page): Promise<void> => target.setContent(pageHtml({ markup, style })) };
}

const FULL: PageState = state("full", `<p id="full">Two trips</p>`);
const EMPTY: PageState = state("empty", `<p id="empty">No trips yet. Save one to see it here.</p>`);
const FAILED: PageState = state("failed", `<p id="failed" role="alert">Your trips could not be loaded. Try again.</p>`);

describe("checkStates", (): void => {
  it("passes when every state shows and is sound", async (): Promise<void> => {
    const report: PageReport = await checkStates(page, [FULL, EMPTY, FAILED], { anchors: ["h1"] });
    expect(formatFindings(report)).toBe("no findings");
    expect(report.examined.state).toBe(3);
  });

  it("waits for a state that takes a moment", async (): Promise<void> => {
    const late: PageState = {
      name: "late",
      shows: "#late",
      arrange: async (target: Page): Promise<void> => {
        await target.setContent(pageHtml({ markup: `<p id="late"></p>` }));
        await target.evaluate((): void => { setTimeout((): void => { let line: Element | null = document.querySelector("#late"); if (line) line.textContent = "Loaded late"; }, 400); });
      },
    };
    expect(formatFindings(await checkStates(page, [late]))).toBe("no findings");
  });

  it("fails a state that never appears", async (): Promise<void> => {
    const missing: PageState = { ...FAILED, arrange: FULL.arrange };
    const report: PageReport = await checkStates(page, [FULL, missing], { timeoutMs: 300 });
    expect(report.findings.map(({ gate, state: name, selector }: Finding): readonly (string | undefined)[] => [gate, name, selector])).toEqual([["state", "failed", "#failed"]]);
  });

  it("fails an error state with nothing to read in it", async (): Promise<void> => {
    const blank: PageState = state("failed", `<p id="failed" role="alert"><svg width="20" height="20"></svg></p>`);
    expect((await checkStates(page, [blank], { timeoutMs: 300 })).findings[0]?.reason).toContain("nothing visible with words in it");
  });

  it("fails a state that reads exactly like another one", async (): Promise<void> => {
    const lazy: PageState = { ...FULL, name: "failed", shows: "main" };
    const report: PageReport = await checkStates(page, [FULL, lazy]);
    expect(report.findings[0]?.reason).toContain("reads exactly like the full state");
  });

  it("names the state a fault is in", async (): Promise<void> => {
    const faint: PageState = state("empty", `<p id="empty" style="color: #ccc; background: #fff">No trips yet</p>`);
    const report: PageReport = await checkStates(page, [FULL, faint], { themes: ["light"] });
    expect(report.findings.map(({ gate, state: name }: Finding): readonly (string | undefined)[] => [gate, name])).toEqual([["contrast", "empty"]]);
  });

  it("fails when a part moves between states, or is gone", async (): Promise<void> => {
    const pushed: PageState = state("empty", `<p id="empty">No trips yet</p>`, "h1 { margin-top: 90px; }");
    const gone: PageState = state("failed", `<p id="failed">Try again</p>`, "h1 { display: none; }");
    const report: PageReport = await checkStates(page, [FULL, pushed, gone], { anchors: ["h1"] });
    expect(report.findings.map((finding: Finding): string => finding.reason)).toEqual([expect.stringMatching(/^moved: .* in full$/), expect.stringContaining("is not on the page")]);
  });

  it("refuses an empty list and a name used twice", async (): Promise<void> => {
    await expect(checkStates(page, [])).rejects.toThrow("no states");
    await expect(checkStates(page, [FULL, FULL])).rejects.toThrow("same name");
  });
});
