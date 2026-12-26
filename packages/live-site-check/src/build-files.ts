import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";

/** Files that tell a host how to serve the rest, and the not-found page, which is served under every other address. */
const HOST_FILES: ReadonlySet<string> = new Set(["_headers", "_redirects", "_routes.json", "_worker.js", ".assetsignore", "404.html"]);

/** Every file of a build that a visitor can ask for, by its path in the folder with forward slashes. */
export function servedFiles(folder: string, below: string = ""): readonly string[] {
  return readdirSync(join(folder, below), { withFileTypes: true })
    .flatMap((entry: Dirent): readonly string[] => {
      const path: string = below === "" ? entry.name : `${below}/${entry.name}`;
      if (HOST_FILES.has(path)) return [];
      return entry.isDirectory() ? servedFiles(folder, path) : entry.isFile() ? [path] : [];
    })
    .sort();
}

/** The address a static host serves a file under: a page loses its `.html`, and a folder's index.html is the folder. */
export function addressOfFile(file: string): string {
  const path: string = `/${file.split("/").map(encodeURIComponent).join("/")}`;
  if (path.endsWith("/index.html")) return path.slice(0, -"index.html".length);
  return path.replace(/\.html$/, "");
}
