import { launchBrowser } from "@uppercut-labs/browser-qa-harness";
import type { Browser } from "playwright-core";

/**
 * The browser named by QA_BROWSER, else an installed Edge or Chrome, else Playwright's own Chromium.
 * With none of them the tests fail: they never pass by being left out.
 */
export async function openBrowser(): Promise<Browser> {
  return (await launchBrowser()).browser;
}
