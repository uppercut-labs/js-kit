import { BASE_CSS, TIME_SCRIPT, escapeHtml as e, formatTimeFallback, htmlDocument } from './html.js';
import { isWebUrl } from './manifest.js';

/** One page in the index. Other fields in the input are ignored. */
export interface IndexEntry {
  id: string;
  title: string;
  /** Where the page is published: an `http` or `https` URL. */
  url: string;
  /** The machine that serves the page. */
  host?: string;
  /** ISO 8601 date and time. */
  created?: string;
  /** ISO 8601 date and time. */
  updated?: string;
  status?: string;
  archived?: boolean;
}

export interface RenderIndexOptions {
  /** Page heading and title. Default `Review pages`. */
  title?: string;
}

export type IndexResult = { ok: true; pages: IndexEntry[] } | { ok: false; problems: string[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}/.test(value) && !Number.isNaN(Date.parse(value));
}

/** Checks a list of index entries and keeps only the fields the index uses. */
export function validateIndex(value: unknown): IndexResult {
  if (!Array.isArray(value)) return { ok: false, problems: ['pages: must be a list'] };
  const problems: string[] = [];
  const pages: IndexEntry[] = [];
  const seen = new Set<string>();
  value.forEach((entry, index) => {
    const at = `pages[${index}]`;
    if (!isObject(entry)) return problems.push(`${at}: must be an object`);
    const before = problems.length;
    for (const key of ['id', 'title', 'url'] as const) {
      if (typeof entry[key] !== 'string' || (entry[key] as string).trim() === '') problems.push(`${at}.${key}: required text`);
    }
    if (typeof entry.id === 'string') {
      if (seen.has(entry.id)) problems.push(`${at}.id: duplicate id "${entry.id}"`);
      seen.add(entry.id);
    }
    if (typeof entry.url === 'string' && entry.url !== '' && !isWebUrl(entry.url)) problems.push(`${at}.url: must be an http or https URL`);
    for (const key of ['host', 'status'] as const) {
      if (entry[key] !== undefined && typeof entry[key] !== 'string') problems.push(`${at}.${key}: must be text`);
    }
    for (const key of ['created', 'updated'] as const) {
      const date = entry[key];
      if (date !== undefined && (typeof date !== 'string' || !isDate(date))) problems.push(`${at}.${key}: must be an ISO 8601 date`);
    }
    if (entry.archived !== undefined && typeof entry.archived !== 'boolean') problems.push(`${at}.archived: must be true or false`);
    if (problems.length > before) return;
    const page: IndexEntry = { id: entry.id as string, title: entry.title as string, url: entry.url as string };
    for (const key of ['host', 'created', 'updated', 'status'] as const) if (typeof entry[key] === 'string') page[key] = entry[key] as string;
    if (entry.archived === true) page.archived = true;
    pages.push(page);
  });
  return problems.length > 0 ? { ok: false, problems } : { ok: true, pages };
}

function newest(page: IndexEntry): number {
  const time = Date.parse(page.updated ?? page.created ?? '');
  return Number.isNaN(time) ? -Infinity : time;
}

/** Open pages first, then archived ones; within each, the most recently updated (or created) first. */
export function sortIndex(pages: readonly IndexEntry[]): { open: IndexEntry[]; archived: IndexEntry[] } {
  const order = (a: IndexEntry, b: IndexEntry) => newest(b) - newest(a) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id);
  return {
    open: pages.filter((page) => !page.archived).sort(order),
    archived: pages.filter((page) => page.archived).sort(order),
  };
}

const INDEX_CSS = `${BASE_CSS}
.pages{list-style:none;padding:0;margin:0;display:grid;gap:12px}
.pages a{display:block;font-weight:600;font-size:1.1rem;min-height:44px;padding:4px 0}
.meta{color:var(--muted);font-size:.95rem;margin:0}
.meta span+span::before{content:" · "}
.empty{color:var(--muted)}
`;

function renderEntry(page: IndexEntry): string {
  const meta: string[] = [];
  if (page.status) meta.push(`<span>${e(page.status)}</span>`);
  if (page.host) meta.push(`<span>${e(page.host)}</span>`);
  const stamp = page.updated ?? page.created;
  if (stamp) meta.push(`<span>${page.updated ? 'Updated' : 'Created'} <time datetime="${e(stamp)}">${e(formatTimeFallback(stamp))}</time></span>`);
  return `<li class="card"><a href="${e(new URL(page.url).href)}">${e(page.title)}</a>${meta.length > 0 ? `<p class="meta">${meta.join('')}</p>` : ''}</li>`;
}

function renderList(pages: IndexEntry[], none: string): string {
  return pages.length === 0 ? `<p class="empty">${none}</p>` : `<ul class="pages">\n${pages.map(renderEntry).join('\n')}\n</ul>`;
}

/** Renders the index of review pages: open pages, newest first, then archived pages in their own section. */
export function renderIndex(input: unknown, options: RenderIndexOptions = {}): string {
  const checked = validateIndex(input);
  if (!checked.ok) throw new Error(`The page list is not valid:\n${checked.problems.map((problem) => `- ${problem}`).join('\n')}`);
  const title = options.title ?? 'Review pages';
  const { open, archived } = sortIndex(checked.pages);
  const body = `<main>
<h1>${e(title)}</h1>
<section aria-labelledby="open-heading">
<h2 id="open-heading">Open</h2>
${renderList(open, 'No open review pages.')}
</section>
${
  archived.length > 0
    ? `<section aria-labelledby="archived-heading">
<h2 id="archived-heading">Archived</h2>
${renderList(archived, '')}
</section>`
    : ''
}
</main>`;
  return htmlDocument({ title, css: INDEX_CSS, script: `${TIME_SCRIPT}showTimes(document);`, body });
}
