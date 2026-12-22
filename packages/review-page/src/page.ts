import { createHash } from 'node:crypto';
import { BASE_CSS, encodePath, escapeHtml as e, formatSize, htmlDocument } from './html.js';
import type { Item, Manifest, Question, QuestionMedia, Section } from './manifest.js';
import { OTHER_LABEL, OTHER_VALUE, hasComment, hasOtherChoice, parseManifest } from './manifest.js';

export interface RenderPageOptions {
  /** Sizes in bytes of files in the page folder by manifest path, used for `file` items and downloads without a size. */
  sizes?: Record<string, number>;
}

const PAGE_CSS = `${BASE_CSS}
.lead{white-space:pre-line}
.notice{padding:12px 16px;border-radius:10px;margin:16px 0;border:1px solid var(--border);background:var(--surface)}
.notice.archived{background:var(--warn-bg);border-color:var(--warn)}
.notice.error{background:var(--danger-bg);border-color:var(--danger)}
fieldset{border:0;margin:0;padding:0;min-width:0}
fieldset.card{border:1px solid var(--border);padding:16px}
legend{float:left;width:100%;padding:0;margin:0 0 10px;font-weight:600;font-size:1.05rem}
legend+*{clear:both}
.prompt{display:block;font-weight:600;font-size:1.05rem;margin:0 0 10px}
.choices label{display:flex;gap:12px;align-items:flex-start;min-height:44px;padding:10px 12px;border:1px solid var(--border);border-radius:10px;margin:0 0 8px;cursor:pointer;background:var(--surface)}
.choices label:has(input:checked){border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}
.choices input{width:22px;height:22px;margin:1px 0 0;flex:none;accent-color:var(--accent)}
.choices small{display:block;color:var(--muted);font-size:.9rem}
textarea{display:block;width:100%;min-height:96px;font:inherit;padding:10px 12px;border:1px solid var(--border);border-radius:10px;background:var(--surface);color:var(--text);resize:vertical}
textarea:disabled,input:disabled+span{opacity:.75}
button,.button{display:inline-flex;align-items:center;justify-content:center;gap:8px;font:inherit;font-weight:600;min-height:44px;min-width:44px;padding:10px 18px;border-radius:10px;border:1px solid var(--border);background:var(--surface);color:var(--text);cursor:pointer;text-decoration:none}
button:disabled{cursor:default;opacity:.6}
.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-text)}
.danger{background:var(--danger);border-color:var(--danger);color:var(--surface)}
.item h3{margin-bottom:4px}
.status{color:var(--muted);margin:0 0 12px}
.media{margin:12px 0}
video,.media img,.question-media img{display:block;width:100%;max-height:80vh;object-fit:contain;border-radius:8px;background:#000}
.media img,.question-media img{background:var(--surface-2)}
.question.wide{grid-column:1/-1}
.question-info{margin:0 0 14px}
.question-info>.section:first-child h4{margin-top:0}
.question-media{display:grid;gap:12px;grid-template-columns:minmax(0,1fr);margin:12px 0 0}
.question-media figure{margin:0;min-width:0}
.question-media figcaption{color:var(--muted);font-size:.92rem;margin-top:6px}
@media (min-width:720px){.question-media.pairs{grid-template-columns:repeat(2,minmax(0,1fr))}}
audio{display:block;width:100%}
.facts{list-style:none;padding:0;margin:12px 0 0;display:flex;flex-wrap:wrap;gap:6px}
.facts li{background:var(--surface-2);border-radius:999px;padding:2px 12px;font-size:.92rem}
.section-text{white-space:pre-wrap;margin:0 0 8px}
.table-wrap{overflow-x:auto;max-width:100%}
table{border-collapse:collapse;width:100%;font-size:.95rem}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--border);vertical-align:top}
.downloads{list-style:none;padding:0;margin:0}
.downloads li{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px}
.downloads a{display:inline-flex;align-items:center;min-height:44px}
.size,.host{color:var(--muted);font-size:.92rem}
.review-controls{margin-top:16px;padding-top:16px;border-top:1px solid var(--border)}
.verdict .options{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.verdict label{display:flex;align-items:center;justify-content:center;gap:10px;min-height:48px;padding:8px 10px;border:1px solid var(--border);border-radius:10px;cursor:pointer;font-weight:600;text-align:center}
.verdict input{width:22px;height:22px;margin:0;flex:none;accent-color:var(--accent)}
.verdict label:has(input[value=approved]:checked){border-color:var(--ok);background:var(--ok-bg);color:var(--ok)}
.verdict label:has(input[value=changes]:checked){border-color:var(--warn);background:var(--warn-bg);color:var(--warn)}
.note-label{display:block;font-weight:600;margin:14px 0 6px}
.qnum{display:block;color:var(--accent);font-weight:700}
.other-box{margin:0 0 8px 34px}
.other-box label{display:block;font-weight:600;margin:0 0 6px}
.comment{margin-top:6px}
.comment .note-label{font-weight:600}
.comment-hint{color:var(--muted);font-weight:400}
.verdict-clear{margin-top:8px;font-weight:500}
.verdict:not(:has(input:checked)) .verdict-clear{display:none}
.empty{color:var(--muted)}
.archive-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.bar{position:sticky;bottom:0;z-index:2;background:var(--surface);border-top:1px solid var(--border);padding:12px 16px calc(12px + env(safe-area-inset-bottom))}
.bar-inner{max-width:1132px;margin:0 auto}
.bar-row{display:flex;gap:12px;align-items:center;justify-content:space-between}
.bar-row p{margin:0;color:var(--muted);font-size:.95rem}
.bar .primary{flex:none;min-width:128px}
.bar .notice{margin:0 0 10px}
.notice p{margin:0 0 8px}
.notice blockquote{margin:0 0 8px;padding-left:12px;border-left:3px solid var(--border);white-space:pre-wrap;overflow-wrap:anywhere}
`;

const PAGE_SCRIPT = `(() => {
const $ = (id) => document.getElementById(id);
const form = $('review');
const send = $('send');
const status = $('send-status');
const sendError = $('send-error');
let sent = null;
let sentAt = null;
let loaded = false;
let archived = false;
const when = (iso) => { const d = new Date(iso); return isNaN(d) ? String(iso) : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); };
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
const setStatus = (text) => { if (status) status.textContent = text; };

function collect() {
  const verdicts = {}, notes = {}, answers = {}, other = {}, comments = {};
  for (const card of form.querySelectorAll('[data-item]')) {
    const id = card.dataset.item;
    const picked = card.querySelector('input[type=radio]:checked');
    if (picked) verdicts[id] = picked.value;
    const note = card.querySelector('textarea');
    if (note && note.value.trim() !== '') notes[id] = note.value;
  }
  for (const q of form.querySelectorAll('[data-question]')) {
    const id = q.dataset.question, type = q.dataset.type;
    if (type === 'text') answers[id] = q.querySelector('textarea[data-answer]').value;
    else if (type === 'multi') answers[id] = Array.from(q.querySelectorAll('input:checked'), (input) => input.value);
    else { const picked = q.querySelector('input:checked'); if (picked) answers[id] = picked.value; }
    const chosen = answers[id];
    const own = q.querySelector('textarea[data-other]');
    if (own && (Array.isArray(chosen) ? chosen.includes('other') : chosen === 'other') && own.value.trim() !== '') other[id] = own.value;
    const comment = q.querySelector('textarea[data-comment]');
    if (comment && comment.value.trim() !== '') comments[id] = comment.value;
  }
  return { verdicts, notes, answers, other, comments };
}

// Every answer control on the page by '<kind>/<id>'. A field with a version holds picks, which only mean
// something for the wording they were picked on. A field without one holds typed words.
const fields = new Map();
const fieldOf = new Map();
function addText(kind, id, box) {
  if (!box) return;
  const key = kind + '/' + id;
  fields.set(key, { kind, id, initial: box.defaultValue, read: () => box.value, write: (value) => { box.value = value; } });
  fieldOf.set(box, key);
}
function addPicks(kind, id, version, many, inputs) {
  if (!inputs.length) return;
  const key = kind + '/' + id;
  const chosen = (on) => { const values = inputs.filter(on).map((input) => input.value); return many ? values : values[0] || ''; };
  fields.set(key, {
    kind, id, version, many,
    hasOther: kind === 'answers' && inputs.some((input) => input.value === 'other'),
    initial: chosen((input) => input.defaultChecked),
    read: () => chosen((input) => input.checked),
    write: (value) => { for (const input of inputs) input.checked = many ? value.includes(input.value) : value === input.value; },
  });
  for (const input of inputs) fieldOf.set(input, key);
}
for (const card of form ? form.querySelectorAll('[data-item]') : []) {
  const id = card.dataset.item;
  addPicks('verdicts', id, card.dataset.version, false, Array.from(card.querySelectorAll('input[type=radio]')));
  addText('notes', id, card.querySelector('textarea'));
}
for (const q of form ? form.querySelectorAll('[data-question]') : []) {
  const id = q.dataset.question;
  addText('answers', id, q.querySelector('textarea[data-answer]'));
  addPicks('answers', id, q.dataset.version, q.dataset.type === 'multi', Array.from(q.querySelectorAll('input')));
  addText('other', id, q.querySelector('textarea[data-other]'));
  addText('comments', id, q.querySelector('textarea[data-comment]'));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** What a field shows without the draft: the last sent answer, or what the page was built with. */
function settledValue(field) {
  const value = sentAt ? (sent[field.kind] || {})[field.id] : undefined;
  if (value !== undefined) return value;
  return sentAt && field.kind !== 'answers' ? '' : field.initial;
}

// The draft: each field the owner changed and has not sent, kept in this browser until it is sent or discarded.
// 'base' is the send it was started from, so a later one from another device can be told apart.
const draftKey = form ? 'review-page-draft:' + location.pathname.replace(/[^/]*$/, '') + ':' + form.dataset.page : '';
let kept = true;
let draft = readDraft() || { entries: {} };
let restored = Object.keys(draft.entries).length > 0;

function readDraft() {
  try {
    const stored = JSON.parse(localStorage.getItem(draftKey));
    const entries = {};
    for (const [key, entry] of Object.entries(stored.entries)) {
      if (entry && (typeof entry.value === 'string' || (entry.version && Array.isArray(entry.value)))) entries[key] = entry;
    }
    return { base: stored.base, entries };
  } catch { return null; }
}

function writeDraft() {
  try {
    if (unsent()) localStorage.setItem(draftKey, JSON.stringify(draft));
    else localStorage.removeItem(draftKey);
    return true;
  } catch { return false; }
}

function unsent() { return Object.keys(draft.entries).length > 0; }

/** Changes the draft on top of what is stored, so a second tab of this page keeps its own edits. */
function updateDraft(change) {
  draft = (kept && readDraft()) || draft;
  if (loaded && (draft.base === undefined || !unsent())) draft.base = sentAt;
  change(draft.entries);
  if (!unsent()) restored = false;
  kept = writeDraft();
}

/** The part of a draft entry that still fits its field, or undefined. */
function usable(key) {
  const field = fields.get(key), entry = draft.entries[key];
  if (!field || !entry) return undefined;
  if (field.version === entry.version) return entry.value;
  // The owner's own answer means the same whatever the options around it say now.
  if (field.hasOther && entry.version && [].concat(entry.value).includes('other')) return field.many ? ['other'] : 'other';
  return undefined;
}

function showDraft() {
  for (const [key, field] of fields) {
    const value = usable(key);
    if (value !== undefined && !same(value, field.read())) field.write(value);
  }
  syncOthers();
}

function showSettled() {
  for (const [key, field] of fields) {
    const value = settledValue(field);
    if (usable(key) === undefined && !same(value, field.read())) field.write(value);
  }
  syncOthers();
}

function edited(key) {
  const field = fields.get(key);
  if (!field) return;
  const value = field.read();
  updateDraft((entries) => {
    if (loaded && same(value, settledValue(field))) delete entries[key];
    else entries[key] = { value, version: field.version };
  });
  showStatus();
  showUnsent();
}

function showUnsent() {
  const box = $('unsent');
  if (!box) return;
  box.hidden = !(restored && unsent());
  if (box.hidden) return;
  const keys = Object.keys(draft.entries);
  const back = keys.filter((key) => usable(key) !== undefined);
  const gone = keys.filter((key) => usable(key) === undefined && !draft.entries[key].version && draft.entries[key].value.trim() !== '');
  const lost = keys.filter((key) => draft.entries[key].version && !same(usable(key), draft.entries[key].value)).length;
  const picks = plural(lost, 'pick', 'picks');
  let text;
  if (!back.length && !gone.length && lost) text = "I couldn't restore " + picks + " you entered on this device, because I've changed " + (lost === 1 ? 'its question or item' : 'their questions or items');
  else {
    text = 'I restored answers you entered on this device and ' + (archived ? "never sent, and this page is archived, so I can't take them" : "haven't sent");
    if (lost) text += ', except ' + picks + " on questions or items I've changed";
    if (!archived && loaded && sentAt && draft.base !== undefined && draft.base !== sentAt) text += '; other answers were sent on ' + when(sentAt) + ', after you started these';
  }
  $('unsent-text').textContent = text + '.';
  $('unsent-gone').hidden = !gone.length;
  $('unsent-gone-words').replaceChildren(...gone.map((key) => { const quote = document.createElement('blockquote'); quote.textContent = draft.entries[key].value; return quote; }));
}

/** Takes the server's saved answers as the settled state and lays the draft over them. */
function settle(saved) {
  loaded = true;
  if (saved && saved.sentAt) { sent = saved; sentAt = saved.sentAt; }
  updateDraft((entries) => {
    for (const key of Object.keys(entries)) {
      const field = fields.get(key), value = usable(key);
      if (field && same(value === undefined ? entries[key].value : value, settledValue(field))) delete entries[key];
    }
  });
  if (sentAt) showSettled();
  showDraft();
}

function syncOther(q) {
  const box = q.querySelector('.other-box');
  if (!box) return;
  const input = q.querySelector('input[value=other]');
  box.hidden = !(input && input.checked);
}

function syncOthers() { for (const q of form ? form.querySelectorAll('[data-question]') : []) syncOther(q); }

if (form) {
  form.addEventListener('change', (event) => { const q = event.target.closest('[data-question]'); if (q) syncOther(q); });
  form.addEventListener('click', (event) => {
    const clear = event.target.closest('[data-clear-verdict]');
    if (!clear) return;
    const inputs = clear.closest('[data-item]').querySelectorAll('input[type=radio]');
    for (const input of inputs) input.checked = false;
    edited(fieldOf.get(inputs[0]));
  });
}

function describe(saved) {
  const verdicts = Object.values(saved.verdicts || {});
  const parts = [];
  const approved = verdicts.filter((v) => v === 'approved').length;
  const changes = verdicts.filter((v) => v === 'changes').length;
  if (approved) parts.push(approved + ' approved');
  if (changes) parts.push(changes + ' needs changes');
  const notes = Object.keys(saved.notes || {}).length;
  if (notes) parts.push(plural(notes, 'note', 'notes'));
  const answers = Object.values(saved.answers || {}).filter((a) => (Array.isArray(a) ? a.length : String(a).trim()) ).length;
  if (answers) parts.push(plural(answers, 'answer', 'answers'));
  const comments = Object.keys(saved.comments || {}).length;
  if (comments) parts.push(plural(comments, 'comment', 'comments'));
  return parts.length ? parts.join(', ') + '.' : 'Nothing marked.';
}

function showStatus() {
  if (archived) setStatus(sentAt ? 'Archived. Last sent ' + when(sentAt) + '.' : 'Archived. Nothing was sent.');
  else if (!sentAt) setStatus('Not sent yet.');
  else if (unsent()) setStatus('Your edits are not sent yet. Last sent ' + when(sentAt) + '.');
  else setStatus('Last sent ' + when(sentAt) + '. ' + describe(sent));
  if (!archived && unsent() && !kept) status.textContent += " This browser can't keep your edits if the page closes.";
}

function showArchived(at) {
  archived = true;
  const banner = $('archived-banner');
  if (at) $('archived-at').textContent = ' on ' + when(at);
  const last = $('archived-last');
  if (!unsent()) last.textContent = sentAt ? ' The answers below are what you last sent on ' + when(sentAt) + '.' : ' No answers were sent.';
  else last.textContent = (sentAt ? ' You last sent answers on ' + when(sentAt) + '.' : ' No answers were sent.') + ' The page also shows answers you never sent.';
  banner.hidden = false;
  if (form) for (const field of form.querySelectorAll('input, textarea, button[data-clear-verdict]')) field.disabled = true;
  if (send) send.hidden = true;
  if (sendError) sendError.hidden = true;
  $('archive').hidden = true;
  showStatus();
  showUnsent();
}

async function load() {
  try {
    const response = await fetch('api/review', { headers: { accept: 'application/json' }, cache: 'no-store' });
    if (!response.ok) throw new Error('the server answered ' + response.status);
    const data = await response.json();
    const saved = data.answers;
    settle(saved);
    showStatus();
    showUnsent();
    if (saved && saved.archived) showArchived(saved.archivedAt);
  } catch (error) {
    const box = $('load-error');
    box.textContent = 'Earlier answers could not be loaded (' + error.message + '). You can still fill in the page and send it.';
    box.hidden = false;
  }
}

if (form) {
  form.addEventListener('input', (event) => edited(fieldOf.get(event.target)));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (archived) return;
    send.disabled = true;
    sendError.hidden = true;
    setStatus('Sending…');
    const sending = new Map(Array.from(fields, ([key, field]) => [key, field.read()]));
    try {
      const response = await fetch('api/answers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(collect()) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 409) {
          settle(data.answers);
          showArchived(data.answers && data.answers.archivedAt);
        }
        throw new Error(data.error || 'The server answered ' + response.status + '.');
      }
      sent = data.answers;
      sentAt = sent.sentAt;
      loaded = true;
      // Anything changed while the send was on its way is still unsent.
      updateDraft((entries) => {
        for (const key of Object.keys(entries)) if (usable(key) === undefined || same(usable(key), sending.get(key))) delete entries[key];
        draft.base = sentAt;
      });
      showStatus();
      showUnsent();
      if (!unsent()) setStatus('Sent ' + when(sentAt) + '. ' + describe(sent));
    } catch (error) {
      sendError.textContent = 'Not sent. ' + (error instanceof TypeError ? 'The page could not reach its server.' : error.message) + ' What you entered is still here.';
      sendError.hidden = false;
      showStatus();
    } finally {
      send.disabled = archived;
    }
  });
}

document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-copy]');
  if (!button) return;
  const source = $(button.dataset.copy);
  const done = (label) => { button.textContent = label; setTimeout(() => { button.textContent = 'Copy'; }, 2000); };
  if (navigator.clipboard) navigator.clipboard.writeText(source.textContent).then(() => done('Copied'), () => done('Copy failed'));
  else { getSelection().selectAllChildren(source); done('Selected'); }
});

const archiveStart = $('archive-start');
archiveStart.addEventListener('click', () => { $('archive-confirm').hidden = false; archiveStart.hidden = true; $('archive-yes').focus(); });
$('archive-no').addEventListener('click', () => { $('archive-confirm').hidden = true; archiveStart.hidden = false; archiveStart.focus(); });
$('archive-yes').addEventListener('click', async () => {
  const note = $('archive-status');
  note.textContent = 'Archiving…';
  try {
    const response = await fetch('api/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'The server answered ' + response.status + '.');
    note.textContent = '';
    settle(data.answers);
    showArchived(data.answers.archivedAt);
  } catch (error) {
    note.textContent = 'Not archived. ' + (error instanceof TypeError ? 'The page could not reach its server.' : error.message);
  }
});

if (form) {
  const confirming = (on) => { $('unsent-confirm').hidden = !on; $('unsent-discard').hidden = on; };
  $('unsent-discard').addEventListener('click', () => { confirming(true); $('unsent-yes').focus(); });
  $('unsent-keep').addEventListener('click', () => { confirming(false); $('unsent-discard').focus(); });
  $('unsent-yes').addEventListener('click', () => {
    confirming(false);
    updateDraft((entries) => { for (const key of Object.keys(entries)) delete entries[key]; });
    showSettled();
    showStatus();
    showUnsent();
    if (archived) showArchived();
  });
}

showDraft();
showStatus();
showUnsent();
load();
})();`;

function paragraph(text: string | undefined, className: string): string {
  return text === undefined || text === '' ? '' : `<p class="${className}">${e(text)}</p>`;
}

function sizeOf(path: string, given: number | string | undefined, options: RenderPageOptions): string {
  const size = given ?? options.sizes?.[path];
  return size === undefined ? '' : ` <span class="size">${e(formatSize(size))}</span>`;
}

function videoTag(src: string, poster: string | undefined): string {
  const url = encodePath(src);
  const posterAttr = poster ? ` poster="${e(encodePath(poster))}"` : '';
  return `<video controls playsinline preload="metadata"${posterAttr} src="${e(url)}"><a href="${e(url)}">Download the video</a></video>`;
}

function imageTag(src: string, alt: string): string {
  const url = encodePath(src);
  return `<a href="${e(url)}"><img src="${e(url)}" alt="${e(alt)}" loading="lazy"></a>`;
}

function renderQuestionMedia(media: QuestionMedia, question: Question): string {
  const body = media.kind === 'video' ? videoTag(media.src, media.poster) : imageTag(media.src, media.alt ?? media.caption ?? question.prompt);
  const caption = media.caption ? `<figcaption>${e(media.caption)}</figcaption>` : '';
  return `<figure>${body}${caption}</figure>`;
}

/** Sections and media shown between a question's prompt and its answer controls, or nothing. */
function renderQuestionInfo(question: Question, index: number): string {
  const parts = (question.sections ?? []).map((section, sectionIndex) => renderSection(section, `q${index}-${sectionIndex}`));
  const media = question.media ?? [];
  if (media.length > 0) {
    parts.push(`<div class="question-media${media.length > 1 ? ' pairs' : ''}">
${media.map((entry) => renderQuestionMedia(entry, question)).join('\n')}
</div>`);
  }
  return parts.length === 0 ? '' : `<div class="question-info">
${parts.join('\n')}
</div>
`;
}

/** The prompt, led by "Question N" when the manifest numbers the question. */
function promptHtml(question: Question): string {
  const number = question.number === undefined ? '' : `<span class="qnum">Question ${question.number}</span><span class="visually-hidden">: </span>`;
  return `${number}${e(question.prompt)}`;
}

function renderComment(question: Question, domId: string): string {
  if (!hasComment(question)) return '';
  const hint = question.type === 'text' ? '' : ` <span class="comment-hint">If it differs from what you picked, I'll go with your comment.</span>`;
  return `
<div class="comment"><label class="note-label" for="${domId}-comment">Comment (optional)${hint}</label>
<textarea id="${domId}-comment" name="${domId}-comment" rows="2" data-comment></textarea></div>`;
}

/** Changes whenever the author changes the question or item, so a pick made on the old one is not taken for the new one. */
function versionOf(entry: Question | Item): string {
  return createHash('sha256').update(JSON.stringify(entry)).digest('hex').slice(0, 12);
}

function renderQuestion(question: Question, index: number): string {
  const domId = `q${index}`;
  const id = e(question.id);
  const info = renderQuestionInfo(question, index);
  const className = `card question${question.media && question.media.length > 0 ? ' wide' : ''}`;
  const comment = renderComment(question, domId);
  if (question.type === 'text') {
    const value = typeof question.default === 'string' ? question.default : '';
    return `<div class="${className}" data-question="${id}" data-type="text">
<label class="prompt" for="${domId}">${promptHtml(question)}</label>
${info}<textarea id="${domId}" name="${domId}" rows="3" data-answer>${e(value)}</textarea>${comment}
</div>`;
  }
  const picked = new Set(question.default === undefined ? [] : Array.isArray(question.default) ? question.default : [question.default]);
  const inputType = question.type === 'multi' ? 'checkbox' : 'radio';
  const options = [...(question.options ?? [])];
  const offersOther = hasOtherChoice(question);
  if (offersOther && !options.some((option) => option.value === OTHER_VALUE)) options.push({ value: OTHER_VALUE, label: OTHER_LABEL });
  const rendered = options
    .map((option, optionIndex) => {
      const detail = option.detail ? `<small>${e(option.detail)}</small>` : '';
      const choice = `<label><input type="${inputType}" name="${domId}" id="${domId}-${optionIndex}" value="${e(option.value)}"${picked.has(option.value) ? ' checked' : ''}><span>${e(option.label)}${detail}</span></label>`;
      if (!offersOther || option.value !== OTHER_VALUE) return choice;
      return `${choice}
<div class="other-box" hidden><label for="${domId}-other">Your own answer</label><textarea id="${domId}-other" name="${domId}-other" rows="2" data-other></textarea></div>`;
    })
    .join('\n');
  return `<fieldset class="${className}" data-question="${id}" data-type="${question.type}" data-version="${versionOf(question)}">
<legend>${promptHtml(question)}</legend>
${info}<div class="choices">
${rendered}
</div>${comment}
</fieldset>`;
}

/** One section; `key` makes the id of its copyable text unique on the page. */
function renderSection(section: Section, key: string): string {
  const parts = [`<h4>${e(section.heading)}</h4>`];
  if (section.text !== undefined) {
    const textId = `copy-${key}`;
    parts.push(`<p class="section-text" id="${textId}">${e(section.text)}</p>`);
    if (section.copy) parts.push(`<button type="button" data-copy="${textId}" aria-label="Copy ${e(section.heading)}">Copy</button>`);
  }
  if (section.list) parts.push(`<ul>${section.list.map((entry) => `<li>${e(entry)}</li>`).join('')}</ul>`);
  if (section.table && section.table.length > 0) {
    const [head, ...rows] = section.table;
    const header = `<thead><tr>${head!.map((cell) => `<th scope="col">${e(cell)}</th>`).join('')}</tr></thead>`;
    const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${e(cell)}</td>`).join('')}</tr>`).join('');
    parts.push(`<div class="table-wrap" tabindex="0" role="region" aria-label="${e(section.heading)}"><table>${header}<tbody>${body}</tbody></table></div>`);
  }
  return `<div class="section">${parts.join('\n')}</div>`;
}

function renderMedia(item: Item, options: RenderPageOptions): string {
  const src = item.src === undefined ? '' : encodePath(item.src);
  switch (item.kind) {
    case 'video':
      return `<div class="media">${videoTag(item.src!, item.poster)}</div>`;
    case 'image':
      return `<div class="media">${imageTag(item.src!, item.alt ?? item.title)}</div>`;
    case 'audio':
      return `<div class="media"><audio controls preload="metadata" src="${e(src)}"><a href="${e(src)}">Download the audio</a></audio></div>`;
    case 'link': {
      const url = new URL(item.href!);
      return `<p class="media"><a class="button primary" href="${e(url.href)}" target="_blank" rel="noopener noreferrer">Open<span class="visually-hidden"> ${e(item.title)}, in a new tab</span></a> <span class="host">${e(url.host)}</span></p>`;
    }
    case 'file': {
      const name = item.src!.split('/').pop()!;
      return `<p class="media"><a class="button primary" href="${e(src)}" download>Download ${e(name)}</a>${sizeOf(item.src!, item.size, options)}</p>`;
    }
  }
}

function renderItem(item: Item, index: number, options: RenderPageOptions): string {
  const parts = [`<h3 id="item-${index}-title">${e(item.title)}</h3>`, paragraph(item.status, 'status'), renderMedia(item, options)];
  if (item.facts && item.facts.length > 0) parts.push(`<ul class="facts" aria-label="Facts">${item.facts.map((fact) => `<li>${e(fact)}</li>`).join('')}</ul>`);
  (item.sections ?? []).forEach((section, sectionIndex) => parts.push(renderSection(section, `${index}-${sectionIndex}`)));
  if (item.downloads && item.downloads.length > 0) {
    const entries = item.downloads.map((download) => `<li><a href="${e(encodePath(download.src))}" download>${e(download.label)}</a>${sizeOf(download.src, download.size, options)}</li>`);
    parts.push(`<h4>Downloads</h4><ul class="downloads">${entries.join('')}</ul>`);
  }
  // Approve / Needs changes are the owner's labeled answers. The note is the agent asking what to change.
  // An item with `verdict: false` only informs: it keeps the comment box and drops the verdict.
  const asksVerdict = item.verdict !== false;
  const verdict = asksVerdict
    ? `<fieldset class="verdict"><legend>Verdict</legend><div class="options">
<label><input type="radio" name="verdict-${index}" value="approved"><span>Approve</span></label>
<label><input type="radio" name="verdict-${index}" value="changes"><span>Needs changes</span></label>
</div><button type="button" class="verdict-clear" data-clear-verdict>Clear verdict</button></fieldset>
`
    : '';
  const noteLabel = asksVerdict ? 'What would you like me to change?' : 'Anything you want me to know about this?';
  parts.push(`<div class="review-controls">
${verdict}<label class="note-label" for="note-${index}">${noteLabel}<span class="visually-hidden"> ${e(item.title)}</span></label>
<textarea id="note-${index}" name="note-${index}" rows="3"></textarea>
</div>`);
  return `<article class="card item" id="item-${e(item.id)}" data-item="${e(item.id)}" data-version="${versionOf(item)}" aria-labelledby="item-${index}-title">
${parts.filter(Boolean).join('\n')}
</article>`;
}

const UNSENT_NOTICE = `<div id="unsent" class="notice" hidden>
<p id="unsent-text" role="status"></p>
<div id="unsent-gone" hidden><p>I've removed the place for this, so it won't be sent:</p><div id="unsent-gone-words"></div></div>
<button type="button" id="unsent-discard">Discard unsent answers</button>
<div id="unsent-confirm" hidden><p>Discard everything you entered on this device and didn't send?</p><div class="archive-actions"><button type="button" class="danger" id="unsent-yes">Discard</button><button type="button" id="unsent-keep">Keep</button></div></div>
</div>
`;

/** Renders a checked manifest as a complete HTML page. Every manifest string is escaped. */
export function renderPage(input: Manifest, options: RenderPageOptions = {}): string {
  const manifest = parseManifest(input);
  const questions = manifest.questions ?? [];
  const items = manifest.items ?? [];
  const empty = questions.length === 0 && items.length === 0;
  const sections: string[] = [];
  if (questions.length > 0) {
    sections.push(`<section aria-labelledby="questions-heading">
<h2 id="questions-heading">Questions</h2>
<div class="grid">
${questions.map(renderQuestion).join('\n')}
</div>
</section>`);
  }
  if (items.length > 0) {
    sections.push(`<section aria-labelledby="items-heading">
<h2 id="items-heading">Items</h2>
<div class="grid">
${items.map((item, index) => renderItem(item, index, options)).join('\n')}
</div>
</section>`);
  }
  const content = empty
    ? `<p class="card empty" id="empty">I don't have anything for you to review on this page.</p>`
    : `<form id="review" data-page="${e(manifest.id)}" novalidate>
${sections.join('\n')}
</form>`;
  const bar = empty
    ? ''
    : `<div class="bar" id="bar"><div class="bar-inner">
<p id="send-error" class="notice error" role="alert" hidden></p>
<div class="bar-row"><p id="send-status" role="status">Not sent yet.</p><button type="submit" form="review" class="primary" id="send">Send</button></div>
</div></div>`;
  const body = `<main>
<header>
<h1>${e(manifest.title)}</h1>
${paragraph(manifest.summary, 'lead')}
</header>
<div id="archived-banner" class="notice archived" role="status" hidden><strong>This page is archived<span id="archived-at"></span>.</strong> I won't take more answers.<span id="archived-last"></span></div>
<div id="load-error" class="notice error" role="alert" hidden></div>
${empty ? '' : UNSENT_NOTICE}<noscript><p class="notice">Sending answers needs JavaScript.</p></noscript>
${content}
<section id="archive" aria-labelledby="archive-heading">
<h2 id="archive-heading">Archive</h2>
<p>Archive this page when you're finished reviewing. After you archive it, I won't take more answers.</p>
<button type="button" id="archive-start">Archive page</button>
<div id="archive-confirm" hidden><p>Archive this page now? After you archive it, I won't take more answers.</p><div class="archive-actions"><button type="button" class="danger" id="archive-yes">Archive</button><button type="button" id="archive-no">Keep open</button></div></div>
<p id="archive-status" role="status"></p>
</section>
${manifest.footer ? `<footer><p>${e(manifest.footer)}</p></footer>` : ''}
</main>
${bar}`;
  const css = `${PAGE_CSS}.visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}\n`;
  return htmlDocument({ title: manifest.title, css, script: PAGE_SCRIPT, body });
}
