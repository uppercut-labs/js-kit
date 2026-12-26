// One JSON text for a value, so that everyone who hashes or signs it gets the same bytes. The rule
// is RFC 8785 (the JSON Canonicalization Scheme) with two extra refusals; the README has it in full.

/** What to do with an object member whose value is `undefined`, which JSON cannot hold. */
export type UndefinedMembers = "omit" | "refuse";

export type CanonicalJsonOptions = {
  /**
   * `refuse` (the default) throws. `omit` leaves the member out, as `JSON.stringify` does.
   * An `undefined` array entry is refused either way.
   */
  readonly undefinedMembers?: UndefinedMembers;
};

/** Arrays and objects may be nested this deep. */
export const MAX_DEPTH: number = 100;

/** The value has no canonical text. `path` says where, such as `$.items[3].price`. */
export class CanonicalJsonError extends Error {
  override readonly name: "CanonicalJsonError" = "CanonicalJsonError";
  readonly path: string;

  constructor(reason: string, path: string) {
    super(`${reason} at ${path}`);
    this.path = path;
  }
}

// From here up to 1e21 a number prints as plain digits that a reader with real integers would take
// for an exact value, while a double has already rounded it.
const FIRST_EXPONENT_NUMBER: number = 1e21;

function encodeNumber(value: number, path: string): string {
  if (!Number.isFinite(value)) {
    throw new CanonicalJsonError(`${value} is not a JSON number`, path);
  }
  const size: number = Math.abs(value);
  if (size > Number.MAX_SAFE_INTEGER && size < FIRST_EXPONENT_NUMBER) {
    throw new CanonicalJsonError("A whole number beyond 9007199254740991 is not exact; send it as a string", path);
  }
  // ECMAScript's own number text is the one RFC 8785 names. It writes -0 as 0.
  return JSON.stringify(value);
}

function encodeString(value: string, path: string): string {
  // With the u flag a surrogate pair reads as one character, so only a lone half matches.
  if (/\p{Surrogate}/u.test(value)) {
    throw new CanonicalJsonError("Text holds half of a surrogate pair", path);
  }
  return JSON.stringify(value);
}

/** A literal, `JSON.parse` output or a null-prototype object, from this realm or another one. */
function isPlainObject(value: object): boolean {
  const prototype: object | null = Reflect.getPrototypeOf(value);
  return prototype === null || Reflect.getPrototypeOf(prototype) === null;
}

function encodeMembers(
  value: object,
  path: string,
  ancestors: readonly object[],
  undefinedMembers: UndefinedMembers,
): string {
  let members: string[] = [];
  // sort() with no comparator orders by UTF-16 code unit, whatever the machine's locale is.
  for (const key of Object.keys(value).sort()) {
    const memberPath: string = `${path}.${key}`;
    const member: unknown = Reflect.get(value, key);
    if (member === undefined && undefinedMembers === "omit") {
      continue;
    }
    members.push(`${encodeString(key, memberPath)}:${encode(member, memberPath, ancestors, undefinedMembers)}`);
  }
  return `{${members.join(",")}}`;
}

function encodeEntries(
  value: readonly unknown[],
  path: string,
  ancestors: readonly object[],
  undefinedMembers: UndefinedMembers,
): string {
  let entries: string[] = [];
  // An index loop, because a hole in a sparse array has to be refused and map() would skip it.
  for (let index: number = 0; index < value.length; index += 1) {
    entries.push(encode(value[index], `${path}[${index}]`, ancestors, undefinedMembers));
  }
  return `[${entries.join(",")}]`;
}

function encode(
  value: unknown,
  path: string,
  ancestors: readonly object[],
  undefinedMembers: UndefinedMembers,
): string {
  if (value === null || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "number") {
    return encodeNumber(value, path);
  }
  if (typeof value === "string") {
    return encodeString(value, path);
  }
  if (typeof value !== "object") {
    throw new CanonicalJsonError(`JSON has no form for ${typeof value}`, path);
  }
  if (ancestors.includes(value)) {
    throw new CanonicalJsonError("The value contains itself", path);
  }
  if (ancestors.length >= MAX_DEPTH) {
    throw new CanonicalJsonError(`Nested more than ${MAX_DEPTH} deep`, path);
  }
  const inner: readonly object[] = [...ancestors, value];
  if (Array.isArray(value)) {
    return encodeEntries(value, path, inner, undefinedMembers);
  }
  if (!isPlainObject(value)) {
    throw new CanonicalJsonError("Only plain objects and arrays can be written; convert dates and class instances first", path);
  }
  return encodeMembers(value, path, inner, undefinedMembers);
}

/** The canonical JSON text of a value. Throws CanonicalJsonError for anything that has none. */
export function canonicalJson(value: unknown, options: CanonicalJsonOptions = {}): string {
  return encode(value, "$", [], options.undefinedMembers ?? "refuse");
}

/** SHA-256 of the canonical text's UTF-8 bytes, as 64 small-letter hex digits. */
export async function canonicalJsonSha256(value: unknown, options: CanonicalJsonOptions = {}): Promise<string> {
  const bytes: Uint8Array<ArrayBuffer> = new TextEncoder().encode(canonicalJson(value, options));
  const digest: ArrayBuffer = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte: number): string => byte.toString(16).padStart(2, "0")).join("");
}
