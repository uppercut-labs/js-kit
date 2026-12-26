import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BrowserContext, BrowserType, Page, Route, Worker } from "playwright-core";
import { DarkReaderError } from "./error.js";
import { fetchRelease, PINNED_RELEASE, readExtensionVersion, unpack } from "./release.js";
import type { DarkReaderRelease } from "./release.js";

type LaunchOptions = NonNullable<Parameters<BrowserType["launchPersistentContext"]>[1]>;

export type DarkReaderOptions = {
  /** `chromium` from playwright-core, playwright or @playwright/test. */
  readonly chromium: BrowserType;
  /** Another release, with the checksum of its archive. Default 4.9.133. */
  readonly release?: DarkReaderRelease;
  /** An unpacked Dark Reader to use as it is, in place of a release. */
  readonly extensionDir?: string;
  /** Where the archive is kept between runs. Default `dark-reader-check` in the system's temporary folder. */
  readonly cacheDir?: string;
  /** Passed on to Playwright: `executablePath`, `viewport`, `ignoreHTTPSErrors` and the rest. */
  readonly launch?: LaunchOptions;
  /** How long the extension may take to start and to change a page. Default 15,000. */
  readonly timeoutMs?: number;
};

export type PageColors = { readonly text: string; readonly background: string };

/** Dark Reader rewrote the page's colors. */
export type TransformedPage = { readonly kind: "transformed"; readonly colors: PageColors };
/** The page carries `<meta name="darkreader-lock">` and Dark Reader left it alone. */
export type LockedPage = { readonly kind: "locked"; readonly colors: PageColors };
/** Dark Reader did nothing: it is switched off, or it cannot reach this page. */
export type UntouchedPage = { readonly kind: "untouched"; readonly colors: PageColors };
export type DarkReaderOutcome = TransformedPage | LockedPage | UntouchedPage;

export interface DarkReader {
  /** The browser with the extension on. Open your pages here. */
  readonly context: BrowserContext;
  readonly version: string;
  /** Switches the extension on or off for every site. Open pages follow. */
  setEnabled(isEnabled: boolean): Promise<void>;
  /** Waits until it is clear what Dark Reader did to an open page. */
  outcome(page: Page): Promise<DarkReaderOutcome>;
  /** Closes the browser and removes its profile. */
  close(): Promise<void>;
}

type Seen = { readonly styles: number; readonly hasLock: boolean; readonly colors: PageColors };
type SettingsReply = { readonly data?: { readonly settings?: { readonly enabled?: boolean; readonly detectDarkTheme?: boolean } } };

/** What the extension's own pages have; used only in code that runs there. */
declare const chrome: { readonly runtime: { readonly sendMessage: (message: object) => Promise<SettingsReply> } };

const DEFAULT_TIMEOUT_MS: number = 15_000;
const POLL_MS: number = 100;
/** A lock counts once the page has stayed free of Dark Reader's styles this long. */
const LOCK_HOLDS_MS: number = 500;
/** The extension opens its own help page when it is installed, and asks its site for news. A test needs neither. */
const NO_HELP_SITE: string = "--host-resolver-rules=MAP darkreader.org ~NOTFOUND, MAP *.darkreader.org ~NOTFOUND";
/** Answered by Playwright itself; `.invalid` never leads anywhere. */
const CONTROL_URL: string = "http://dark-reader-control.invalid/";
const CONTROL_PAGE: string = "<!doctype html><title>Control</title><body style=\"background: #ffffff; color: #111111\"><h1>A plain white page</h1></body>";

async function look(page: Page): Promise<Seen> {
  return await page.evaluate((): Seen => {
    const body: CSSStyleDeclaration = getComputedStyle(document.body);
    const isClear: boolean = body.backgroundColor === "rgba(0, 0, 0, 0)";
    return {
      styles: document.querySelectorAll("style.darkreader").length,
      hasLock: document.querySelector("meta[name='darkreader-lock']") !== null,
      colors: { text: body.color, background: isClear ? getComputedStyle(document.documentElement).backgroundColor : body.backgroundColor },
    };
  });
}

async function readOutcome(page: Page, isOn: boolean, timeoutMs: number): Promise<DarkReaderOutcome> {
  const deadline: number = Date.now() + timeoutMs;
  let freeSince: number | null = null;
  for (;;) {
    const seen: Seen = await look(page);
    if (seen.styles > 0) {
      freeSince = null;
      // Dark Reader takes its styles back when it finds the lock or is switched off.
      if ((isOn && !seen.hasLock) || Date.now() >= deadline) return { kind: "transformed", colors: seen.colors };
    } else {
      if (!isOn) return { kind: "untouched", colors: seen.colors };
      freeSince ??= Date.now();
      if (seen.hasLock && Date.now() - freeSince >= LOCK_HOLDS_MS) return { kind: "locked", colors: seen.colors };
      if (Date.now() >= deadline) return { kind: "untouched", colors: seen.colors };
    }
    await page.waitForTimeout(POLL_MS);
  }
}

async function findExtensionId(context: BrowserContext, timeoutMs: number): Promise<string> {
  const isExtension: (worker: Worker) => boolean = (worker: Worker): boolean => worker.url().startsWith("chrome-extension://");
  const worker: Worker | null = context.serviceWorkers().find(isExtension)
    ?? await context.waitForEvent("serviceworker", { predicate: isExtension, timeout: timeoutMs }).catch((): null => null);
  if (worker === null) {
    throw new DarkReaderError("the extension never started. Google Chrome and Edge no longer load an extension from a folder, and the headless shell never did: use Playwright's own Chromium (npx playwright install chromium), or give another full Chromium as launch.executablePath");
  }
  return new URL(worker.url()).host;
}

async function applyEnabled(context: BrowserContext, extensionId: string, isEnabled: boolean): Promise<void> {
  const popup: Page = await context.newPage();
  try {
    await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
    const isApplied: boolean = await popup.evaluate(async (wanted: boolean): Promise<boolean> => {
      await chrome.runtime.sendMessage({
        type: "ui-bg-change-settings",
        // Detection would leave a dark site alone, and automation would switch by the clock.
        data: { enabled: wanted, enabledByDefault: true, detectDarkTheme: false, syncSettings: false, automation: { enabled: false, mode: "", behavior: "OnOff" } },
      });
      for (let attempt: number = 0; attempt < 50; attempt += 1) {
        const reply: SettingsReply = await chrome.runtime.sendMessage({ type: "ui-bg-get-data" });
        if (reply.data?.settings?.enabled === wanted && reply.data.settings.detectDarkTheme === false) return true;
        await new Promise<void>((resolve: () => void): void => { setTimeout(resolve, 100); });
      }
      return false;
    }, isEnabled);
    if (!isApplied) throw new DarkReaderError(`Dark Reader did not switch ${isEnabled ? "on" : "off"}`);
  } finally {
    await popup.close();
  }
}

/** Shows on a plain white page that the extension changes colors when on and leaves them when off. */
async function proveItWorks(darkReader: DarkReader): Promise<void> {
  const page: Page = await darkReader.context.newPage();
  await page.route(CONTROL_URL, async (route: Route): Promise<void> => route.fulfill({ contentType: "text/html", body: CONTROL_PAGE }));
  try {
    await darkReader.setEnabled(false);
    await page.goto(CONTROL_URL);
    const off: Seen = await look(page);
    await darkReader.setEnabled(true);
    await page.goto(CONTROL_URL);
    const on: DarkReaderOutcome = await darkReader.outcome(page);
    if (off.styles > 0 || on.kind !== "transformed" || on.colors.background === off.colors.background) {
      throw new DarkReaderError(`Dark Reader is loaded but does not work here: a plain white page was ${off.colors.background} with it off and ${on.colors.background} with it on`);
    }
  } finally {
    await page.close();
  }
}

/**
 * Starts a throwaway Chromium with the real extension, switches it on, and proves on a control page that
 * it changes colors. Without that proof a locked site would pass with an extension that never ran.
 */
export async function openDarkReader(options: DarkReaderOptions): Promise<DarkReader> {
  const timeoutMs: number = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const work: string = await mkdtemp(path.join(tmpdir(), "dark-reader-check-"));
  let context: BrowserContext | null = null;
  const close: () => Promise<void> = async (): Promise<void> => {
    await context?.close();
    await rm(work, { recursive: true, force: true, maxRetries: 5 });
  };
  try {
    let extensionDir: string = path.join(work, "extension");
    if (options.extensionDir === undefined) {
      await unpack(await fetchRelease(options.release ?? PINNED_RELEASE, options.cacheDir ?? path.join(tmpdir(), "dark-reader-check")), extensionDir);
    } else {
      extensionDir = path.resolve(options.extensionDir);
    }
    const version: string = await readExtensionVersion(extensionDir);
    const started: BrowserContext = await options.chromium.launchPersistentContext(path.join(work, "profile"), {
      // The channel makes Playwright start the full browser headless, and not the shell that has no extensions.
      channel: "chromium",
      headless: true,
      ...options.launch,
      args: [NO_HELP_SITE, ...(options.launch?.args ?? []), `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
    });
    context = started;
    const extensionId: string = await findExtensionId(started, timeoutMs);
    let isOn: boolean = false;
    const darkReader: DarkReader = {
      context: started,
      version,
      setEnabled: async (isEnabled: boolean): Promise<void> => {
        await applyEnabled(started, extensionId, isEnabled);
        isOn = isEnabled;
      },
      outcome: (page: Page): Promise<DarkReaderOutcome> => readOutcome(page, isOn, timeoutMs),
      close,
    };
    await proveItWorks(darkReader);
    for (const opened of started.pages()) if (opened.url() !== "about:blank") await opened.close();
    return darkReader;
  } catch (error) {
    await close();
    throw error;
  }
}
