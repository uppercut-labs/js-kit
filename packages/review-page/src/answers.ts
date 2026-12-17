import { randomBytes } from 'node:crypto';
import { appendFile, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Manifest, Verdict } from './manifest.js';
import { OTHER_VALUE, VERDICTS, hasComment, hasOtherChoice } from './manifest.js';

/** What the page sends to `POST <base>/api/answers`. Every field is optional. */
export interface Submission {
  /** The verdict on each item that asked for one, by item id. */
  verdicts: Record<string, Verdict>;
  /** The owner's comment on each item, by item id. */
  notes: Record<string, string>;
  /** The answer to each question, by question id. `"other"` (alone, or among a `multi` list) means the owner wrote their own. */
  answers: Record<string, string | string[]>;
  /** What the owner wrote for "Something else", by question id. Only present where `answers` holds `"other"`. */
  other: Record<string, string>;
  /** The owner's comment on each question, by question id. It can override the option picked. */
  comments: Record<string, string>;
}

/** The contents of `answers.json`: the latest submission and the archive state. */
export interface AnswersFile extends Submission {
  page: string;
  /** When the latest submission was saved, or null before the first one. */
  sentAt: string | null;
  archived: boolean;
  archivedAt: string | null;
}

export type SubmissionResult = { ok: true; submission: Submission } | { ok: false; problems: string[] };

const BODY_FIELDS = ['verdicts', 'notes', 'answers', 'other', 'comments'];

export const ANSWERS_FILE = 'answers.json';
export const ANSWERS_LOG = 'answers.jsonl';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks a parsed request body against the manifest: only `verdicts`, `notes`, `answers`, `other` and
 * `comments`; item and question ids that exist; verdicts `approved` or `changes`, only on items that take
 * one; notes as text; answers typed by question (`choice`: one option value, `multi`: a list of distinct
 * option values, `text`: text), where `"other"` is also accepted on a question with the opt-out choice;
 * `other` text only for a question whose answer is `"other"`; comments as text, only on questions with a
 * comment box.
 */
export function validateSubmission(manifest: Manifest, body: unknown): SubmissionResult {
  const problems: string[] = [];
  if (!isObject(body)) return { ok: false, problems: ['The body must be a JSON object.'] };
  for (const key of Object.keys(body)) {
    if (!BODY_FIELDS.includes(key)) problems.push(`Unknown field "${key}". Send verdicts, notes, answers, other and comments.`);
  }
  const items = new Map((manifest.items ?? []).map((item) => [item.id, item]));
  const questions = new Map((manifest.questions ?? []).map((question) => [question.id, question]));
  const submission: Submission = { verdicts: {}, notes: {}, answers: {}, other: {}, comments: {} };

  const section = (name: 'verdicts' | 'notes' | 'answers' | 'other' | 'comments'): Record<string, unknown> | null => {
    const value = body[name];
    if (value === undefined) return null;
    if (!isObject(value)) {
      problems.push(`"${name}" must be an object.`);
      return null;
    }
    return value;
  };

  const verdicts = section('verdicts');
  for (const [id, verdict] of Object.entries(verdicts ?? {})) {
    if (!items.has(id)) problems.push(`Unknown item "${id}" in verdicts.`);
    else if (items.get(id)!.verdict === false) problems.push(`The item "${id}" does not take a verdict.`);
    else if (typeof verdict !== 'string' || !(VERDICTS as readonly string[]).includes(verdict)) {
      problems.push(`The verdict for "${id}" must be "approved" or "changes".`);
    } else submission.verdicts[id] = verdict as Verdict;
  }

  const notes = section('notes');
  for (const [id, note] of Object.entries(notes ?? {})) {
    if (!items.has(id)) problems.push(`Unknown item "${id}" in notes.`);
    else if (typeof note !== 'string') problems.push(`The note for "${id}" must be text.`);
    else submission.notes[id] = note;
  }

  const answers = section('answers');
  for (const [id, answer] of Object.entries(answers ?? {})) {
    const question = questions.get(id);
    if (!question) {
      problems.push(`Unknown question "${id}" in answers.`);
      continue;
    }
    const values = new Set((question.options ?? []).map((option) => option.value));
    if (hasOtherChoice(question)) values.add(OTHER_VALUE);
    if (question.type === 'text') {
      if (typeof answer !== 'string') problems.push(`The answer to "${id}" must be text.`);
      else submission.answers[id] = answer;
    } else if (question.type === 'choice') {
      if (typeof answer !== 'string') problems.push(`The answer to "${id}" must be one option value.`);
      else if (!values.has(answer)) problems.push(`"${answer}" is not an option of "${id}".`);
      else submission.answers[id] = answer;
    } else if (!Array.isArray(answer) || answer.some((entry) => typeof entry !== 'string')) {
      problems.push(`The answer to "${id}" must be a list of option values.`);
    } else {
      const picked = answer as string[];
      const unknown = picked.filter((entry) => !values.has(entry));
      if (unknown.length > 0) problems.push(`${unknown.map((entry) => `"${entry}"`).join(', ')} is not an option of "${id}".`);
      else if (new Set(picked).size !== picked.length) problems.push(`The answer to "${id}" lists an option twice.`);
      else submission.answers[id] = picked;
    }
  }

  const other = section('other');
  for (const [id, text] of Object.entries(other ?? {})) {
    const question = questions.get(id);
    const picked = submission.answers[id];
    if (!question) problems.push(`Unknown question "${id}" in other.`);
    else if (!hasOtherChoice(question)) problems.push(`The question "${id}" has no "Something else" choice.`);
    else if (typeof text !== 'string') problems.push(`The "Something else" text for "${id}" must be text.`);
    else if (picked === undefined || !(Array.isArray(picked) ? picked : [picked]).includes(OTHER_VALUE)) {
      problems.push(`The "Something else" text for "${id}" needs "${OTHER_VALUE}" in its answer.`);
    } else submission.other[id] = text;
  }

  const comments = section('comments');
  for (const [id, text] of Object.entries(comments ?? {})) {
    const question = questions.get(id);
    if (!question) problems.push(`Unknown question "${id}" in comments.`);
    else if (!hasComment(question)) problems.push(`The question "${id}" has no comment box.`);
    else if (typeof text !== 'string') problems.push(`The comment on "${id}" must be text.`);
    else submission.comments[id] = text;
  }

  return problems.length > 0 ? { ok: false, problems } : { ok: true, submission };
}

/** An empty answers file for a page. */
export function emptyAnswers(pageId: string): AnswersFile {
  return { page: pageId, sentAt: null, verdicts: {}, notes: {}, answers: {}, other: {}, comments: {}, archived: false, archivedAt: null };
}

/** Reads `<dir>/answers.json`, or returns null when the page has none yet. */
export async function readAnswers(dir: string): Promise<AnswersFile | null> {
  let text: string;
  try {
    text = await readFile(path.join(dir, ANSWERS_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const saved = JSON.parse(text) as AnswersFile;
  // Files written before 1.2.0 have no `other` or `comments`.
  return { ...saved, other: saved.other ?? {}, comments: saved.comments ?? {} };
}

/** Writes a file through a temporary file in the same folder and a rename, so readers never see half of it. */
export async function writeFileAtomic(file: string, contents: string): Promise<void> {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(temp, contents, { flag: 'wx' });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/**
 * Keeps one page's answers in `answers.json` (latest) and `answers.jsonl` (every event, one JSON object
 * per line). Changes run one at a time, so an archive and a submission cannot overwrite each other.
 */
export class AnswersStore {
  readonly dir: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dir: string) {
    this.dir = dir;
  }

  read(): Promise<AnswersFile | null> {
    return readAnswers(this.dir);
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async commit(state: AnswersFile, event: Record<string, unknown>): Promise<void> {
    await appendFile(path.join(this.dir, ANSWERS_LOG), `${JSON.stringify(event)}\n`);
    await writeFileAtomic(path.join(this.dir, ANSWERS_FILE), `${JSON.stringify(state, null, 2)}\n`);
  }

  /** Saves a submission as the latest answers. Resolves to `'archived'` without saving when the page is archived. */
  submit(pageId: string, submission: Submission, now = new Date()): Promise<AnswersFile | 'archived'> {
    return this.exclusive(async () => {
      const current = (await this.read()) ?? emptyAnswers(pageId);
      if (current.archived) return 'archived';
      const at = now.toISOString();
      const state: AnswersFile = { ...current, page: pageId, sentAt: at, ...submission };
      await this.commit(state, { at, type: 'answers', ...submission });
      return state;
    });
  }

  /** Marks the page archived. Archiving an archived page changes nothing. */
  archive(pageId: string, now = new Date()): Promise<AnswersFile> {
    return this.exclusive(async () => {
      const current = (await this.read()) ?? emptyAnswers(pageId);
      if (current.archived) return current;
      const at = now.toISOString();
      const state: AnswersFile = { ...current, page: pageId, archived: true, archivedAt: at };
      await this.commit(state, { at, type: 'archive' });
      return state;
    });
  }
}
