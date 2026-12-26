import type { Page } from "playwright-core";

/** The checks this package makes. `rendered` and `state` always run; `scroll-cue` and `layout` run when their option is given. */
export type GateName =
  | "rendered"
  | "state"
  | "sideways-overflow"
  | "clipped-text"
  | "text-size"
  | "tap-target"
  | "raw-text"
  | "contrast"
  | "focus"
  | "theme"
  | "scroll-cue"
  | "layout";

/** The checks a caller may leave out. */
export type SkippableGate = Exclude<GateName, "rendered" | "state">;

export type Finding = {
  readonly gate: GateName;
  /** Finds the element with `page.locator(selector)`, also inside open shadow roots. */
  readonly selector: string;
  /** What is wrong, in words, with the numbers. */
  readonly reason: string;
  /** The theme it was seen in, for the checks that run once per theme. */
  readonly theme?: string;
  /** The state it was seen in, when the page was checked by `checkStates`. */
  readonly state?: string;
};

export type PageReport = {
  /** True when there is no finding. */
  readonly passed: boolean;
  readonly findings: readonly Finding[];
  /** How many elements each check that ran looked at. */
  readonly examined: Readonly<Partial<Record<GateName, number>>>;
};

export type ColorScheme = "light" | "dark";

/** A theme the page switches to by itself when the system does, or one that needs `apply`. */
export type CustomTheme = {
  readonly name: string;
  /** The system color scheme to emulate first. Left alone when omitted. */
  readonly colorScheme?: ColorScheme;
  /** Puts the page in this theme, for a page that keeps its own setting. */
  readonly apply?: (page: Page) => Promise<void>;
};

export type Theme = ColorScheme | CustomTheme;

/** One place where a check is wrong on purpose. Everything inside the selector is left out. */
export type Exemption = {
  readonly gate: SkippableGate;
  readonly selector: string;
  readonly reason: string;
};

export type ContainRule = { readonly parent: string; readonly child: string };
export type SeparateRule = { readonly a: string; readonly b: string };

export type LayoutRules = {
  /** Every `child` lies inside its `parent`. */
  readonly contain?: readonly ContainRule[];
  /** No `a` overlaps any `b`. */
  readonly separate?: readonly SeparateRule[];
  /** Every match lies wholly inside the window. */
  readonly inViewport?: readonly string[];
};

export type PageGateOptions = {
  /** A selector that must be visible before anything is judged, such as the app's main heading. */
  readonly ready?: string;
  /** How long to wait for `ready`, or for a state's `shows`. Default 10,000. */
  readonly timeoutMs?: number;
  /** The HTTP status to expect when the page is an error page on purpose. */
  readonly status?: number;
  /** The themes to check contrast and focus in. Default `["light", "dark"]`. */
  readonly themes?: readonly Theme[];
  /** Checks to leave out. */
  readonly skip?: readonly SkippableGate[];
  readonly exempt?: readonly Exemption[];
  /** Smallest text, in CSS pixels. Default 12. */
  readonly minTextPx?: number;
  /** Smallest tap target, in CSS pixels each way. Default 24; 44 suits a phone page. */
  readonly minTargetPx?: number;
  /** How far a pixel's contrast must move for focus to count as seen. Default 3 (WCAG 1.4.11). */
  readonly minFocusContrast?: number;
  /** Runs `scroll-cue`: the selector of the element your page shows beside or in a scroll area that has more below. */
  readonly scrollCue?: string;
  /** Runs `layout` with these rules. */
  readonly layout?: LayoutRules;
};

export type PageState = {
  readonly name: string;
  /** Puts the page in this state: route a failure, clear a list, open a dialog. */
  readonly arrange: (page: Page) => Promise<void>;
  /** A selector that is visible, and has something to read in it, only when the state is showing. */
  readonly shows: string;
};

export type StateGateOptions = PageGateOptions & {
  /** Selectors that must stay in the same place and at the same size in every state. */
  readonly anchors?: readonly string[];
};
