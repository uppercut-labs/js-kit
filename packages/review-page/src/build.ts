import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './answers.js';
import { renderIndex } from './index-page.js';
import type { RenderIndexOptions } from './index-page.js';
import type { Manifest } from './manifest.js';
import { parseManifest } from './manifest.js';
import { renderPage } from './page.js';
import { MANIFEST_FILE } from './server.js';

export interface BuildPageOptions {
  /** A manifest object, or the path of a manifest file. */
  manifest: Manifest | string;
  /** The page folder. Manifest paths are relative to it. */
  out: string;
}

export interface BuildResult {
  /** The written HTML file. */
  file: string;
  /** Files the manifest names that are not in the page folder yet. */
  warnings: string[];
}

async function readJsonFile(file: string): Promise<unknown> {
  const text = await readFile(file, 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${(error as Error).message}`);
  }
}

function mediaPaths(manifest: Manifest): string[] {
  const paths: string[] = [];
  for (const question of manifest.questions ?? []) {
    for (const media of question.media ?? []) {
      paths.push(media.src);
      if (media.poster) paths.push(media.poster);
    }
  }
  for (const item of manifest.items ?? []) {
    if (item.src) paths.push(item.src);
    if (item.poster) paths.push(item.poster);
    for (const download of item.downloads ?? []) paths.push(download.src);
  }
  return [...new Set(paths)];
}

/**
 * Writes `<out>/index.html` and `<out>/review.json` (the checked manifest the server reads). Sizes of files
 * named by `file` items and downloads are read from disk when the manifest leaves them out. Missing media is
 * reported in `warnings`, not as an error, so a page can be built before its files are copied in.
 */
export async function buildPage(options: BuildPageOptions): Promise<BuildResult> {
  const out = path.resolve(options.out);
  const raw = typeof options.manifest === 'string' ? await readJsonFile(options.manifest) : options.manifest;
  const manifest = parseManifest(raw);
  await mkdir(out, { recursive: true });
  const sizes: Record<string, number> = {};
  const warnings: string[] = [];
  for (const media of mediaPaths(manifest)) {
    try {
      const info = await stat(path.join(out, ...media.split('/')));
      if (info.isFile()) sizes[media] = info.size;
      else warnings.push(`${media} is not a file in ${out}`);
    } catch {
      warnings.push(`${media} is not in ${out} yet`);
    }
  }
  const file = path.join(out, 'index.html');
  await writeFileAtomic(file, renderPage(manifest, { sizes }));
  await writeFileAtomic(path.join(out, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  return { file, warnings };
}

export interface BuildIndexOptions extends RenderIndexOptions {
  /**
   * The pages: a list of entries, a path to a JSON file holding a list (or `{ "title", "pages": [...] }`),
   * or a folder whose `*.json` files each hold one entry.
   */
  pages: unknown[] | string;
  /** Folder for `index.html`. */
  out: string;
}

async function loadPages(source: string): Promise<{ pages: unknown[]; title?: string }> {
  const info = await stat(source);
  if (info.isDirectory()) {
    const names = (await readdir(source)).filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort();
    return { pages: await Promise.all(names.map((name) => readJsonFile(path.join(source, name)))) };
  }
  const value = await readJsonFile(source);
  if (Array.isArray(value)) return { pages: value };
  if (typeof value === 'object' && value !== null && Array.isArray((value as { pages?: unknown }).pages)) {
    const { pages, title } = value as { pages: unknown[]; title?: unknown };
    return { pages, title: typeof title === 'string' ? title : undefined };
  }
  throw new Error(`${source} must hold a list of pages or { "pages": [...] }`);
}

/** Writes `<out>/index.html` listing the pages. */
export async function buildIndex(options: BuildIndexOptions): Promise<{ file: string; count: number }> {
  const loaded = typeof options.pages === 'string' ? await loadPages(options.pages) : { pages: options.pages };
  const out = path.resolve(options.out);
  await mkdir(out, { recursive: true });
  const file = path.join(out, 'index.html');
  await writeFileAtomic(file, renderIndex(loaded.pages, { title: options.title ?? loaded.title }));
  return { file, count: loaded.pages.length };
}


