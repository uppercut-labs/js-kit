import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateServiceWorker } from "@uppercut-labs/app-shell-service-worker";

/** The two builds the tests publish, in a folder of their own. */
export type BuiltApp = {
  readonly a: string;
  readonly b: string;
  readonly folder: string;
  readonly remove: () => Promise<void>;
};

const PAGE: string = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Trips</title></head><body>
<h1>Trips</h1><p id="version"></p><p id="weather"></p><button id="update" hidden>Reload now</button>
<script src="/app.js"></script>
<script>
let isUpdating = false;
navigator.serviceWorker.register("/sw.js").then((registration) => {
  const offer = () => {
    if (!registration.waiting) return;
    const button = document.querySelector("#update");
    button.hidden = false;
    button.onclick = () => { isUpdating = true; registration.waiting.postMessage({ type: "SKIP_WAITING" }); };
  };
  offer();
  registration.addEventListener("updatefound", () => registration.installing.addEventListener("statechange", offer));
});
navigator.serviceWorker.addEventListener("controllerchange", () => { if (isUpdating) location.reload(); });
</script></body></html>`;

async function writeBuild(folder: string, version: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "index.html"), PAGE);
  await writeFile(path.join(folder, "app.js"), `document.querySelector("#version").textContent = "Version ${version}";\n`);
  await writeFile(path.join(folder, "sw.js"), generateServiceWorker({ cacheName: "trips", version, precache: ["/", "/app.js"], bypassPrefixes: ["/api/"], skipWaiting: "message" }));
}

export async function buildApp(): Promise<BuiltApp> {
  const folder: string = await mkdtemp(path.join(tmpdir(), "pwa-lifecycle-"));
  const a: string = path.join(folder, "a");
  const b: string = path.join(folder, "b");
  await writeBuild(a, "a");
  await writeBuild(b, "b");
  return { a, b, folder, remove: async (): Promise<void> => rm(folder, { recursive: true, force: true }) };
}
