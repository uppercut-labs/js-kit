import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { unzipSync } from "fflate";
import type { Unzipped } from "fflate";
import { DarkReaderError } from "./error.js";

/** A release of the extension, with the SHA-256 of its `darkreader-chrome-mv3.zip`. */
export type DarkReaderRelease = {
  readonly version: string;
  readonly sha256: string;
};

export const PINNED_RELEASE: DarkReaderRelease = {
  version: "4.9.133",
  sha256: "a5a1a9c78d377fafd8c9190ce9d57b96f89bc95d21f077888601e4c445b20ebf",
};

function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readIfThere(file: string): Promise<Uint8Array | null> {
  try {
    return await readFile(file);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

/** The release's archive, from the cache when its checksum still fits and from GitHub otherwise. */
export async function fetchRelease(release: DarkReaderRelease, cacheDir: string): Promise<Uint8Array> {
  const file: string = path.join(cacheDir, `darkreader-${release.version}-chrome-mv3.zip`);
  const kept: Uint8Array | null = await readIfThere(file);
  if (kept !== null && sha256Of(kept) === release.sha256) return kept;

  const url: string = `https://github.com/darkreader/darkreader/releases/download/v${release.version}/darkreader-chrome-mv3.zip`;
  const response: Response = await fetch(url).catch((error: unknown): never => {
    throw new DarkReaderError(`${url} could not be reached; the first run needs the network`, { cause: error });
  });
  if (!response.ok) throw new DarkReaderError(`${url} answered ${response.status}`);
  const bytes: Uint8Array = new Uint8Array(await response.arrayBuffer());
  const found: string = sha256Of(bytes);
  if (found !== release.sha256) throw new DarkReaderError(`Dark Reader ${release.version} has the checksum ${found}, not ${release.sha256}, so it was not used`);

  await mkdir(cacheDir, { recursive: true });
  const half: string = `${file}.${process.pid}.tmp`;
  await writeFile(half, bytes);
  await rename(half, file);
  return bytes;
}

/** Unpacks in this process, so it needs neither unzip nor PowerShell. */
export async function unpack(archive: Uint8Array, folder: string): Promise<void> {
  const files: Unzipped = unzipSync(archive);
  for (const [name, bytes] of Object.entries(files)) {
    if (name.endsWith("/")) continue;
    const target: string = path.resolve(folder, name);
    if (!target.startsWith(path.resolve(folder) + path.sep)) throw new DarkReaderError(`the archive holds a file outside its folder: ${name}`);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
}

/** Reads the version of an unpacked extension, and refuses anything that is not Dark Reader. */
export async function readExtensionVersion(folder: string): Promise<string> {
  const source: Uint8Array | null = await readIfThere(path.join(folder, "manifest.json"));
  if (source === null) throw new DarkReaderError(`there is no manifest.json in ${folder}: give the unpacked extension's folder`);
  const manifest: unknown = JSON.parse(Buffer.from(source).toString("utf8"));
  if (typeof manifest !== "object" || manifest === null || !("name" in manifest) || !("version" in manifest) || typeof manifest.version !== "string") {
    throw new DarkReaderError(`${folder} does not hold a browser extension`);
  }
  if (manifest.name !== "Dark Reader") throw new DarkReaderError(`${folder} holds "${String(manifest.name)}", not Dark Reader`);
  return manifest.version;
}
