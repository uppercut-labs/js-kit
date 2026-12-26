import { execFileSync } from "node:child_process";

/** What a build writes into its output so that anyone can ask the live site which build it serves. */
export type DeployStamp = {
  readonly commit: string;
  readonly branch: string | null;
  /** The host's id for the build, or `local`. */
  readonly build: string;
  /** Built from a checkout with changes that no commit has. Only a local build can say so. */
  readonly dirty?: true;
};

export type Environment = Readonly<Record<string, string | undefined>>;

/** What each build host calls the commit, the branch and the build. */
type HostVariables = {
  readonly commit: string;
  readonly branch: string;
  readonly build: string;
};

const HOSTS: readonly HostVariables[] = [
  { commit: "WORKERS_CI_COMMIT_SHA", branch: "WORKERS_CI_BRANCH", build: "WORKERS_CI_BUILD_UUID" },
  { commit: "CF_PAGES_COMMIT_SHA", branch: "CF_PAGES_BRANCH", build: "CF_PAGES_URL" },
  { commit: "VERCEL_GIT_COMMIT_SHA", branch: "VERCEL_GIT_COMMIT_REF", build: "VERCEL_DEPLOYMENT_ID" },
  { commit: "GITHUB_SHA", branch: "GITHUB_REF_NAME", build: "GITHUB_RUN_ID" },
];

function git(folder: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd: folder, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function headCommit(folder: string): string {
  return git(folder, ["rev-parse", "HEAD"]);
}

/** The stamp for a build on Workers Builds, Cloudflare Pages, Vercel or GitHub Actions, or else for the checkout. */
export function deployStamp(environment: Environment, folder: string): DeployStamp {
  const host: HostVariables | undefined = HOSTS.find(({ commit }: HostVariables): boolean => (environment[commit] ?? "") !== "");
  const commit: string = (host === undefined ? headCommit(folder) : (environment[host.commit] ?? "")).trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${host?.commit ?? "git rev-parse HEAD"} gave "${commit}", not a full commit`);
  if (host !== undefined) return { commit, branch: environment[host.branch] || null, build: environment[host.build] || "unnamed" };
  const branch: string = git(folder, ["branch", "--show-current"]);
  const isDirty: boolean = git(folder, ["status", "--porcelain"]) !== "";
  return { commit, branch: branch === "" ? null : branch, build: "local", ...(isDirty ? { dirty: true } : {}) };
}
