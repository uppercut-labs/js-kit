import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { stepsFromFolder } from "../src/folder.js";
import { climbSchema, inspectSchema } from "../src/index.js";

let folder: string;
let file: string;

beforeEach((): void => {
  folder = mkdtempSync(join(tmpdir(), "ladder-"));
  file = join(folder, "app.sqlite");
});
afterEach((): void => rmSync(folder, { recursive: true }));

function hashOf(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function makeFile(sql: string): void {
  let database: DatabaseSync = new DatabaseSync(file);
  database.exec(sql);
  database.close();
}

type Climber = {
  readonly child: ChildProcess;
  readonly ended: Promise<string>;
};

function climber(action: string): Climber {
  let child: ChildProcess = spawn(process.execPath, [fileURLToPath(new URL("./climbing-process.ts", import.meta.url)), file, action], { stdio: ["ignore", "pipe", "pipe"] });
  let output: string = "";
  child.stdout?.on("data", (data: Buffer): void => {
    output += data.toString();
  });
  const ended: Promise<string> = new Promise<string>((resolve: (text: string) => void): unknown => child.on("close", (): void => resolve(output.trim())));
  return { child, ended };
}

async function reachStepTwo(started: Climber): Promise<void> {
  await new Promise<void>((resolve: () => void): unknown => started.child.stdout?.once("data", (): void => resolve()));
}

it("lets one of two processes climb an old file, and the other finds it done", async (): Promise<void> => {
  makeFile("create table notes (id integer primary key); pragma user_version = 1;");
  const first: Climber = climber("stay");
  await reachStepTwo(first);
  // The second one sees version 1 and then waits for the lock that the first one holds.
  const second: Climber = climber("climb");
  expect(await first.ended).toBe('in step 2\n{"from":1,"to":2}');
  expect(await second.ended).toBe('{"from":2,"to":2}');
  let database: DatabaseSync = new DatabaseSync(file);
  expect(database.prepare("select count(*) as n from notes").get()).toEqual({ n: 1 });
  database.close();
});

it("leaves the old file when the process is killed in a step, and climbs next time", async (): Promise<void> => {
  makeFile("create table notes (id integer primary key); pragma user_version = 1;");
  const stuck: Climber = climber("stop");
  await reachStepTwo(stuck);
  stuck.child.kill("SIGKILL");
  expect(await stuck.ended).toBe("in step 2");
  let database: DatabaseSync = new DatabaseSync(file);
  expect(database.prepare("pragma user_version").get()).toEqual({ user_version: 1 });
  expect(database.prepare("select name from sqlite_master").all()).toEqual([{ name: "notes" }]);
  database.close();
  expect(await climber("climb").ended).toBe('{"from":1,"to":2}');
});

it("does not change one byte of a file it refuses", (): void => {
  makeFile("create table invoices (id integer primary key); insert into invoices values (1);");
  const before: string = hashOf(file);
  let database: DatabaseSync = new DatabaseSync(file);
  expect((): unknown => climbSchema(database, { steps: ["create table notes (id integer)"] })).toThrow(/nothing shows that they are this app's/);
  database.close();
  expect(hashOf(file)).toBe(before);
});

it("inspects a file that is open for reading only", (): void => {
  makeFile("create table notes (id integer primary key); pragma user_version = 1;");
  let database: DatabaseSync = new DatabaseSync(file, { readOnly: true });
  expect(inspectSchema(database, { steps: ["select 1", "select 2"] })).toEqual({ kind: "behind", version: 1 });
  database.close();
});

it("refuses a step that is async or that ends the transaction", (): void => {
  let database: DatabaseSync = new DatabaseSync(":memory:");
  const asyncStep = async (): Promise<void> => {
    throw new Error("too late");
  };
  expect((): unknown => climbSchema(database, { steps: ["create table a (id integer)", asyncStep] })).toThrow(/step 2 failed: a step must not be async/);
  expect(inspectSchema(database, { steps: ["select 1"] })).toEqual({ kind: "fresh", version: 0 });
  expect((): unknown => climbSchema(database, { steps: ["create table a (id integer); commit;"] })).toThrow(/step 1 ended the transaction/);
});

it("refuses an application id that SQLite cannot keep", (): void => {
  let database: DatabaseSync = new DatabaseSync(":memory:");
  for (const applicationId of [0, -1, 1.5, 2 ** 31]) {
    expect((): unknown => climbSchema(database, { steps: ["select 1"], applicationId })).toThrow(/1 to 2147483647/);
  }
});

it("reads numbered files as steps and refuses a gap", (): void => {
  expect((): unknown => stepsFromFolder(folder)).toThrow(/no .sql files/);
  writeFileSync(join(folder, "0010_ten.sql"), "select 10");
  for (let number: number = 1; number <= 9; number += 1) writeFileSync(join(folder, `${String(number)}-step.sql`), `\uFEFFselect ${String(number)}`);
  expect(stepsFromFolder(pathToFileURL(`${folder}/`)).at(-1)).toBe("select 10");
  expect(stepsFromFolder(folder)[0]).toBe("select 1");
  rmSync(join(folder, "4-step.sql"));
  expect((): unknown => stepsFromFolder(folder)).toThrow(/5-step.sql is where step 4 should be/);
  writeFileSync(join(folder, "notes.sql"), "select 1");
  expect((): unknown => stepsFromFolder(folder)).toThrow(/should be/);
});
