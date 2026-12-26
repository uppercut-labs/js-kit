// The token table in Postgres, SQLite or Cloudflare D1. sql/ holds the two CREATE TABLE statements.

import type { ApiTokenStore } from "./api-tokens.js";
import { parseTime, type ApiToken } from "./token-record.js";

export type SqlParameter = string | null;
export type SqlRow = Readonly<Record<string, unknown>>;
/** Runs one statement with numbered parameters and answers its rows. */
export type SqlQuery = (statement: string, parameters: readonly SqlParameter[]) => Promise<readonly SqlRow[]>;
export type SqlDialect = "postgres" | "sqlite";

export type SqlTokenStoreOptions = {
  readonly dialect: SqlDialect;
  readonly query: SqlQuery;
  /** `api_tokens` unless you renamed it. A schema may come first, as in `auth.api_tokens`. */
  readonly table?: string;
};

type Syntax = {
  /** The parameter with this number, from 1. */
  readonly parameter: (position: number, type: "json" | "text" | "time") => string;
  /** A time column as ISO text, whatever the driver would have made of it. */
  readonly timeText: (column: string) => string;
};

const POSTGRES: Syntax = {
  parameter: (position: number, type: "json" | "text" | "time"): string =>
    `$${position}::${{ json: "jsonb", text: "text", time: "timestamptz" }[type]}`,
  timeText: (column: string): string =>
    `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${column}`,
};
const SQLITE: Syntax = {
  parameter: (position: number): string => `?${position}`,
  timeText: (column: string): string => column,
};

function readText(row: SqlRow, column: string): string {
  const value: unknown = row[column];
  if (typeof value !== "string") {
    throw new Error(`${column} does not hold text`);
  }
  return value;
}

function readOptionalText(row: SqlRow, column: string): string | null {
  return row[column] === null ? null : readText(row, column);
}

function readOptionalTime(row: SqlRow, column: string): Date | null {
  const text: string | null = readOptionalText(row, column);
  return text === null ? null : parseTime(text, column);
}

function readScopes(row: SqlRow): readonly string[] {
  const scopes: unknown = JSON.parse(readText(row, "scopes"));
  if (!Array.isArray(scopes) || !scopes.every((scope: unknown): scope is string => typeof scope === "string")) {
    throw new Error("scopes does not hold a list of text");
  }
  return scopes;
}

function readToken(row: SqlRow): ApiToken {
  return {
    id: readText(row, "id"),
    ownerId: readText(row, "owner_id"),
    name: readText(row, "name"),
    kind: readOptionalText(row, "kind"),
    scopes: readScopes(row),
    hint: readText(row, "hint"),
    createdAt: parseTime(readText(row, "created_at"), "created_at"),
    expiresAt: readOptionalTime(row, "expires_at"),
    revokedAt: readOptionalTime(row, "revoked_at"),
    lastUsedAt: readOptionalTime(row, "last_used_at"),
  };
}

function isoText(time: Date | null): string | null {
  return time === null ? null : time.toISOString();
}

export function createSqlTokenStore(options: SqlTokenStoreOptions): ApiTokenStore {
  const table: string = options.table ?? "api_tokens";
  // The name becomes part of the statement, where a parameter cannot stand.
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/.test(table)) {
    throw new Error("table must be a plain small-letter name, with a schema before it at most");
  }
  const { query }: SqlTokenStoreOptions = options;
  const { parameter, timeText }: Syntax = options.dialect === "postgres" ? POSTGRES : SQLITE;
  const columns: string = [
    "id",
    "owner_id",
    "name",
    "kind",
    "CAST(scopes AS text) AS scopes",
    "hint",
    ...["created_at", "expires_at", "revoked_at", "last_used_at"].map(timeText),
  ].join(", ");

  return {
    async insert(token: ApiToken, digest: string): Promise<void> {
      await query(
        `INSERT INTO ${table}
           (id, owner_id, name, kind, token_digest, hint, scopes, created_at, expires_at)
         VALUES (${parameter(1, "text")}, ${parameter(2, "text")}, ${parameter(3, "text")}, ${parameter(4, "text")},
           ${parameter(5, "text")}, ${parameter(6, "text")}, ${parameter(7, "json")}, ${parameter(8, "time")},
           ${parameter(9, "time")})`,
        [
          token.id,
          token.ownerId,
          token.name,
          token.kind,
          digest,
          token.hint,
          JSON.stringify(token.scopes),
          isoText(token.createdAt),
          isoText(token.expiresAt),
        ],
      );
    },

    async findByDigest(digest: string): Promise<ApiToken | undefined> {
      const [row]: readonly SqlRow[] = await query(
        `SELECT ${columns} FROM ${table} WHERE token_digest = ${parameter(1, "text")}`,
        [digest],
      );
      return row === undefined ? undefined : readToken(row);
    },

    async findById(ownerId: string, id: string): Promise<ApiToken | undefined> {
      const [row]: readonly SqlRow[] = await query(
        `SELECT ${columns} FROM ${table} WHERE owner_id = ${parameter(1, "text")} AND id = ${parameter(2, "text")}`,
        [ownerId, id],
      );
      return row === undefined ? undefined : readToken(row);
    },

    async listByOwner(ownerId: string): Promise<readonly ApiToken[]> {
      const rows: readonly SqlRow[] = await query(
        `SELECT ${columns} FROM ${table} WHERE owner_id = ${parameter(1, "text")} ORDER BY ${table}.created_at DESC, id`,
        [ownerId],
      );
      return rows.map(readToken);
    },

    async revoke(ownerId: string, id: string, at: Date): Promise<boolean> {
      const rows: readonly SqlRow[] = await query(
        `UPDATE ${table} SET revoked_at = ${parameter(3, "time")}
         WHERE owner_id = ${parameter(1, "text")} AND id = ${parameter(2, "text")} AND revoked_at IS NULL
         RETURNING id`,
        [ownerId, id, isoText(at)],
      );
      return rows.length > 0;
    },

    async recordUse(id: string, at: Date): Promise<void> {
      // Two requests at once can finish in either order; the later time stays.
      await query(
        `UPDATE ${table} SET last_used_at = ${parameter(2, "time")}
         WHERE id = ${parameter(1, "text")} AND (last_used_at IS NULL OR last_used_at < ${parameter(2, "time")})`,
        [id, isoText(at)],
      );
    },
  };
}
