/** One top-level statement of a SQL file, found the way psql finds it. */
export type Statement = {
  /** Offset of its first character that is neither space nor comment. */
  readonly start: number;
  /** Offset just past its semicolon, or past its last character when it has none. */
  readonly end: number;
  /** The statement without its semicolon, with each comment turned into one space. */
  readonly code: string;
};

const WORD: RegExp = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;
const NUMBER: RegExp = /\d[\w.]*/y;
const DOLLAR_TAG: RegExp = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;
const ROUTINE: RegExp = /^create\s+(?:or\s+replace\s+)?(?:function|procedure)\b/i;

function matchAt(pattern: RegExp, text: string, index: number): string | undefined {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0];
}

/** The offset just past a quoted run that starts at `index`, where a doubled quote stands for itself. */
function endOfQuoted(sql: string, index: number, quote: "'" | '"', hasBackslashes: boolean): number {
  for (let at: number = index + 1; at < sql.length; at += 1) {
    if (hasBackslashes && sql[at] === "\\") at += 1;
    else if (sql[at] === quote) {
      if (sql[at + 1] !== quote) return at + 1;
      at += 1;
    }
  }
  throw new Error(`a ${quote} on line ${String(lineAt(sql, index))} is never closed`);
}

/** The offset just past a block comment that starts at `index`. Postgres lets these nest. */
function endOfBlockComment(sql: string, index: number): number {
  let depth: number = 0;
  for (let at: number = index; at < sql.length; at += 1) {
    if (sql.startsWith("/*", at)) {
      depth += 1;
      at += 1;
    } else if (sql.startsWith("*/", at)) {
      depth -= 1;
      at += 1;
      if (depth === 0) return at + 1;
    }
  }
  throw new Error(`a comment on line ${String(lineAt(sql, index))} is never closed`);
}

function endOfDollarQuoted(sql: string, index: number, tag: string): number {
  const close: number = sql.indexOf(tag, index + tag.length);
  if (close === -1) throw new Error(`a ${tag} on line ${String(lineAt(sql, index))} is never closed`);
  return close + tag.length;
}

/** The line an offset is on, counted from 1. */
export function lineAt(sql: string, offset: number): number {
  return sql.slice(0, offset).split("\n").length;
}

/**
 * Splits a SQL file into its top-level statements. A semicolon inside a string, a quoted name, a comment,
 * a dollar-quoted body, parentheses or a `BEGIN ATOMIC ... END` body does not end a statement.
 */
export function splitStatements(sql: string): readonly Statement[] {
  let statements: Statement[] = [];
  let start: number = -1;
  let code: string = "";
  let parentheses: number = 0;
  let bodyDepth: number = 0;
  let index: number = 0;

  function take(end: number): void {
    if (start === -1) start = index;
    code += sql.slice(index, end);
    index = end;
  }

  function finish(end: number): void {
    if (start !== -1) statements.push({ start, end, code: code.trim() });
    start = -1;
    code = "";
    parentheses = 0;
    bodyDepth = 0;
  }

  while (index < sql.length) {
    const char: string = sql.charAt(index);
    if (sql.startsWith("--", index) || sql.startsWith("/*", index)) {
      const newline: number = sql.indexOf("\n", index);
      const lineEnd: number = newline === -1 ? sql.length : newline;
      index = char === "-" ? lineEnd : endOfBlockComment(sql, index);
      code += " ";
      continue;
    }
    if (/\s/.test(char)) {
      code += char;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      take(endOfQuoted(sql, index, char, false));
      continue;
    }
    const tag: string | undefined = matchAt(DOLLAR_TAG, sql, index);
    if (tag !== undefined) {
      take(endOfDollarQuoted(sql, index, tag));
      continue;
    }
    const word: string | undefined = matchAt(WORD, sql, index);
    if (word !== undefined) {
      const afterWord: number = index + word.length;
      const lower: string = word.toLowerCase();
      if (lower === "e" && sql[afterWord] === "'") {
        take(endOfQuoted(sql, afterWord, "'", true));
        continue;
      }
      take(afterWord);
      if (bodyDepth === 0 && lower === "atomic" && ROUTINE.test(code.trim()) && /\bbegin\s+atomic$/i.test(code)) bodyDepth = 1;
      else if (bodyDepth > 0 && lower === "case") bodyDepth += 1;
      else if (bodyDepth > 0 && lower === "end") bodyDepth -= 1;
      continue;
    }
    if (char === ";" && parentheses === 0 && bodyDepth === 0) {
      index += 1;
      finish(index);
      continue;
    }
    if (char === "(") parentheses += 1;
    if (char === ")") parentheses = Math.max(0, parentheses - 1);
    take(index + (matchAt(NUMBER, sql, index)?.length ?? 1));
  }
  finish(sql.trimEnd().length);
  return statements;
}
