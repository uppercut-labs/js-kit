import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export type FakeExtension = {
  readonly name: string;
  readonly folder: string;
};

/**
 * An extension that starts and answers like Dark Reader and changes no page: what a broken release, or one
 * without access to sites, looks like from outside.
 */
export async function writeFakeExtension({ name, folder }: FakeExtension): Promise<void> {
  await mkdir(path.join(folder, "ui/popup"), { recursive: true });
  await writeFile(path.join(folder, "manifest.json"), JSON.stringify({ manifest_version: 3, name, version: "0.0.1", background: { service_worker: "background.js" }, action: { default_popup: "ui/popup/index.html" } }));
  await writeFile(path.join(folder, "ui/popup/index.html"), "<!doctype html><title>Popup</title>");
  await writeFile(path.join(folder, "background.js"), `
let settings = { enabled: false, detectDarkTheme: true };
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.type === "ui-bg-change-settings") { settings = { ...settings, ...message.data }; reply({}); }
  if (message.type === "ui-bg-get-data") reply({ data: { settings } });
});`);
}
