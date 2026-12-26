import type { LayoutRules } from "./types.js";

/** A finding as the page sees it, before the gate and theme are added. */
export type ProbeFinding = { readonly selector: string; readonly reason: string };
export type ProbeResult = { readonly examined: number; readonly findings: readonly ProbeFinding[] };

export type Box = { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
export type Clip = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
export type PictureTile = { readonly top: number; readonly pngBase64: string };
export type PageSize = { readonly width: number; readonly height: number };

export type FocusShown = {
  readonly kind: "shown";
  readonly selector: string;
  readonly label: string;
  readonly clip: Clip;
  /** The shorter side of the control: a mark at least that many pixels big can be seen. */
  readonly neededPixels: number;
};
export type FocusRefused = { readonly kind: "refused"; readonly selector: string; readonly reason: string };
export type FocusAttempt = FocusShown | FocusRefused;

/** What the checks call inside the page. */
export interface PageProbe {
  settle(): Promise<void>;
  rendered(expectedStatus: number | undefined): readonly ProbeFinding[];
  sidewaysOverflow(): ProbeResult;
  clippedText(): ProbeResult;
  textSize(minTextPx: number): ProbeResult;
  tapTargets(minTargetPx: number): ProbeResult;
  rawText(): ProbeResult;
  scrollCues(cueSelector: string): ProbeResult;
  layout(rules: LayoutRules): ProbeResult;
  colorFingerprint(): string;
  hideText(): PageSize;
  showText(): void;
  contrast(tiles: readonly PictureTile[]): Promise<ProbeResult>;
  focusCount(): number;
  focusOn(index: number): Promise<FocusAttempt>;
  blurFocus(): Promise<void>;
  focusChange(restBase64: string, focusedBase64: string, minContrast: number): Promise<number>;
  finishFocus(): void;
  readableText(selector: string): string;
  boxOf(selector: string): readonly number[] | null;
  within(findingSelector: string, exemptSelector: string): boolean;
}

/**
 * Builds the probe. Playwright sends this one function's source to the page, so everything it uses is
 * declared inside it and it may not refer to anything else in this file but types.
 */
export function createProbe(): PageProbe {
  type Rgba = readonly [red: number, green: number, blue: number, alpha: number];
  type AxisClip = "none" | "cut" | "scroll";
  type Clipper = { readonly element: Element; readonly x: AxisClip; readonly y: AxisClip };
  type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  type LabelledControl = HTMLElement & { readonly labels?: NodeListOf<HTMLLabelElement> | null };
  type ScrollPlace = { readonly element: Element; readonly left: number; readonly top: number };

  const operable: string = [
    "a[href]", "button", "input:not([type='hidden'])", "select", "textarea", "summary",
    "[role='button']", "[role='link']", "[role='checkbox']", "[role='radio']", "[role='switch']", "[role='tab']",
    "[role='menuitem']", "[role='option']", "[role='slider']", "[role='combobox']",
    "[contenteditable='true']",
  ].join(",");
  /** With what only the keyboard stops at, such as a scroll area. */
  const controlSelector: string = `${operable},[tabindex]:not([tabindex='-1'])`;
  const notText: string = "script,style,noscript,template,title,svg,option,head";
  const clipMark: string = "data-page-gates-clip";
  let elementBySelector: Map<string, Element> = new Map();
  let focusables: HTMLElement[] = [];
  let movedScrolls: ScrollPlace[] = [];
  let hidingSheet: CSSStyleSheet = new CSSStyleSheet();
  let letters: Map<Element, readonly Rgba[]> = new Map();

  // ---------------------------------------------------------------- tree

  /** Every element in document order, going into open shadow roots. */
  function allElements(): readonly Element[] {
    let found: Element[] = [];
    const visit: (root: Document | ShadowRoot) => void = (root: Document | ShadowRoot): void => {
      for (const element of root.querySelectorAll("*")) {
        found.push(element);
        if (element.shadowRoot) visit(element.shadowRoot);
      }
    };
    visit(document);
    return found;
  }

  function parentOf(element: Element): Element | null {
    if (element.assignedSlot) return element.assignedSlot;
    if (element.parentElement) return element.parentElement;
    const root: Node = element.getRootNode();
    return root instanceof ShadowRoot ? root.host : null;
  }

  function closestDeep(element: Element, selector: string): Element | null {
    let node: Element | null = element;
    while (node) {
      if (node.matches(selector)) return node;
      node = parentOf(node);
    }
    return null;
  }

  function selectorOf(element: Element): string {
    const root: Node = element.getRootNode();
    const scope: Document | ShadowRoot = root instanceof ShadowRoot ? root : document;
    let steps: string[] = [];
    let node: Element | null = element;
    while (node) {
      const idSelector: string = node.id === "" ? "" : `#${CSS.escape(node.id)}`;
      if (idSelector !== "" && scope.querySelectorAll(idSelector).length === 1) {
        steps.unshift(idSelector);
        break;
      }
      const tag: string = node.localName;
      const parent: Element | null = node.parentElement;
      if (tag === "html" || tag === "body") {
        steps.unshift(tag);
        break;
      }
      const current: Element = node;
      const siblings: readonly Element[] = [...(parent ?? scope).children].filter((child: Element): boolean => child.localName === tag);
      steps.unshift(siblings.length > 1 ? `${CSS.escape(tag)}:nth-of-type(${siblings.indexOf(current) + 1})` : CSS.escape(tag));
      node = parent;
    }
    const path: string = steps.join(" > ");
    const selector: string = root instanceof ShadowRoot ? `${selectorOf(root.host)} ${path}` : path;
    elementBySelector.set(selector, element);
    return selector;
  }

  function squash(text: string): string {
    return text.replace(/\s+/g, " ").trim();
  }

  function shorten(text: string): string {
    const plain: string = squash(text);
    return plain.length > 40 ? `${plain.slice(0, 39)}…` : plain;
  }

  function labelOf(element: Element): string {
    const text: string = element.getAttribute("aria-label") ?? element.textContent ?? "";
    const name: string = shorten(text) || shorten(element.getAttribute("title") ?? element.getAttribute("placeholder") ?? "");
    return name === "" ? `<${element.localName}>` : `"${name}"`;
  }

  // ---------------------------------------------------------- visibility

  /** The open dialog that blocks the rest of the page, if there is one. */
  function openModal(): Element | null {
    const dialogs: readonly Element[] = [...document.querySelectorAll(":modal, [aria-modal='true']")].filter(isDrawn);
    return dialogs.at(-1) ?? null;
  }

  function isBlocked(element: Element, modal: Element | null): boolean {
    if (closestDeep(element, "[inert]")) return true;
    if (modal === null) return false;
    let node: Element | null = element;
    while (node) {
      if (node === modal) return false;
      node = parentOf(node);
    }
    return true;
  }

  function isDrawn(element: Element): boolean {
    if (!element.checkVisibility({ checkVisibilityCSS: true })) return false;
    const box: DOMRect = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  }

  function isSeen(element: Element): boolean {
    return isDrawn(element) && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }

  function isDisabled(element: Element): boolean {
    return element.matches(":disabled") || closestDeep(element, "[aria-disabled='true']") !== null;
  }

  function isField(element: Element): element is Field {
    if (element instanceof HTMLInputElement) return !["checkbox", "radio", "range", "color", "file", "image", "hidden"].includes(element.type);
    return element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement;
  }

  function fieldText(field: Field): string {
    if (field instanceof HTMLSelectElement) return field.selectedOptions[0]?.textContent ?? "";
    return field.value || field.placeholder;
  }

  function ownTextNodes(element: Element): readonly Text[] {
    return [...element.childNodes].filter((node: ChildNode): node is Text => node instanceof Text && squash(node.data) !== "");
  }

  /** Elements a person can read text in right now. */
  function textElements(): readonly Element[] {
    const modal: Element | null = openModal();
    return allElements().filter((element: Element): boolean => {
      if (element.matches(notText) || closestDeep(element, "svg,noscript") !== null) return false;
      const hasText: boolean = isField(element) ? squash(fieldText(element)) !== "" : ownTextNodes(element).length > 0;
      return hasText && isSeen(element) && !isBlocked(element, modal);
    });
  }

  function textBoxes(element: Element): readonly Box[] {
    // Inside the border: a border is not behind the text.
    if (isField(element)) return [paddingBox(element)];
    let boxes: Box[] = [];
    for (const node of ownTextNodes(element)) {
      const range: Range = document.createRange();
      range.selectNodeContents(node);
      for (const box of range.getClientRects()) if (box.width > 0 && box.height > 0) boxes.push(box);
    }
    return boxes;
  }

  function controls(): readonly HTMLElement[] {
    const modal: Element | null = openModal();
    return allElements().filter((element: Element): element is HTMLElement =>
      element instanceof HTMLElement && element.matches(controlSelector) && isDrawn(element) && !isDisabled(element) &&
      closestDeep(element, "[aria-hidden='true']") === null && !isBlocked(element, modal));
  }

  // ------------------------------------------------------------ clipping

  function axisClip(value: string): AxisClip {
    if (value === "visible") return "none";
    return value === "hidden" || value === "clip" ? "cut" : "scroll";
  }

  function makesContainingBlock(style: CSSStyleDeclaration): boolean {
    return style.transform !== "none" || style.filter !== "none" || style.perspective !== "none" || /paint|layout|strict|content/.test(style.contain);
  }

  /** The overflow of these two is the window's, whether or not the browser hands it on; `sidewaysOverflow` judges it. */
  function isViewportScroller(element: Element): boolean {
    return element === document.documentElement || element === document.body;
  }

  /** The ancestors whose overflow cuts or scrolls this element, nearest first. */
  function clippersOf(element: Element): readonly Clipper[] {
    let clippers: Clipper[] = [];
    let position: string = getComputedStyle(element).position;
    for (let node: Element | null = parentOf(element); node; node = parentOf(node)) {
      const style: CSSStyleDeclaration = getComputedStyle(node);
      const isContainingBlock: boolean = makesContainingBlock(style);
      if (position === "fixed" && !isContainingBlock) continue;
      if (position === "absolute" && style.position === "static" && !isContainingBlock) continue;
      position = style.position;
      if (isViewportScroller(node)) continue;
      const x: AxisClip = axisClip(style.overflowX);
      const y: AxisClip = axisClip(style.overflowY);
      if (x !== "none" || y !== "none") clippers.push({ element: node, x, y });
    }
    return clippers;
  }

  /** The same for the text of an element, which its own overflow cuts first. */
  function textClippersOf(element: Element): readonly Clipper[] {
    const style: CSSStyleDeclaration = getComputedStyle(element);
    const own: Clipper = { element, x: axisClip(style.overflowX), y: axisClip(style.overflowY) };
    const isOwnClipper: boolean = !isField(element) && !isViewportScroller(element) && (own.x !== "none" || own.y !== "none");
    return isOwnClipper ? [own, ...clippersOf(element)] : clippersOf(element);
  }

  function isFixed(element: Element): boolean {
    for (let node: Element | null = element; node; node = parentOf(node)) if (getComputedStyle(node).position === "fixed") return true;
    return false;
  }

  function paddingBox(element: Element): Box {
    const box: DOMRect = element.getBoundingClientRect();
    const style: CSSStyleDeclaration = getComputedStyle(element);
    return {
      left: box.left + parseFloat(style.borderLeftWidth),
      top: box.top + parseFloat(style.borderTopWidth),
      right: box.right - parseFloat(style.borderRightWidth),
      bottom: box.bottom - parseFloat(style.borderBottomWidth),
    };
  }

  function overlapOf(a: Box, b: Box): Box {
    return { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
  }

  function hasArea(box: Box): boolean {
    return box.right > box.left && box.bottom > box.top;
  }

  /** What is left of a box after every clipping ancestor has cut it. */
  function shownPart(box: Box, clippers: readonly Clipper[]): Box {
    let part: Box = box;
    for (const clipper of clippers) {
      const frame: Box = paddingBox(clipper.element);
      part = overlapOf(part, {
        left: clipper.x === "none" ? -Infinity : frame.left,
        right: clipper.x === "none" ? Infinity : frame.right,
        top: clipper.y === "none" ? -Infinity : frame.top,
        bottom: clipper.y === "none" ? Infinity : frame.bottom,
      });
    }
    return part;
  }

  /** Parked above or to the left of the page, where no scrolling reaches: how a skip link hides until it has focus. */
  function isOffPage(box: Box): boolean {
    return box.right + window.scrollX <= 0 || box.bottom + window.scrollY <= 0;
  }

  // ------------------------------------------------------------- waiting

  function frames(): Promise<void> {
    return new Promise<void>((resolve: () => void): void => {
      requestAnimationFrame((): void => { requestAnimationFrame((): void => resolve()); });
    });
  }

  async function settle(): Promise<void> {
    await Promise.race([document.fonts.ready, new Promise<void>((resolve: () => void): void => { setTimeout(resolve, 3_000); })]);
    await motionEnds(3_000);
  }

  /** Waits for transitions and animations that have an end. One that runs for ever is not waited for. */
  async function motionEnds(limitMs: number): Promise<void> {
    const deadline: number = performance.now() + limitMs;
    await frames();
    while (performance.now() < deadline) {
      const running: boolean = document.getAnimations().some((animation: Animation): boolean =>
        animation.playState === "running" && Number.isFinite(Number(animation.effect?.getComputedTiming().endTime)));
      if (!running) break;
      await frames();
    }
  }

  // ------------------------------------------------------------ rendered

  function rendered(expectedStatus: number | undefined): readonly ProbeFinding[] {
    if (location.href === "about:blank" && document.body.childElementCount === 0) {
      return [{ selector: "html", reason: "the page is about:blank: it was never opened" }];
    }
    if (location.protocol === "chrome-error:") return [{ selector: "html", reason: "the browser shows its own error page: the address could not be opened" }];
    let findings: ProbeFinding[] = [];
    const entry: PerformanceEntry | undefined = performance.getEntriesByType("navigation")[0];
    const status: number = entry instanceof PerformanceNavigationTiming ? entry.responseStatus : 0;
    if (expectedStatus !== undefined && status !== expectedStatus) {
      findings.push({ selector: "html", reason: `the server answered ${status}, and ${expectedStatus} was expected` });
    } else if (expectedStatus === undefined && status >= 400) {
      findings.push({ selector: "html", reason: `the server answered ${status}: this is an error page, not the page to check` });
    }
    if (document.readyState === "loading") findings.push({ selector: "html", reason: "the document is still loading" });
    const hasMedia: boolean = allElements().some((element: Element): boolean =>
      (element instanceof HTMLImageElement ? element.naturalWidth > 0 : element.matches("svg,canvas,video")) && isSeen(element));
    if (textElements().length === 0 && !hasMedia) {
      findings.push({ selector: "body", reason: "nothing was drawn: no visible text, picture, canvas or video" });
    }
    return findings;
  }

  // ------------------------------------------------------------ geometry

  function sidewaysOverflow(): ProbeResult {
    const root: HTMLElement = document.documentElement;
    const width: number = root.clientWidth;
    const pageWidth: number = Math.max(root.scrollWidth, document.scrollingElement?.scrollWidth ?? 0);
    const rootOverflow: string = getComputedStyle(root).overflowX;
    // Where <body> cuts as well, the page's own scrollWidth no longer tells that anything is past the edge.
    const isCut: boolean = [rootOverflow, getComputedStyle(document.body).overflowX].some((value: string): boolean => axisClip(value) === "cut");
    const isScrollable: boolean = !isCut && pageWidth > width + 1;
    const isRightToLeft: boolean = getComputedStyle(root).direction === "rtl";
    const modal: Element | null = openModal();
    let causes: Map<Element, string> = new Map();
    let examined: number = 0;
    for (const element of allElements()) {
      if (element === root || element === document.body || !isSeen(element) || isBlocked(element, modal)) continue;
      examined += 1;
      const clippers: readonly Clipper[] = clippersOf(element);
      const part: Box = shownPart(element.getBoundingClientRect(), clippers);
      const isPast: boolean = isRightToLeft ? part.left < -1 : part.right > width + 1;
      if (!hasArea(part)) continue;
      if (isScrollable && isPast && !isFixed(element)) {
        const over: number = isRightToLeft ? -part.left : part.right - width;
        causes.set(element, `reaches ${Math.round(over)} px past the side of a ${width} px wide page, so the page scrolls sideways`);
        continue;
      }
      // Something the window cuts and nobody can scroll to: only what a person reads, uses or looks at matters.
      const contents: readonly Box[] = ownTextNodes(element).length > 0 ? textBoxes(element) : element.matches(`${controlSelector},img,video,canvas`) ? [part] : [];
      const cut: Box | undefined = contents
        .map((box: Box): Box => shownPart(box, clippers))
        .find((box: Box): boolean => hasArea(box) && box.left < width - 1 && box.right > 1 && (box.right > width + 1 || box.left < -1));
      if (cut) causes.set(element, `runs from ${Math.round(cut.left)} to ${Math.round(cut.right)} px in a window ${width} px wide, and the part outside cannot be reached`);
    }
    // The deepest elements are the cause; the boxes around them are only stretched by them.
    let holders: Set<Element> = new Set();
    for (const element of causes.keys()) for (let node: Element | null = parentOf(element); node; node = parentOf(node)) holders.add(node);
    let findings: ProbeFinding[] = [...causes]
      .filter(([element]: readonly [Element, string]): boolean => !holders.has(element))
      .map(([element, reason]: readonly [Element, string]): ProbeFinding => ({ selector: selectorOf(element), reason: `${labelOf(element)} ${reason}` }));
    if (isScrollable && findings.length === 0) {
      findings = [{ selector: "html", reason: `the page is ${pageWidth} px wide in a ${width} px window, and no element was found past the edge: look for a margin, a table or a ::before` }];
    }
    return { examined, findings };
  }

  function clippedText(): ProbeResult {
    let findings: ProbeFinding[] = [];
    const elements: readonly Element[] = textElements().filter((element: Element): boolean => !isField(element));
    for (const element of elements) {
      const clippers: readonly Clipper[] = textClippersOf(element);
      const boxes: readonly Box[] = textBoxes(element);
      const isShown: boolean = boxes.some((box: Box): boolean => hasArea(shownPart(box, clippers)));
      const isHiddenOnPurpose: boolean = clippers.some((clipper: Clipper): boolean => {
        const frame: Box = paddingBox(clipper.element);
        return frame.right - frame.left <= 1 || frame.bottom - frame.top <= 1;
      });
      if (!isShown || isHiddenOnPurpose) continue;
      const reason: string | null = cutReason(element, boxes, clippers) ?? spillReason(element, boxes);
      if (reason !== null) findings.push({ selector: selectorOf(element), reason: `${labelOf(element)} ${reason}` });
    }
    return { examined: elements.length, findings };
  }

  /** A line box is a little taller than its letters, so a cut above or below counts from a quarter of the text's size. */
  function cutReason(element: Element, boxes: readonly Box[], clippers: readonly Clipper[]): string | null {
    const slack: number = Math.max(1, parseFloat(getComputedStyle(element).fontSize) / 4);
    let isXScrollable: boolean = false;
    let isYScrollable: boolean = false;
    for (const clipper of clippers) {
      const frame: Box = paddingBox(clipper.element);
      isXScrollable ||= clipper.x === "scroll";
      isYScrollable ||= clipper.y === "scroll";
      const left: number = Math.min(...boxes.map((box: Box): number => box.left));
      const right: number = Math.max(...boxes.map((box: Box): number => box.right));
      const top: number = Math.min(...boxes.map((box: Box): number => box.top));
      const bottom: number = Math.max(...boxes.map((box: Box): number => box.bottom));
      const isSelf: boolean = clipper.element === element;
      const by: string = isSelf ? "its own box" : selectorOf(clipper.element);
      const sideways: number = Math.max(frame.left - left, right - frame.right, isSelf ? element.scrollWidth - element.clientWidth : 0);
      if (!isXScrollable && clipper.x === "cut" && sideways > 1) {
        const how: string = isSelf && getComputedStyle(element).textOverflow === "ellipsis" ? "ends in an ellipsis" : `is cut off at the side by ${by}`;
        return `${how}: ${Math.round(sideways)} px of the text cannot be read`;
      }
      const down: number = Math.max(frame.top - top, bottom - frame.bottom);
      if (!isYScrollable && clipper.y === "cut" && down > slack) return `is cut off above or below by ${by}: ${Math.round(down)} px of the text cannot be read`;
    }
    return null;
  }

  function spillReason(element: Element, boxes: readonly Box[]): string | null {
    const control: Element | null = closestDeep(element, "button,[role='button'],[role='tab']");
    if (control === null) return null;
    const frame: DOMRect = control.getBoundingClientRect();
    const over: number = Math.max(...boxes.map((box: Box): number => Math.max(frame.left - box.left, box.right - frame.right)));
    return over > 1 ? `runs ${Math.round(over)} px outside its button` : null;
  }

  function textSize(minTextPx: number): ProbeResult {
    const elements: readonly Element[] = textElements();
    let findings: ProbeFinding[] = [];
    for (const element of elements) {
      const size: number = parseFloat(getComputedStyle(element).fontSize);
      if (size < minTextPx) findings.push({ selector: selectorOf(element), reason: `${labelOf(element)} is ${size} px text, under ${minTextPx} px` });
    }
    return { examined: elements.length, findings };
  }

  /** A control is operated by its own box and by the labels tied to it. */
  function controlBox(control: LabelledControl): Box {
    let box: Box = control.getBoundingClientRect();
    for (const label of control.labels ?? []) {
      if (!isDrawn(label)) continue;
      const next: DOMRect = label.getBoundingClientRect();
      box = { left: Math.min(box.left, next.left), top: Math.min(box.top, next.top), right: Math.max(box.right, next.right), bottom: Math.max(box.bottom, next.bottom) };
    }
    return box;
  }

  /** WCAG 2.5.8 leaves out a link whose size the sentence around it sets. */
  function isInSentence(control: Element): boolean {
    if (!getComputedStyle(control).display.startsWith("inline")) return false;
    const parent: Element | null = parentOf(control);
    return parent !== null && ownTextNodes(parent).some((node: Text): boolean => /\p{L}|\p{N}/u.test(node.data));
  }

  function moveIntoView(element: Element): void {
    for (let node: Element | null = parentOf(element); node; node = parentOf(node)) {
      const current: Element = node;
      if (movedScrolls.some((place: ScrollPlace): boolean => place.element === current)) continue;
      movedScrolls.push({ element: current, left: current.scrollLeft, top: current.scrollTop });
    }
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  }

  function restoreScrolls(): void {
    for (const place of movedScrolls) place.element.scrollTo({ left: place.left, top: place.top, behavior: "instant" });
    movedScrolls = [];
  }

  /** Whether a pointer `reach` px from the middle still lands on the control, as with an enlarged ::after. */
  function isHitAround(control: LabelledControl, reach: number): boolean {
    moveIntoView(control);
    const box: DOMRect = control.getBoundingClientRect();
    const x: number = (box.left + box.right) / 2;
    const y: number = (box.top + box.bottom) / 2;
    const labels: readonly Element[] = [...(control.labels ?? [])];
    const root: Node = control.getRootNode();
    const scope: Document | ShadowRoot = root instanceof ShadowRoot ? root : document;
    return [[-reach, 0], [reach, 0], [0, -reach], [0, reach]].every(([dx = 0, dy = 0]: readonly number[]): boolean => {
      const hit: Element | null = scope.elementFromPoint(x + dx, y + dy);
      return hit !== null && (control.contains(hit) || labels.some((label: Element): boolean => label.contains(hit)));
    });
  }

  function tapTargets(minTargetPx: number): ProbeResult {
    const targets: readonly HTMLElement[] = controls().filter((control: HTMLElement): boolean => control.matches(operable) && !isInSentence(control) && !isOffPage(control.getBoundingClientRect()));
    let findings: ProbeFinding[] = [];
    for (const target of targets) {
      const box: Box = controlBox(target);
      const width: number = box.right - box.left;
      const height: number = box.bottom - box.top;
      // Half a pixel of rounding is not a small target.
      if (width >= minTargetPx - 0.5 && height >= minTargetPx - 0.5) continue;
      if (isHitAround(target, minTargetPx / 2 - 1)) continue;
      findings.push({ selector: selectorOf(target), reason: `${labelOf(target)} is ${Math.round(width)} x ${Math.round(height)} px to tap, under ${minTargetPx} x ${minTargetPx}` });
    }
    restoreScrolls();
    return { examined: targets.length, findings };
  }

  function rawText(): ProbeResult {
    const patterns: readonly (readonly [RegExp, string])[] = [
      [/\$\{[^}]*\}|\{\{[^}]*\}\}|\{[a-zA-Z_][\w.]*\}/, "a template token"],
      [/\b(?:undefined|NaN|null)\b|\[object \w+\]|\bInvalid Date\b/, "a value that was never filled in"],
    ];
    const elements: readonly Element[] = textElements().filter((element: Element): boolean => closestDeep(element, "code,pre,kbd,samp,textarea,[contenteditable='true']") === null);
    let findings: ProbeFinding[] = [];
    for (const element of elements) {
      const text: string = isField(element) ? fieldText(element) : ownTextNodes(element).map((node: Text): string => node.data).join(" ");
      const hit: readonly [RegExp, string] | undefined = patterns.find(([pattern]: readonly [RegExp, string]): boolean => pattern.test(text));
      if (hit) findings.push({ selector: selectorOf(element), reason: `"${shorten(text)}" shows ${hit[1]}` });
    }
    return { examined: elements.length, findings };
  }

  function scrollCues(cueSelector: string): ProbeResult {
    const modal: Element | null = openModal();
    const areas: readonly HTMLElement[] = allElements().filter((element: Element): element is HTMLElement => {
      if (!(element instanceof HTMLElement) || element.matches("textarea") || isViewportScroller(element) || !isSeen(element) || isBlocked(element, modal)) return false;
      return axisClip(getComputedStyle(element).overflowY) === "scroll" && element.scrollHeight > element.clientHeight + 1;
    });
    let findings: ProbeFinding[] = [];
    for (const area of areas) {
      const hidden: number = area.scrollHeight - area.clientHeight - area.scrollTop;
      const style: CSSStyleDeclaration = getComputedStyle(area);
      const barWidth: number = area.offsetWidth - area.clientWidth - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth);
      const near: readonly Element[] = [area.nextElementSibling, area.previousElementSibling, ...area.querySelectorAll(cueSelector)]
        .filter((element: Element | null): element is Element => element !== null && element.matches(cueSelector));
      if (hidden <= 1 || barWidth >= 1 || near.some(isSeen)) continue;
      findings.push({ selector: selectorOf(area), reason: `the scroll area hides ${Math.round(hidden)} px below, with no scrollbar and no visible ${cueSelector} to say so` });
    }
    return { examined: areas.length, findings };
  }

  function layout(rules: LayoutRules): ProbeResult {
    let findings: ProbeFinding[] = [];
    let examined: number = 0;
    const need: (selector: string, scope: ParentNode, where: string) => readonly Element[] = (selector: string, scope: ParentNode, where: string): readonly Element[] => {
      const found: readonly Element[] = [...scope.querySelectorAll(selector)].filter(isDrawn);
      examined += found.length;
      if (found.length === 0) findings.push({ selector, reason: `nothing visible matches ${selector}${where}, so its place could not be checked` });
      return found;
    };
    for (const { parent, child } of rules.contain ?? []) {
      for (const outer of need(parent, document, "")) {
        const frame: DOMRect = outer.getBoundingClientRect();
        for (const inner of need(child, outer, ` inside ${parent}`)) {
          const box: DOMRect = inner.getBoundingClientRect();
          const over: number = Math.max(frame.left - box.left, box.right - frame.right, frame.top - box.top, box.bottom - frame.bottom);
          if (over > 1) findings.push({ selector: selectorOf(inner), reason: `${labelOf(inner)} reaches ${Math.round(over)} px outside ${parent}` });
        }
      }
    }
    for (const { a, b } of rules.separate ?? []) {
      const others: readonly Element[] = need(b, document, "");
      for (const one of need(a, document, "")) {
        for (const other of others) {
          if (one === other) continue;
          const shared: Box = overlapOf(one.getBoundingClientRect(), other.getBoundingClientRect());
          if (shared.right - shared.left > 1 && shared.bottom - shared.top > 1) {
            findings.push({ selector: selectorOf(one), reason: `${labelOf(one)} overlaps ${selectorOf(other)} by ${Math.round(shared.right - shared.left)} x ${Math.round(shared.bottom - shared.top)} px` });
          }
        }
      }
    }
    for (const selector of rules.inViewport ?? []) {
      for (const element of need(selector, document, "")) {
        const box: DOMRect = element.getBoundingClientRect();
        const over: number = Math.max(-box.left, -box.top, box.right - document.documentElement.clientWidth, box.bottom - document.documentElement.clientHeight);
        if (over > 1) findings.push({ selector: selectorOf(element), reason: `${labelOf(element)} reaches ${Math.round(over)} px outside the window` });
      }
    }
    return { examined, findings };
  }

  // -------------------------------------------------------------- colors

  let paint: CanvasRenderingContext2D | null = null;

  function parseColor(css: string): Rgba {
    if (paint === null) {
      let canvas: HTMLCanvasElement = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      paint = canvas.getContext("2d", { willReadFrequently: true });
    }
    if (paint === null) throw new Error("page-gates: this browser has no 2D canvas to read colors with");
    paint.clearRect(0, 0, 1, 1);
    paint.fillStyle = css;
    paint.fillRect(0, 0, 1, 1);
    const [red = 0, green = 0, blue = 0, alpha = 0]: Uint8ClampedArray = paint.getImageData(0, 0, 1, 1).data;
    return [red, green, blue, alpha / 255];
  }

  function over(top: Rgba, bottom: Rgba): Rgba {
    const alpha: number = top[3] + bottom[3] * (1 - top[3]);
    if (alpha === 0) return [0, 0, 0, 0];
    const mix: (index: 0 | 1 | 2) => number = (index: 0 | 1 | 2): number => (top[index] * top[3] + bottom[index] * bottom[3] * (1 - top[3])) / alpha;
    return [mix(0), mix(1), mix(2), alpha];
  }

  function luminance(color: Rgba): number {
    const linear: (channel: number) => number = (channel: number): number => {
      const value: number = channel / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(color[0]) + 0.7152 * linear(color[1]) + 0.0722 * linear(color[2]);
  }

  function contrastRatio(a: Rgba, b: Rgba): number {
    const one: number = luminance(a);
    const two: number = luminance(b);
    return (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05);
  }

  function colorFingerprint(): string {
    const behind: readonly string[] = [document.documentElement, document.body].map((element: HTMLElement): string => getComputedStyle(element).backgroundColor);
    const read: readonly string[] = textElements().map((element: Element): string => {
      const style: CSSStyleDeclaration = getComputedStyle(element);
      return `${style.color}/${style.backgroundColor}`;
    });
    return [...behind, ...read].join(";");
  }

  async function readPicture(pngBase64: string): Promise<ImageData> {
    const bytes: Uint8Array<ArrayBuffer> = Uint8Array.from(atob(pngBase64), (letter: string): number => letter.charCodeAt(0));
    let bitmap: ImageBitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    let canvas: HTMLCanvasElement = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context: CanvasRenderingContext2D | null = canvas.getContext("2d", { willReadFrequently: true });
    if (context === null) throw new Error("page-gates: this browser has no 2D canvas to read a picture with");
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    return context.getImageData(0, 0, canvas.width, canvas.height);
  }

  // ------------------------------------------------------------ contrast

  function shadowRoots(): readonly (Document | ShadowRoot)[] {
    return [document, ...allElements().map((element: Element): ShadowRoot | null => element.shadowRoot).filter((root: ShadowRoot | null): root is ShadowRoot => root !== null)];
  }

  function hasTextClip(element: Element): boolean {
    return getComputedStyle(element).backgroundClip.includes("text");
  }

  /** Makes every letter transparent and leaves the rest of the page as it is, so a picture shows what is behind the text. */
  function hideText(): PageSize {
    movedScrolls.push({ element: document.documentElement, left: document.documentElement.scrollLeft, top: document.documentElement.scrollTop });
    document.documentElement.scrollTo({ left: 0, top: 0, behavior: "instant" });
    for (const element of allElements()) if (hasTextClip(element)) element.setAttribute(clipMark, "");
    letters = new Map(textElements().map((element: Element): readonly [Element, readonly Rgba[]] => [element, letterColors(element)]));
    hidingSheet.replaceSync(`*, *::before, *::after, *::placeholder { -webkit-text-fill-color: transparent !important; -webkit-text-stroke-color: transparent !important; text-shadow: none !important; text-decoration-color: transparent !important; } [${clipMark}] { background-image: none !important; background-color: transparent !important; }`);
    for (let root of shadowRoots()) root.adoptedStyleSheets = [...root.adoptedStyleSheets, hidingSheet];
    return { width: document.documentElement.clientWidth, height: Math.max(document.documentElement.scrollHeight, document.documentElement.clientHeight) };
  }

  function showText(): void {
    for (let root of shadowRoots()) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((sheet: CSSStyleSheet): boolean => sheet !== hidingSheet);
    for (const element of allElements()) element.removeAttribute(clipMark);
    restoreScrolls();
  }

  /** The colors the letters are painted in. Text filled with a gradient has one for each of its stops. */
  function letterColors(element: Element): readonly Rgba[] {
    if (isField(element) && !(element instanceof HTMLSelectElement) && element.value === "") {
      const style: CSSStyleDeclaration = getComputedStyle(element, "::placeholder");
      const [red, green, blue, alpha]: Rgba = parseColor(style.color);
      return [[red, green, blue, alpha * parseFloat(style.opacity)]];
    }
    const style: CSSStyleDeclaration = getComputedStyle(element);
    const fill: Rgba = parseColor(style.getPropertyValue("-webkit-text-fill-color") || style.color);
    if (fill[3] > 0.05) return [fill];
    const holder: Element | null = closestDeep(element, `[${clipMark}]`);
    const source: Element | null = holder ?? (hasTextClip(element) ? element : null);
    const stops: readonly string[] = source === null ? [] : getComputedStyle(source).backgroundImage.match(/(?:rgba?|oklch|oklab|lab|lch|color|hsla?)\([^()]*\)/g) ?? [];
    return stops.length > 0 ? stops.map(parseColor) : [fill];
  }

  type Group = { readonly opacity: number; readonly fill: Rgba };

  /** The faded group the text is in: how faded, and the flat color inside it behind the text. */
  function groupOf(element: Element): Group {
    let opacity: number = 1;
    let top: Element | null = null;
    for (let node: Element | null = element; node; node = parentOf(node)) {
      const value: number = parseFloat(getComputedStyle(node).opacity);
      if (value < 1) {
        opacity *= value;
        top = node;
      }
    }
    let fill: Rgba = [0, 0, 0, 0];
    if (top !== null) {
      for (let node: Element | null = element; node; node = parentOf(node)) {
        fill = over(fill, parseColor(getComputedStyle(node).backgroundColor));
        if (node === top) break;
      }
    }
    return { opacity, fill };
  }

  /** The color a letter ends up as, given the pixel beside it. */
  function letterOnPixel(letter: Rgba, pixel: Rgba, group: Group): Rgba {
    if (group.opacity === 1) return over(letter, pixel);
    const inGroup: Rgba = over(letter, group.fill);
    const covered: number = group.opacity * group.fill[3];
    const channel: (index: 0 | 1 | 2) => number = (index: 0 | 1 | 2): number => {
      const behind: number = covered >= 0.999 ? pixel[index] : (pixel[index] - covered * group.fill[index]) / (1 - covered);
      const alpha: number = group.opacity * inGroup[3];
      return Math.min(255, Math.max(0, alpha * inGroup[index] + (1 - alpha) * behind));
    };
    return [channel(0), channel(1), channel(2), 1];
  }

  /** The colors behind a text box that cover at least 3% of it. */
  function colorsBehind(box: Box, pictures: readonly { readonly top: number; readonly data: ImageData }[]): readonly Rgba[] {
    let counts: Map<number, number> = new Map();
    let total: number = 0;
    for (const { top, data } of pictures) {
      const yEnd: number = Math.min(data.height, Math.floor(box.bottom - top));
      const xEnd: number = Math.min(data.width, Math.floor(box.right));
      for (let y: number = Math.max(0, Math.ceil(box.top - top)); y < yEnd; y += 1) {
        for (let x: number = Math.max(0, Math.ceil(box.left)); x < xEnd; x += 1) {
          const at: number = (y * data.width + x) * 4;
          const key: number = (data.data[at] ?? 0) * 65_536 + (data.data[at + 1] ?? 0) * 256 + (data.data[at + 2] ?? 0);
          counts.set(key, (counts.get(key) ?? 0) + 1);
          total += 1;
        }
      }
    }
    // A photo or a gradient has no color that covers 3%, so the counts are then gathered in steps of 8.
    let shares: Map<number, number> = counts;
    if ([...counts.values()].every((count: number): boolean => count / total < 0.03)) {
      shares = new Map();
      for (const [key, count] of counts) {
        const rounded: number = (key >> 19 << 19 | (key >> 11 & 31) << 11 | (key >> 3 & 31) << 3) + 0x040404;
        shares.set(rounded, (shares.get(rounded) ?? 0) + count);
      }
    }
    const most: number = Math.max(...shares.values());
    const floor: number = Math.min(0.03 * total, most);
    return [...shares].filter(([, count]: readonly [number, number]): boolean => count >= floor).map(([key]: readonly [number, number]): Rgba => [key >> 16 & 255, key >> 8 & 255, key & 255, 1]);
  }

  /** Whether something painted lies over this text, such as a cookie notice. */
  function isCovered(element: Element, box: Box): boolean {
    const root: Node = element.getRootNode();
    const scope: Document | ShadowRoot = root instanceof ShadowRoot ? root : document;
    const stack: readonly Element[] = scope.elementsFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
    if (!stack.includes(element)) return false;
    for (const hit of stack) {
      if (hit === element || element.contains(hit) || hit.contains(element)) return false;
      const isPainted: boolean = [null, "::before", "::after"].some((pseudo: string | null): boolean => {
        const style: CSSStyleDeclaration = getComputedStyle(hit, pseudo);
        return (pseudo === null || style.content !== "none") && (parseColor(style.backgroundColor)[3] > 0.05 || style.backgroundImage !== "none");
      });
      if (isPainted || hit.matches("img,video,canvas,iframe")) return true;
    }
    return false;
  }

  /** The background from the style sheets alone, for text that is scrolled out of view in its own area. */
  function computedBackground(element: Element): Rgba | null {
    let color: Rgba = [0, 0, 0, 0];
    for (let node: Element | null = element; node && color[3] < 0.999; node = parentOf(node)) {
      const style: CSSStyleDeclaration = getComputedStyle(node);
      if (style.backgroundImage !== "none") return null;
      color = over(color, parseColor(style.backgroundColor));
    }
    return over(color, [255, 255, 255, 1]);
  }

  async function contrast(tiles: readonly PictureTile[]): Promise<ProbeResult> {
    let pictures: { readonly top: number; readonly data: ImageData }[] = [];
    for (const tile of tiles) pictures.push({ top: tile.top, data: await readPicture(tile.pngBase64) });
    const pageWidth: number = pictures[0]?.data.width ?? 0;
    let findings: ProbeFinding[] = [];
    let examined: number = 0;
    for (const [element, colors] of letters) {
      if (isDisabled(element)) continue;
      const clippers: readonly Clipper[] = textClippersOf(element);
      const cutters: readonly Clipper[] = clippers.map((clipper: Clipper): Clipper => ({ element: clipper.element, x: clipper.x === "cut" ? "cut" : "none", y: clipper.y === "cut" ? "cut" : "none" }));
      const isWorthReading: (box: Box) => boolean = (box: Box): boolean => box.right - box.left > 1 && box.bottom - box.top > 1;
      const boxes: readonly Box[] = textBoxes(element);
      const reachable: readonly Box[] = boxes.map((box: Box): Box => shownPart(box, cutters)).filter((box: Box): boolean => isWorthReading(box) && !isOffPage(box) && box.left < pageWidth);
      const shown: readonly Box[] = boxes.map((box: Box): Box => shownPart(box, clippers)).filter((box: Box): boolean => isWorthReading(box) && !isOffPage(box) && box.left < pageWidth);
      if (reachable.length === 0 || (shown.length > 0 && shown.every((box: Box): boolean => isCovered(element, box)))) continue;
      examined += 1;
      const style: CSSStyleDeclaration = getComputedStyle(element);
      const size: number = parseFloat(style.fontSize);
      const needed: number = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
      // Text that waits inside a scroll area is not in the picture, so the style sheets have to say what is behind it.
      const fallback: Rgba | null = shown.length === 0 ? computedBackground(element) : null;
      const pixels: readonly Rgba[] = shown.length > 0 ? shown.flatMap((box: Box): readonly Rgba[] => colorsBehind(box, pictures)) : fallback === null ? [] : [fallback];
      if (pixels.length === 0) {
        findings.push({ selector: selectorOf(element), reason: `${labelOf(element)} is over a picture and scrolled out of view, so its contrast was not measured: check a state that shows it` });
        continue;
      }
      const group: Group = groupOf(element);
      const ratios: readonly number[] = colors.flatMap((letter: Rgba): readonly number[] => pixels.map((pixel: Rgba): number => contrastRatio(letterOnPixel(letter, pixel, group), pixel)));
      const worst: number = Math.min(...ratios);
      if (worst < needed) findings.push({ selector: selectorOf(element), reason: `${labelOf(element)} has contrast ${(Math.floor(worst * 100) / 100).toFixed(2)}:1, under ${needed}:1 for ${size} px text` });
    }
    letters = new Map();
    return { examined, findings };
  }

  // --------------------------------------------------------------- focus

  function focusCount(): number {
    // A focus guard is an empty element that hands focus on; it is hidden from assistive technology, so controls() leaves it out.
    focusables = controls().filter((control: HTMLElement): boolean => control.tabIndex >= 0);
    return focusables.length;
  }

  function activeElement(): Element | null {
    let active: Element | null = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  }

  async function focusOn(index: number): Promise<FocusAttempt> {
    const control: HTMLElement | undefined = focusables[index];
    if (control === undefined) throw new RangeError(`page-gates: there is no control number ${index}`);
    const selector: string = selectorOf(control);
    if (!control.isConnected) return { kind: "refused", selector, reason: "went away while the page was being checked" };
    moveIntoView(control);
    control.focus({ preventScroll: true });
    // A skip link may take a moment to slide in, and is judged where it ends up.
    await motionEnds(1_000);
    if (activeElement() !== control) return { kind: "refused", selector, reason: `${labelOf(control)} cannot take focus` };
    const box: Box = controlBox(control);
    const room: number = 8;
    const view: Box = { left: 0, top: 0, right: document.documentElement.clientWidth, bottom: document.documentElement.clientHeight };
    if (!hasArea(overlapOf(box, view))) return { kind: "refused", selector, reason: `${labelOf(control)} takes focus outside the window, where nobody can see it` };
    const frame: Box = overlapOf({ left: Math.floor(box.left) - room, top: Math.floor(box.top) - room, right: Math.ceil(box.right) + room, bottom: Math.ceil(box.bottom) + room }, view);
    return {
      kind: "shown",
      selector,
      label: labelOf(control),
      clip: { x: frame.left, y: frame.top, width: frame.right - frame.left, height: frame.bottom - frame.top },
      neededPixels: Math.floor(Math.min(box.right - box.left, box.bottom - box.top)),
    };
  }

  async function blurFocus(): Promise<void> {
    const active: Element | null = activeElement();
    if (active instanceof HTMLElement) active.blur();
    await frames();
  }

  /** How many pixels moved far enough in contrast between the two pictures. */
  async function focusChange(restBase64: string, focusedBase64: string, minContrast: number): Promise<number> {
    const rest: ImageData = await readPicture(restBase64);
    const focused: ImageData = await readPicture(focusedBase64);
    let changed: number = 0;
    for (let at: number = 0; at < rest.data.length; at += 4) {
      const before: Rgba = [rest.data[at] ?? 0, rest.data[at + 1] ?? 0, rest.data[at + 2] ?? 0, 1];
      const after: Rgba = [focused.data[at] ?? 0, focused.data[at + 1] ?? 0, focused.data[at + 2] ?? 0, 1];
      if (before[0] === after[0] && before[1] === after[1] && before[2] === after[2]) continue;
      if (contrastRatio(before, after) >= minContrast) changed += 1;
    }
    return changed;
  }

  function finishFocus(): void {
    restoreScrolls();
    focusables = [];
  }

  // -------------------------------------------------------------- states

  function readableText(selector: string): string {
    return squash([...document.querySelectorAll(selector)].filter(isSeen).map((element: Element): string => element instanceof HTMLElement ? element.innerText : element.textContent ?? "").join(" "));
  }

  function boxOf(selector: string): readonly number[] | null {
    const element: Element | null = document.querySelector(selector);
    if (element === null || !isDrawn(element)) return null;
    const box: DOMRect = element.getBoundingClientRect();
    return [box.x, box.y, box.width, box.height].map(Math.round);
  }

  function within(findingSelector: string, exemptSelector: string): boolean {
    const element: Element | null = elementBySelector.get(findingSelector) ?? document.querySelector(findingSelector);
    return element !== null && closestDeep(element, exemptSelector) !== null;
  }

  return {
    settle, rendered, sidewaysOverflow, clippedText, textSize, tapTargets, rawText, scrollCues, layout,
    colorFingerprint, hideText, showText, contrast, focusCount, focusOn, blurFocus, focusChange, finishFocus,
    readableText, boxOf, within,
  };
}
