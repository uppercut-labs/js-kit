import { existsSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Finding } from "./audit.js";
import type { Consumer } from "./consumer.js";
import type { PackageExport } from "./exports.js";
import { failureText, runCommand, type RunResult, withoutFolder } from "./run.js";

const COMPILE_TIMEOUT_MS: number = 5 * 60_000;

/** The TypeScript the package's own project uses. */
export function findTypescript(folder: string): string | undefined {
  try {
    return join(dirname(createRequire(resolve(folder, "package.json")).resolve("typescript/package.json")), "bin/tsc");
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "MODULE_NOT_FOUND") return undefined;
    throw error;
  }
}

function hasRequire(entry: PackageExport): boolean {
  return entry.targets.some(({ conditions }: PackageExport["targets"][number]): boolean => conditions.includes("require"));
}

type CheckedFile = {
  readonly name: string;
  readonly specifier: string;
  readonly source: string;
};

function checkedFiles(name: string, exports: readonly PackageExport[]): readonly CheckedFile[] {
  return exports.flatMap((entry: PackageExport, index: number): readonly CheckedFile[] => {
    const specifier: string = name + entry.subpath.slice(1);
    const quoted: string = JSON.stringify(specifier);
    const source: string = `export type Every = typeof import(${quoted});\n`;
    const imported: CheckedFile = { name: `check-${index}.mts`, specifier, source };
    const required: CheckedFile = { name: `check-${index}.cts`, specifier, source };
    return hasRequire(entry) ? [imported, required] : [imported];
  });
}

/**
 * Type-checks an import of every export the way a strict project would, reading the package's own declarations too: with
 * the usual `skipLibCheck`, a declaration that imports a file nobody packed turns into `any` without a word. Errors inside
 * other packages are not this package's and are left out.
 */
export async function typeFindings(
  compiler: string,
  name: string,
  exports: readonly PackageExport[],
  { folder, packageFolder, env }: Consumer,
): Promise<readonly Finding[]> {
  const files: readonly CheckedFile[] = checkedFiles(name, exports);
  for (const file of files) writeFileSync(join(folder, file.name), file.source);
  const hasNodeTypes: boolean = existsSync(join(folder, "node_modules/@types/node"));
  const compilerOptions: Readonly<Record<string, unknown>> = {
    strict: true,
    module: "NodeNext",
    moduleResolution: "NodeNext",
    target: "ES2022",
    lib: ["ESNext", "DOM", "DOM.Iterable"],
    types: hasNodeTypes ? ["node"] : [],
    skipLibCheck: false,
    noEmit: true,
  };
  const names: readonly string[] = files.map((file: CheckedFile): string => file.name);
  writeFileSync(join(folder, "tsconfig.json"), JSON.stringify({ compilerOptions, files: names }));
  const run: RunResult = await runCommand(process.execPath, [compiler, "-p", "tsconfig.json", "--pretty", "false"], {
    cwd: folder,
    env,
    timeoutMs: COMPILE_TIMEOUT_MS,
  });
  if (run.code === 0) return [];
  const installed: string = relative(folder, packageFolder).split(sep).join("/");
  const findings: readonly Finding[] = [...withoutFolder(run.stdout, folder).matchAll(/^(\S.*?)\((\d+),\d+\): error (TS\d+: .*)$/gm)].flatMap(
    ([, path = "", line, message = ""]: RegExpExecArray): readonly Finding[] => {
      const hint: string =
        !hasNodeTypes && /'node:|'Buffer'|'node'|@types\/node/.test(message)
          ? " It needs Node's types: make @types/node a dependency, or pass --with @types/node if users bring their own."
          : "";
      const checked: CheckedFile | undefined = files.find((file: CheckedFile): boolean => file.name === path);
      if (checked !== undefined) {
        const untyped: string = message.startsWith("TS7016") ? " Ship declarations for it, or pass --no-types." : "";
        return [{ check: "types", subject: checked.specifier, message: message + hint + untyped }];
      }
      const own: string | undefined = path.startsWith(`${installed}/`) ? path.slice(installed.length + 1) : undefined;
      return own === undefined || own.startsWith("node_modules/") ? [] : [{ check: "types", subject: `${own}:${line}`, message: message + hint }];
    },
  );
  const hasFileErrors: boolean = /^\S.*?\(\d+,\d+\): error TS/m.test(run.stdout);
  if (!hasFileErrors) throw new Error(`TypeScript could not check the package: ${failureText(run, COMPILE_TIMEOUT_MS)}`);
  return findings;
}
