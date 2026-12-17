/** The kinds of item a review page can show. */
export type ItemKind = 'video' | 'image' | 'audio' | 'link' | 'file';
export type QuestionType = 'choice' | 'multi' | 'text';
/** The kinds of media a question can show between its prompt and its answer controls. */
export type QuestionMediaKind = 'video' | 'image';
export type Verdict = 'approved' | 'changes';

export const ITEM_KINDS: readonly ItemKind[] = ['video', 'image', 'audio', 'link', 'file'];
export const QUESTION_TYPES: readonly QuestionType[] = ['choice', 'multi', 'text'];
export const QUESTION_MEDIA_KINDS: readonly QuestionMediaKind[] = ['video', 'image'];
export const VERDICTS: readonly Verdict[] = ['approved', 'changes'];

/** The answer value saved when the owner picks the opt-out choice and writes their own answer. */
export const OTHER_VALUE = 'other';
/** The label of the opt-out choice the page adds to a `choice` or `multi` question. */
export const OTHER_LABEL = 'Something else';

export interface QuestionOption {
  value: string;
  label: string;
  /** A second line under the label. */
  detail?: string;
}

/** A video or image shown inside a question. */
export interface QuestionMedia {
  kind: QuestionMediaKind;
  /** Path relative to the page folder. */
  src: string;
  /** Poster image for a video, relative to the page folder. */
  poster?: string;
  /** Alternative text for an image. Defaults to the caption, then the question prompt. */
  alt?: string;
  /** A line shown under the media. */
  caption?: string;
}

export interface Question {
  id: string;
  /**
   * The question's running number across the whole discovery, such as 6 for "Question 6". The page shows it
   * with the prompt. The kit never works it out or renumbers it: the author sets it, by hand, every time.
   */
  number?: number;
  prompt: string;
  type: QuestionType;
  /** Required for `choice` and `multi`. */
  options?: QuestionOption[];
  /** A value for `choice` and `text`, a list of values for `multi`. */
  default?: string | string[];
  /** Information shown between the prompt and the answer controls, in the same shape items use. */
  sections?: Section[];
  /** Videos and images shown between the prompt and the answer controls, after any sections. */
  media?: QuestionMedia[];
  /**
   * `choice` and `multi` questions get a "Something else" choice that opens a text box for the owner's own
   * answer. On unless set to `false`. A question that already has an option with the value `other` uses it
   * as that choice.
   */
  allowOther?: boolean;
  /**
   * A comment box under the question, saved even when an option is picked. On unless set to `false`.
   * `text` questions have no comment box unless this is `true`: their answer box already takes free text.
   */
  allowComment?: boolean;
}

/** Whether a question has the opt-out choice: the one the page adds, or an option the author named `other`. */
export function hasOtherChoice(question: Question): boolean {
  if (question.type === 'text') return false;
  return question.allowOther !== false || (question.options ?? []).some((option) => option.value === OTHER_VALUE);
}

/** Whether a question has a comment box. */
export function hasComment(question: Question): boolean {
  return question.allowComment ?? question.type !== 'text';
}

export interface Download {
  label: string;
  /** Path relative to the page folder. */
  src: string;
  /** Bytes, or text such as `142 MB`. Filled from the file on disk by `buildPage` when left out. */
  size?: number | string;
}

export interface Section {
  heading: string;
  text?: string;
  /** Show a Copy button for `text`. */
  copy?: boolean;
  list?: string[];
  /** Rows of cells. The first row is the header row. */
  table?: string[][];
}

export interface Item {
  id: string;
  kind: ItemKind;
  title: string;
  /** Path relative to the page folder. Required for every kind except `link`. */
  src?: string;
  /** Poster image for a video, relative to the page folder. */
  poster?: string;
  /** Alternative text for an image. Defaults to the title. */
  alt?: string;
  /** An `http` or `https` URL. Required for `link` items. */
  href?: string;
  /** Size of a `file` item: bytes, or text such as `142 MB`. */
  size?: number | string;
  status?: string;
  facts?: string[];
  downloads?: Download[];
  sections?: Section[];
  /**
   * Whether the item asks for a verdict. `true` (the default) shows Approve and Needs changes. `false` is for
   * an item that only informs: it shows no verdict buttons and takes no verdict. Every item keeps its comment box.
   */
  verdict?: boolean;
}

export interface Manifest {
  /** URL-safe slug: lowercase letters, digits and hyphens. */
  id: string;
  title: string;
  summary?: string;
  questions?: Question[];
  items?: Item[];
  footer?: string;
}

export type ManifestResult = { ok: true; manifest: Manifest } | { ok: false; problems: string[] };

/** Thrown by `parseManifest` with every problem found, one per line in `message`. */
export class ManifestError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`The manifest is not valid:\n${problems.map((problem) => `- ${problem}`).join('\n')}`);
    this.name = 'ManifestError';
    this.problems = problems;
  }
}

const PAGE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const MAX_ID = 100;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether `value` is a safe path inside the page folder: relative, no scheme, no `..` or empty segments,
 * no backslashes, query or fragment.
 */
export function isRelativePath(value: string): boolean {
  if (value === '' || value.startsWith('/') || /[\\?#\u0000-\u001f]/.test(value)) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return false;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** Whether `value` is an absolute `http:` or `https:` URL. */
export function isWebUrl(value: string): boolean {
  if (/[\u0000-\u001f\s]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname !== '';
  } catch {
    return false;
  }
}

class Checker {
  readonly problems: string[] = [];

  add(where: string, message: string): void {
    this.problems.push(`${where}: ${message}`);
  }

  keys(where: string, value: Json, allowed: readonly string[]): void {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) this.add(where === '' ? key : `${where}.${key}`, 'unknown field');
    }
  }

  text(where: string, value: unknown, required: boolean): value is string {
    if (value === undefined && !required) return false;
    if (typeof value !== 'string') {
      this.add(where, value === undefined ? 'required' : 'must be text');
      return false;
    }
    if (required && value.trim() === '') {
      this.add(where, 'must not be empty');
      return false;
    }
    return true;
  }

  textList(where: string, value: unknown): void {
    if (value === undefined) return;
    if (!Array.isArray(value)) return this.add(where, 'must be a list of text');
    value.forEach((entry, index) => {
      if (typeof entry !== 'string') this.add(`${where}[${index}]`, 'must be text');
    });
  }

  path(where: string, value: unknown, required: boolean): void {
    if (!this.text(where, value, required)) return;
    if (!isRelativePath(value)) this.add(where, 'must be a path inside the page folder, such as "media/clip.mp4"');
  }

  size(where: string, value: unknown): void {
    if (value === undefined) return;
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value) || value < 0) this.add(where, 'must be a whole number of bytes');
    } else if (typeof value !== 'string' || value.trim() === '') this.add(where, 'must be a number of bytes or text');
  }

  id(where: string, value: unknown, pattern: RegExp, seen: Set<string>): string | null {
    if (!this.text(where, value, true)) return null;
    if (value.length > MAX_ID || !pattern.test(value)) {
      this.add(where, pattern === PAGE_ID ? 'must be lowercase letters, digits and hyphens' : 'must be letters, digits, hyphens and underscores');
      return null;
    }
    if (seen.has(value)) {
      this.add(where, `duplicate id "${value}"`);
      return null;
    }
    seen.add(value);
    return value;
  }
}

function checkQuestion(check: Checker, where: string, value: unknown, seen: Set<string>, numbers: Set<number>): void {
  if (!isObject(value)) return check.add(where, 'must be an object');
  check.keys(where, value, ['id', 'number', 'prompt', 'type', 'options', 'default', 'sections', 'media', 'allowOther', 'allowComment']);
  check.id(`${where}.id`, value.id, ENTRY_ID, seen);
  if (value.number !== undefined) {
    if (typeof value.number !== 'number' || !Number.isSafeInteger(value.number) || value.number < 1) {
      check.add(`${where}.number`, 'must be a whole number from 1');
    } else if (numbers.has(value.number)) {
      check.add(`${where}.number`, `duplicate number ${value.number}`);
    } else numbers.add(value.number);
  }
  if (value.allowOther !== undefined && typeof value.allowOther !== 'boolean') check.add(`${where}.allowOther`, 'must be true or false');
  if (value.allowComment !== undefined && typeof value.allowComment !== 'boolean') check.add(`${where}.allowComment`, 'must be true or false');
  check.text(`${where}.prompt`, value.prompt, true);
  checkSections(check, `${where}.sections`, value.sections);
  if (value.media !== undefined) {
    if (!Array.isArray(value.media)) check.add(`${where}.media`, 'must be a list');
    else value.media.forEach((media, index) => checkQuestionMedia(check, `${where}.media[${index}]`, media));
  }
  const type = value.type;
  if (typeof type !== 'string' || !(QUESTION_TYPES as readonly string[]).includes(type)) {
    check.add(`${where}.type`, `must be one of ${QUESTION_TYPES.join(', ')}`);
    return;
  }
  const values = new Set<string>();
  if (type === 'text') {
    if (value.options !== undefined) check.add(`${where}.options`, 'only choice and multi questions take options');
    if (value.allowOther !== undefined) check.add(`${where}.allowOther`, 'only choice and multi questions take allowOther');
  } else if (!Array.isArray(value.options) || value.options.length === 0) {
    check.add(`${where}.options`, `a ${type} question needs at least one option`);
  } else {
    value.options.forEach((option, index) => {
      const at = `${where}.options[${index}]`;
      if (!isObject(option)) return check.add(at, 'must be an object');
      check.keys(at, option, ['value', 'label', 'detail']);
      if (check.text(`${at}.value`, option.value, true)) {
        if (values.has(option.value)) check.add(`${at}.value`, `duplicate value "${option.value}"`);
        values.add(option.value);
      }
      check.text(`${at}.label`, option.label, true);
      check.text(`${at}.detail`, option.detail, false);
    });
  }
  const fallback = value.default;
  if (fallback === undefined) return;
  if (type === 'multi') {
    if (!Array.isArray(fallback) || fallback.some((entry) => typeof entry !== 'string')) {
      check.add(`${where}.default`, 'must be a list of option values');
    } else {
      for (const entry of fallback as string[]) if (!values.has(entry)) check.add(`${where}.default`, `"${entry}" is not one of the options`);
    }
  } else if (typeof fallback !== 'string') {
    check.add(`${where}.default`, 'must be text');
  } else if (type === 'choice' && !values.has(fallback)) {
    check.add(`${where}.default`, `"${fallback}" is not one of the options`);
  }
}

function checkSection(check: Checker, where: string, value: unknown): void {
  if (!isObject(value)) return check.add(where, 'must be an object');
  check.keys(where, value, ['heading', 'text', 'copy', 'list', 'table']);
  check.text(`${where}.heading`, value.heading, true);
  check.text(`${where}.text`, value.text, false);
  if (value.copy !== undefined && typeof value.copy !== 'boolean') check.add(`${where}.copy`, 'must be true or false');
  if (value.copy === true && value.text === undefined) check.add(`${where}.copy`, 'needs text to copy');
  check.textList(`${where}.list`, value.list);
  if (value.table !== undefined) {
    if (!Array.isArray(value.table) || value.table.length === 0) check.add(`${where}.table`, 'must be a list of rows');
    else
      value.table.forEach((row, index) => {
        if (!Array.isArray(row) || row.some((cell) => typeof cell !== 'string')) check.add(`${where}.table[${index}]`, 'must be a list of text cells');
      });
  }
  if (value.text === undefined && value.list === undefined && value.table === undefined) check.add(where, 'needs text, list or table');
}

function checkSections(check: Checker, where: string, value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) return check.add(where, 'must be a list');
  value.forEach((section, index) => checkSection(check, `${where}[${index}]`, section));
}

function checkQuestionMedia(check: Checker, where: string, value: unknown): void {
  if (!isObject(value)) return check.add(where, 'must be an object');
  check.keys(where, value, ['kind', 'src', 'poster', 'alt', 'caption']);
  const kind = value.kind;
  if (typeof kind !== 'string' || !(QUESTION_MEDIA_KINDS as readonly string[]).includes(kind)) {
    check.add(`${where}.kind`, `must be one of ${QUESTION_MEDIA_KINDS.join(', ')}`);
  }
  check.path(`${where}.src`, value.src, true);
  if (value.poster !== undefined && kind !== 'video') check.add(`${where}.poster`, 'only videos take a poster');
  check.path(`${where}.poster`, value.poster, false);
  if (value.alt !== undefined && kind !== 'image') check.add(`${where}.alt`, 'only images take alt text');
  check.text(`${where}.alt`, value.alt, false);
  check.text(`${where}.caption`, value.caption, false);
}

function checkItem(check: Checker, where: string, value: unknown, seen: Set<string>): void {
  if (!isObject(value)) return check.add(where, 'must be an object');
  check.keys(where, value, ['id', 'kind', 'title', 'src', 'poster', 'alt', 'href', 'size', 'status', 'facts', 'downloads', 'sections', 'verdict']);
  check.id(`${where}.id`, value.id, ENTRY_ID, seen);
  if (value.verdict !== undefined && typeof value.verdict !== 'boolean') check.add(`${where}.verdict`, 'must be true or false');
  check.text(`${where}.title`, value.title, true);
  const kind = value.kind;
  if (typeof kind !== 'string' || !(ITEM_KINDS as readonly string[]).includes(kind)) {
    check.add(`${where}.kind`, `must be one of ${ITEM_KINDS.join(', ')}`);
  } else if (kind === 'link') {
    if (value.src !== undefined) check.add(`${where}.src`, 'link items take href, not src');
    if (check.text(`${where}.href`, value.href, true) && !isWebUrl(value.href)) check.add(`${where}.href`, 'must be an http or https URL');
  } else {
    if (value.href !== undefined) check.add(`${where}.href`, 'only link items take href');
    check.path(`${where}.src`, value.src, true);
  }
  if (value.poster !== undefined && kind !== 'video') check.add(`${where}.poster`, 'only video items take a poster');
  check.path(`${where}.poster`, value.poster, false);
  if (value.alt !== undefined && kind !== 'image') check.add(`${where}.alt`, 'only image items take alt text');
  check.text(`${where}.alt`, value.alt, false);
  if (value.size !== undefined && kind !== 'file') check.add(`${where}.size`, 'only file items take a size');
  check.size(`${where}.size`, value.size);
  check.text(`${where}.status`, value.status, false);
  check.textList(`${where}.facts`, value.facts);
  if (value.downloads !== undefined) {
    if (!Array.isArray(value.downloads)) check.add(`${where}.downloads`, 'must be a list');
    else
      value.downloads.forEach((download, index) => {
        const at = `${where}.downloads[${index}]`;
        if (!isObject(download)) return check.add(at, 'must be an object');
        check.keys(at, download, ['label', 'src', 'size']);
        check.text(`${at}.label`, download.label, true);
        check.path(`${at}.src`, download.src, true);
        check.size(`${at}.size`, download.size);
      });
  }
  checkSections(check, `${where}.sections`, value.sections);
}

/** Checks a parsed manifest. Every problem is reported with the path of the field it concerns. */
export function validateManifest(value: unknown): ManifestResult {
  const check = new Checker();
  if (!isObject(value)) return { ok: false, problems: ['manifest: must be a JSON object'] };
  check.keys('', value, ['id', 'title', 'summary', 'questions', 'items', 'footer']);
  check.id('id', value.id, PAGE_ID, new Set());
  check.text('title', value.title, true);
  check.text('summary', value.summary, false);
  check.text('footer', value.footer, false);
  if (value.questions !== undefined) {
    if (!Array.isArray(value.questions)) check.add('questions', 'must be a list');
    else {
      const seen = new Set<string>();
      const numbers = new Set<number>();
      value.questions.forEach((question, index) => checkQuestion(check, `questions[${index}]`, question, seen, numbers));
    }
  }
  if (value.items !== undefined) {
    if (!Array.isArray(value.items)) check.add('items', 'must be a list');
    else {
      const seen = new Set<string>();
      value.items.forEach((item, index) => checkItem(check, `items[${index}]`, item, seen));
    }
  }
  if (check.problems.length > 0) return { ok: false, problems: check.problems };
  return { ok: true, manifest: value as unknown as Manifest };
}

/** Checks a parsed manifest and returns it, or throws `ManifestError`. */
export function parseManifest(value: unknown): Manifest {
  const result = validateManifest(value);
  if (!result.ok) throw new ManifestError(result.problems);
  return result.manifest;
}
