import { createHash } from 'node:crypto';
import { buildCsp } from '@uppercut-labs/security-headers';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escapes text for use in HTML content or a quoted attribute. Manifest strings are always text, never markup. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ENTITIES[char]!);
}

/** Percent-encodes each segment of a checked relative path for use in `src` or `href`. */
export function encodePath(value: string): string {
  return value.split('/').map(encodeURIComponent).join('/');
}

/** `1048576` becomes `1 MB`; text is returned as given. */
export function formatSize(size: number | string): string {
  if (typeof size === 'string') return size;
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = size;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${size} ${size === 1 ? 'byte' : 'bytes'}`;
  return `${value >= 100 ? Math.round(value) : Number(value.toFixed(1))} ${units[unit]}`;
}

/** Fallback text for a `<time>` element before the page script shows it in the viewer's own time zone. */
export function formatTimeFallback(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export const BASE_CSS = `
:root{color-scheme:light dark;--bg:#f5f5f2;--surface:#ffffff;--surface-2:#ecece8;--text:#1b1b19;--muted:#585853;--border:#d3d3cc;--accent:#1d5bd0;--accent-text:#ffffff;--ok:#1c7a3d;--ok-bg:#e2f3e7;--warn:#8a5200;--warn-bg:#fbeedb;--danger:#b3261e;--danger-bg:#fbe4e2;--focus:#1d5bd0;--radius:12px}
@media (prefers-color-scheme:dark){:root{--bg:#121211;--surface:#1c1c1a;--surface-2:#282826;--text:#ededeb;--muted:#a9a9a2;--border:#3d3d39;--accent:#86adff;--accent-text:#0a1430;--ok:#74d394;--ok-bg:#15301e;--warn:#f2bb63;--warn-bg:#33250e;--danger:#ff8e85;--danger-bg:#3b1714;--focus:#a3c1ff}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:17px/1.5 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;overflow-wrap:anywhere}
main{max-width:1180px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:1.75rem;line-height:1.2;margin:0 0 8px}
h2{font-size:1.3rem;line-height:1.3;margin:32px 0 12px}
h3{font-size:1.15rem;line-height:1.3;margin:0}
h4{font-size:1rem;margin:16px 0 6px}
p{margin:0 0 8px}
a{color:var(--accent);text-underline-offset:2px}
.lead{color:var(--muted);max-width:70ch}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:16px;min-width:0}
.grid{display:grid;gap:16px;grid-template-columns:minmax(0,1fr);align-items:start}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
footer{color:var(--muted);margin-top:32px;font-size:.95rem}
[hidden]{display:none!important}
@media (min-width:900px){main{padding:32px 24px 48px}.grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

/** A script that shows every `<time datetime>` in the viewer's own time zone. */
export const TIME_SCRIPT = `function showTimes(root){for(const el of root.querySelectorAll('time[datetime]')){const d=new Date(el.getAttribute('datetime'));if(!isNaN(d))el.textContent=d.toLocaleString([], {dateStyle:'medium',timeStyle:'short'});}}`;

function hash(text: string): string {
  return `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;
}

/**
 * A whole HTML document. The style and script are inline, and a Content-Security-Policy allows exactly
 * them, same-origin media and requests, and nothing from any other origin.
 */
export function htmlDocument(options: { title: string; css: string; script: string; body: string }): string {
  const csp = buildCsp({
    'default-src': "'none'",
    'script-src': hash(options.script),
    'style-src': hash(options.css),
    'img-src': ["'self'", 'data:'],
    'media-src': "'self'",
    'connect-src': "'self'",
    'base-uri': "'none'",
    'form-action': "'none'",
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<link rel="icon" href="data:,">
<title>${escapeHtml(options.title)}</title>
<style>${options.css}</style>
</head>
<body>
${options.body}
<script>${options.script}</script>
</body>
</html>
`;
}
