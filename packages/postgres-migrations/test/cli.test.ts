import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

function run(...args: readonly string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [join(import.meta.dirname, "../dist/cli.js"), ...args], { encoding: "utf8" });
}

it("shows its usage when asked, and only then calls that a success", (): void => {
  const asked: SpawnSyncReturns<string> = run("--help");
  expect([asked.status, asked.stderr]).toEqual([0, ""]);
  expect(asked.stdout).toContain("usage: postgres-migrations up");
  const wrong: SpawnSyncReturns<string> = run("sideways");
  expect([wrong.status, wrong.stdout]).toEqual([2, ""]);
  expect(wrong.stderr).toContain("Say up, status or baseline");
});
