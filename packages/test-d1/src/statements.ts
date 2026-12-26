/** One statement of a SQLite script. */
export type Statement = {
  readonly text: string;
  /** Its words in lower case, without strings, quoted names and comments. */
  readonly words: readonly string[];
  /** How many values it takes, counted as SQLite counts them. */
  readonly parameterCount: number;
};

// In this order at each place: space, comments, quoted runs, parameters, words, numbers, anything else.
const TOKEN: RegExp =
  /(?<space>\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|(?<quoted>'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\])|(?<parameter>\?\d*|[:@$][\w\u0080-\uffff]+)|(?<word>[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)|(?<number>\d[\w.]*)|(?<other>[\s\S])/gu;

type Draft = {
  start: number | undefined;
  words: string[];
  /** The last tokens that are neither space nor comment, newest last. */
  tail: string[];
  parameterCount: number;
  named: Set<string>;
};

function emptyDraft(): Draft {
  return { start: undefined, words: [], tail: [], parameterCount: 0, named: new Set() };
}

function countParameter(draft: Draft, parameter: string): void {
  if (/^\?\d+$/.test(parameter)) {
    draft.parameterCount = Math.max(draft.parameterCount, Number(parameter.slice(1)));
    return;
  }
  if (parameter !== "?") {
    if (draft.named.has(parameter)) return;
    draft.named.add(parameter);
  }
  draft.parameterCount += 1;
}

function isTrigger(words: readonly string[]): boolean {
  const [first, second, third]: readonly string[] = words;
  return first === "create" && (second === "trigger" || (["temp", "temporary"].includes(second ?? "") && third === "trigger"));
}

/** A trigger holds statements of its own, so it ends at the semicolon after an END that itself follows a semicolon. */
function endsHere(draft: Draft): boolean {
  if (!isTrigger(draft.words)) return true;
  const [beforeLast, last]: readonly string[] = draft.tail;
  return beforeLast === ";" && last?.toLowerCase() === "end";
}

/** Splits a script into statements. A semicolon in a string, a quoted name, a comment or a trigger body does not split. */
export function splitStatements(sql: string): readonly Statement[] {
  let statements: Statement[] = [];
  let draft: Draft = emptyDraft();

  function finish(end: number): void {
    if (draft.start !== undefined) statements.push({ text: sql.slice(draft.start, end), words: draft.words, parameterCount: draft.parameterCount });
    draft = emptyDraft();
  }

  for (const match of sql.matchAll(TOKEN)) {
    const token: string = match[0];
    if (match.groups?.["space"] !== undefined) continue;
    if (token === ";" && endsHere(draft)) {
      finish(match.index);
      continue;
    }
    draft.start ??= match.index;
    if (match.groups?.["word"] !== undefined) draft.words.push(token.toLowerCase());
    if (match.groups?.["parameter"] !== undefined) countParameter(draft, token);
    draft.tail = [...draft.tail, token].slice(-2);
  }
  finish(sql.length);
  return statements;
}
