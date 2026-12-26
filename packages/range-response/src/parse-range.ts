/** A run of bytes. Both ends are included, as in the header. */
export type ByteSpan = {
  readonly start: number;
  readonly end: number;
};

/**
 * The bytes one `Range` header asks for. `unsatisfiable` means none of them exist, so answer 416. Undefined means
 * send everything: there is no header, it names another unit or several ranges, or it is malformed.
 */
export function parseRange(header: string | null | undefined, size: number): ByteSpan | "unsatisfiable" | undefined {
  const match: RegExpExecArray | null = /^bytes=\s*(\d*)-(\d*)$/i.exec((header ?? "").trim());
  const first: string = match?.[1] ?? "";
  const last: string = match?.[2] ?? "";
  if (first === "" && last === "") {
    return undefined;
  }
  // `-500` is the last 500 bytes, and all of them when there are fewer.
  const start: number = first === "" ? Math.max(0, size - Number(last)) : Number(first);
  const end: number = first === "" || last === "" ? size - 1 : Math.min(Number(last), size - 1);
  return start > end ? "unsatisfiable" : { start, end };
}
