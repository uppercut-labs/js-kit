/** One value in a Stripe request. `null` clears a field; `undefined` leaves it out. */
export type StripeValue = string | number | boolean | null | undefined | readonly StripeValue[] | StripeParams;

export type StripeParams = { readonly [name: string]: StripeValue };

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function encodeInto(pairs: string[], field: string, value: StripeValue): void {
  if (value === undefined) return;
  if (value === null) {
    pairs.push(`${encodeURIComponent(field)}=`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item: StripeValue, index: number): void => encodeInto(pairs, `${field}[${index}]`, item));
    return;
  }
  if (typeof value === "object") {
    if (!isPlainObject(value)) throw new TypeError(`${field} is not a plain object; send dates as Unix seconds`);
    for (const [name, inner] of Object.entries(value)) encodeInto(pairs, `${field}[${name}]`, inner);
    return;
  }
  if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError(`${field} is not a finite number`);
  pairs.push(`${encodeURIComponent(field)}=${encodeURIComponent(String(value))}`);
}

/**
 * Stripe's form encoding: `{ a: { b: [{ c: 1 }] } }` becomes `a[b][0][c]=1`, percent-encoded.
 * `null` sends an empty value, which is how Stripe clears a field. An empty list or object sends nothing.
 */
export function encodeForm(params: StripeParams): string {
  let pairs: string[] = [];
  for (const [name, value] of Object.entries(params)) encodeInto(pairs, name, value);
  return pairs.join("&");
}
