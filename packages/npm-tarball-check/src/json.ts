export type JsonObject = Readonly<Record<string, unknown>>;

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJsonObject(text: string, source: string): JsonObject {
  const value: unknown = JSON.parse(text);
  if (!isJsonObject(value)) throw new Error(`${source} does not hold an object`);
  return value;
}

export function stringField(object: JsonObject, name: string): string | undefined {
  const value: unknown = object[name];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function objectField(object: JsonObject, name: string): JsonObject {
  const value: unknown = object[name];
  return isJsonObject(value) ? value : {};
}
