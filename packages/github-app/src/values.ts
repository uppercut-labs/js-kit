/** A decoded GitHub object. Check the fields you use: nothing here vouches for them. */
export type GitHubObject = { readonly [field: string]: unknown };

export function isObject(value: unknown): value is GitHubObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function textField(value: unknown, field: string): string | undefined {
  const found: unknown = isObject(value) ? value[field] : undefined;
  return typeof found === "string" ? found : undefined;
}
