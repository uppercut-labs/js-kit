import { isObject, textField } from "./values.js";
import type { GitHubObject } from "./values.js";

/** What a token may do. Leave everything out for all the installation allows. */
export type TokenScope = {
  /** Repository names without their owner, at most 500. */
  readonly repositories?: readonly string[] | undefined;
  readonly repositoryIds?: readonly number[] | undefined;
  /** Such as `{ contents: "read" }`. GitHub always adds `metadata: "read"`. */
  readonly permissions?: { readonly [name: string]: "read" | "write" | "admin" } | undefined;
};

const LARGEST_SCOPE: number = 500;

export function checkScope(scope: TokenScope): void {
  const { repositories, repositoryIds }: TokenScope = scope;
  if (repositories !== undefined && repositoryIds !== undefined) throw new TypeError("Give repositories or repositoryIds, not both");
  const count: number | undefined = (repositories ?? repositoryIds)?.length;
  // GitHub reads an empty list as "every repository", which is never what an empty list was meant to say.
  if (count !== undefined && (count === 0 || count > LARGEST_SCOPE)) throw new TypeError("A token takes 1 to 500 repositories");
  if (scope.permissions !== undefined && Object.keys(scope.permissions).length === 0) throw new TypeError("permissions must not be empty");
}

export function scopeBody(scope: TokenScope): GitHubObject {
  return {
    ...(scope.repositories === undefined ? {} : { repositories: scope.repositories }),
    ...(scope.repositoryIds === undefined ? {} : { repository_ids: scope.repositoryIds }),
    ...(scope.permissions === undefined ? {} : { permissions: scope.permissions }),
  };
}

function hasSameMembers(wanted: readonly unknown[], granted: readonly unknown[]): boolean {
  const grantedSet: ReadonlySet<unknown> = new Set<unknown>(granted);
  return new Set<unknown>(wanted).size === grantedSet.size && wanted.every((member: unknown): boolean => grantedSet.has(member));
}

/** Whether GitHub granted what was asked for: no other repository, no other permission, no other level. */
export function isGrantAsAsked(scope: TokenScope, answer: GitHubObject): boolean {
  if (scope.permissions !== undefined) {
    const granted: unknown = answer["permissions"];
    if (!isObject(granted)) return false;
    const wanted: GitHubObject = { metadata: "read", ...scope.permissions };
    const levels = (permissions: GitHubObject): readonly string[] =>
      Object.entries(permissions).map(([name, level]: [string, unknown]): string => `${name}=${String(level)}`);
    if (!hasSameMembers(levels(wanted), levels({ metadata: "read", ...granted }))) return false;
  }
  const names: readonly string[] | undefined = scope.repositories?.map((name: string): string => name.toLowerCase());
  const wantedRepositories: readonly unknown[] | undefined = names ?? scope.repositoryIds;
  if (wantedRepositories === undefined) return true;
  const rows: unknown = answer["repositories"];
  if (answer["repository_selection"] !== "selected" || !Array.isArray(rows)) return false;
  const granted: readonly unknown[] = rows.map((row: unknown): unknown =>
    names === undefined ? isObject(row) && row["id"] : textField(row, "name")?.toLowerCase());
  return hasSameMembers(wantedRepositories, granted);
}
