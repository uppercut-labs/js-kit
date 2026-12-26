import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { type JsonObject, parseJsonObject, stringField } from "./json.js";
import { runNpm } from "./run.js";

export type PackedFile = {
  /** From the package's root, with forward slashes. */
  readonly path: string;
  readonly data: Uint8Array;
};

export type PackedPackage = {
  /** The tarball. */
  readonly file: string;
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
  readonly files: readonly PackedFile[];
};

const BLOCK: number = 512;
const PACK_TIMEOUT_MS: number = 10 * 60_000;

function textAt(header: Buffer, start: number, length: number): string {
  const bytes: Buffer = header.subarray(start, start + length);
  const end: number = bytes.indexOf(0);
  return bytes.subarray(0, end === -1 ? length : end).toString("utf8");
}

/** The regular files in a tarball as npm writes it: ustar, with a pax header before a path too long for it. */
export function readTarball(gzipped: Uint8Array): readonly PackedFile[] {
  const tar: Buffer = gunzipSync(gzipped);
  let files: PackedFile[] = [];
  let longPath: string | undefined;
  let offset: number = 0;
  while (offset + BLOCK <= tar.length) {
    const header: Buffer = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte: number): boolean => byte === 0)) break;
    const size: number = Number.parseInt(textAt(header, 124, 12).trim() || "0", 8);
    const data: Buffer = tar.subarray(offset + BLOCK, offset + BLOCK + size);
    if (!Number.isSafeInteger(size) || data.length !== size) throw new Error("The tarball is damaged: an entry runs past its end");
    offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    const type: string = String.fromCharCode(header[156] ?? 0);
    if (type === "x") {
      longPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString("utf8"))?.[1];
      continue;
    }
    if (type === "g") continue;
    const prefix: string = textAt(header, 345, 155);
    const name: string = textAt(header, 0, 100);
    const path: string = longPath ?? (prefix === "" ? name : `${prefix}/${name}`);
    longPath = undefined;
    // npm puts every file under one folder, `package`, and removes the first folder whatever its name.
    if (type === "0" || type === "\0") files.push({ path: path.replace(/^[^/]+\//, ""), data });
  }
  return files;
}

export function manifestOf(files: readonly PackedFile[]): JsonObject {
  const manifest: PackedFile | undefined = files.find(({ path }: PackedFile): boolean => path === "package.json");
  if (manifest === undefined) throw new Error("The tarball holds no package.json");
  return parseJsonObject(new TextDecoder().decode(manifest.data), "package.json");
}

export function openTarball(file: string): PackedPackage {
  const bytes: Buffer = readFileSync(file);
  const files: readonly PackedFile[] = readTarball(bytes);
  const manifest: JsonObject = manifestOf(files);
  const name: string | undefined = stringField(manifest, "name");
  const version: string | undefined = stringField(manifest, "version");
  if (name === undefined || version === undefined) throw new Error(`${file}: package.json has no name or no version`);
  return { file: resolve(file), name, version, sha256: createHash("sha256").update(bytes).digest("hex"), files };
}

/**
 * Packs a package folder into `destination`, running its prepack script as a publish would. The tarball is found on disk,
 * not in what npm prints: `npm pack --json` prints a list up to npm 11 and an object from npm 12, after whatever prepack
 * printed.
 */
export async function packPackage(folder: string, destination: string, options: { readonly ignoreScripts?: boolean } = {}): Promise<PackedPackage> {
  const target: string = resolve(destination);
  const fresh: string = mkdtempSync(join(target, ".pack-"));
  try {
    const scripts: readonly string[] = options.ignoreScripts === true ? ["--ignore-scripts"] : [];
    await runNpm(["pack", "--pack-destination", fresh, ...scripts], resolve(folder), PACK_TIMEOUT_MS);
    const packed: readonly string[] = readdirSync(fresh).filter((name: string): boolean => name.endsWith(".tgz"));
    const tarball: string | undefined = packed[0];
    if (tarball === undefined || packed.length !== 1) throw new Error(`npm pack in ${folder} wrote ${packed.length} tarballs, not one`);
    const file: string = join(target, basename(tarball));
    renameSync(join(fresh, tarball), file);
    return openTarball(file);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
}
