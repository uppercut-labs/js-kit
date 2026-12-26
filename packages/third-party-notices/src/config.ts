import type { LicenceOverride, NoticeSection } from "./notices.js";

/** What `notices.config.mjs` or `notices.config.ts` exports under the name `notices`. */
export type NoticesConfig = {
  /** Where the file is committed, from the config file's folder. */
  readonly output: string;
  readonly title: string;
  readonly intro?: string;
  /** Finds what ships. Called once for each run, so it can build the app. */
  readonly sections: () => Promise<readonly NoticeSection[]> | readonly NoticeSection[];
  readonly overrides?: Readonly<Record<string, LicenceOverride>>;
};

/** Gives an editor the type of the config. It returns what it was given. */
export function defineNotices(config: NoticesConfig): NoticesConfig {
  return config;
}
