export type EngineKind = "url" | "server" | "pglite";

/** A place that makes empty databases, and copies of one that is already filled. */
export interface Engine {
  readonly kind: EngineKind;
  /** Makes a database, as a copy of `template` when given, and answers its address. */
  create(name: string, template: string | undefined): Promise<string>;
  drop(name: string): Promise<void>;
  stop(): Promise<void>;
}
