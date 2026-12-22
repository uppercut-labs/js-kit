# @uppercut-labs/review-page

Builds a phone-friendly review page from a JSON manifest and serves it with a small API that saves the reviewer's answers to JSON files beside the page. A page shows videos, images, audio, links and downloadable files. The reviewer answers any questions at the top, marks items Approve or Needs changes where a verdict is asked for, comments on anything, and presses Send once. Every choice question lets them opt out of the offered options and write their own answer, and every question takes a comment. Whoever made the page reads the answers back from `answers.json`.

The page is one HTML file with its style and script inline. It loads nothing from other sites, works in light and dark mode, fits one column on a phone and two on a wide screen, and keeps every control at least 44 px tall. Every manifest string is shown as text, never as HTML.

```sh
npm install @uppercut-labs/review-page
```

## Manifest

Write `review.json` in the folder that holds the media. Paths in `src`, `poster` and `downloads`, in items and in question media, are relative to that folder.

```json
{
  "id": "launch-clips",
  "title": "Launch clips",
  "summary": "I've prepared these launch cuts. If you approve a cut, I'll publish it.",
  "questions": [
    {
      "id": "post",
      "number": 6,
      "prompt": "Which of these cuts should I publish?",
      "type": "multi",
      "options": [
        { "value": "intro", "label": "Intro cut", "detail": "0:45" },
        { "value": "demo", "label": "Demo cut" }
      ],
      "default": ["intro"]
    },
    {
      "id": "opening",
      "number": 7,
      "prompt": "Which opening should I use in the launch post?",
      "type": "choice",
      "options": [
        { "value": "long", "label": "Keep the long opening", "detail": "12 seconds before the title" },
        { "value": "short", "label": "Use the short opening" },
        { "value": "recut", "label": "Neither, recut it" }
      ],
      "sections": [{ "heading": "What changed", "table": [["Opening", "Length"], ["Long", "0:12"], ["Short", "0:04"]] }],
      "media": [
        { "kind": "video", "src": "openings/long.mp4", "poster": "openings/long.jpg", "caption": "The long opening" },
        { "kind": "image", "src": "openings/short-title.png", "alt": "Title card at 0:04", "caption": "Where the short opening reaches the title" }
      ]
    },
    { "id": "day", "number": 8, "prompt": "Which day should I publish it?", "type": "choice", "options": [{ "value": "mon", "label": "Monday" }, { "value": "tue", "label": "Tuesday" }] },
    { "id": "notes", "number": 9, "prompt": "Anything else you want me to know?", "type": "text" }
  ],
  "items": [
    {
      "id": "intro",
      "kind": "video",
      "title": "Intro cut",
      "src": "intro.mp4",
      "poster": "intro.jpg",
      "status": "I've finished this cut. If you approve it, I'll publish it.",
      "facts": ["0:45", "1080x1920", "60 fps"],
      "downloads": [{ "label": "Without music", "src": "versions/intro-dry.mp4" }],
      "sections": [
        { "heading": "Suggested title", "text": "What the launch looks like", "copy": true },
        { "heading": "On screen", "table": [["At", "Shows"], ["0:10", "Sign-in"], ["0:30", "Dashboard"]] },
        { "heading": "Notes", "list": ["Captions burned in", "Music at -14 LUFS"] }
      ]
    },
    { "id": "site", "kind": "link", "title": "Preview site", "href": "https://preview.example.com/", "verdict": false },
    { "id": "pack", "kind": "file", "title": "Project files", "src": "project.zip" }
  ],
  "footer": "I cut these from the launch recordings."
}
```

## Writing what the owner reads

The page is the agent talking to the owner. Write `summary`, question prompts, item `status` and `footer` in that voice. Say what you already did, in the past tense. Ask for the decision in the present tense. Say what you will do if they approve, in the conditional future, and name the thing and the action: "I've finished this cut. If you approve it, I'll publish it."

Approve and Needs changes stay the item buttons, on items that ask for a verdict. The saved values stay `approved` and `changes`. Question options are the owner's answers, so they stay in the words the owner is choosing ("Keep the long opening", "Neither, recut it"). Text under review, such as the suggested title "What the launch looks like", stays in its own voice. A fact such as `0:45` or `1080x1920` stays a label.

The note under an item that asks for a verdict asks "What would you like me to change?" An item with `verdict: false` asks "Anything you want me to know about this?" Archive stays a control for the owner. The page tells them that after they archive it, the agent will not take more answers. Send, Copy, Download and Open stay labelled as those actions. Status lines such as "Not sent yet." report what the page has saved.

| Field | Meaning |
| --- | --- |
| `id` | Lowercase letters, digits and hyphens. Usually the URL path the page is published under |
| `title`, `summary`, `footer` | Page heading, the paragraph under it, and a closing line, written as the agent to the owner |
| `questions[]` | Shown first. The prompt is the agent's question to the owner. `type` is `choice` (one option), `multi` (any options) or `text`. `choice` and `multi` need `options` with `value` and `label` (and an optional `detail` line). `default` preselects a value (`choice`, `text`) or a list (`multi`) |
| `questions[].number` | The question's running number across the whole discovery, a whole number from 1. The page shows it as "Question 6" on its own line above the prompt. The kit never works it out or renumbers it: the author sets it by hand on every question, from the project's running total, so a second question on a second page is "Question 6" when the first page ended at 5. Numbers are not reused within one page. Questions without `number` show none |
| `questions[].allowOther` | `choice` and `multi` questions end with a "Something else" choice that opens a text box for the owner's own answer. On unless set to `false`. An option the author gives the value `other` is used as that choice instead, with its own label |
| `questions[].allowComment` | A comment box under the question, saved whether or not an option is picked. On unless set to `false`. `text` questions have none unless this is `true`, because their answer box already takes free text |
| `questions[].sections[]` | Information shown between the prompt and the answer controls, in the same shape as `items[].sections[]` |
| `questions[].media[]` | Videos and images shown between the prompt and the answer controls, after any sections: `kind` (`video` or `image`), `src`, and optional `poster` (videos), `alt` (images; the caption, then the prompt, is used when it is missing) and `caption`, shown under it. One per row on a phone, two per row from about 720 px wide. A question with media spans the full width of the page |
| `items[]` | One card each. `kind` is `video`, `image`, `audio`, `link` or `file` |
| `items[].verdict` | `true` (the default) shows Approve and Needs changes, plus a Clear verdict button once one is picked. `false` is for an item that only informs: no verdict buttons, and the API refuses a verdict for it. Every item keeps its comment box either way |
| `items[].src` | The media or file. Every kind except `link` needs it |
| `items[].href` | For `link` items: an `http` or `https` URL, opened in a new tab |
| `items[].poster` | Video poster image |
| `items[].alt` | Image description; the title is used when it is missing |
| `items[].size` | For `file` items: bytes, or text such as `142 MB`. Read from the file when left out |
| `items[].status`, `facts[]` | The agent's line for that item: what is already done, and what approval authorizes. Facts are short labels such as length and resolution |
| `items[].downloads[]` | Extra files: `label`, `src` and an optional `size` |
| `items[].sections[]` | A `heading` with `text` (and `copy: true` for a Copy button), a `list`, or a `table` whose first row is the header |

Answer options are plain text, so a question can word its choices however it needs ("Keep the long opening", "Hold for a week"); Approve and Needs changes are only the item verdicts.

The owner is never forced into the options. Every `choice` and `multi` question has "Something else" unless the author turned it off, and every question has a comment box. A comment can override the option picked: someone who picks Monday and writes "only if the music is fixed" has not agreed to Monday. Read `comments` and `other` before acting on `answers`. Ask for a verdict only on an item the owner can approve or send back; give an item that only informs `verdict: false`.

Unknown fields, duplicate ids, paths that leave the folder and links that are not `http` or `https` are errors. Each error names the field, for example `items[2].src: required` or `questions[0].media[1].src: must be a path inside the page folder, such as "media/clip.mp4"`.

## Command line

```sh
npx review-page build review.json --out .
npx review-page serve . --base /launch-clips --port 8411
npx review-page index pages.json --out ./index
```

| Command | What it does |
| --- | --- |
| `build <manifest> --out <dir>` | Checks the manifest and writes `<dir>/index.html` and `<dir>/review.json`. Item and question media that is not in `<dir>` yet is listed as a warning |
| `serve <dir> [--base /<id>] [--port <n>] [--host <name>] [--allow-host <name>]...` | Serves the page, its media (item and question media alike) with range requests (so video seeks) and the API on `127.0.0.1`. `--allow-host` accepts requests for that `Host` name and can be repeated; loopback names are always accepted once any is given. Default port 8080 |
| `index <pages.json or folder> --out <dir> [--title <text>]` | Writes an index page. The input is a list of pages, `{ "title": "...", "pages": [...] }`, or a folder with one JSON file per page |

## Publishing

`serve` listens on loopback only. To open the page from another device, put a reverse proxy in front of it that forwards the base path to the loopback port, for example Tailscale Serve (`tailscale serve --bg --set-path /launch-clips http://127.0.0.1:8411/launch-clips`) on a private tailnet, nginx or Caddy. Whoever can reach the proxy can send answers, so publish the page only where its reviewers are; pass the proxy's host name to `--allow-host` so requests for any other name are refused.

## API

All routes are under the base path. Bodies are JSON sent as `application/json`, at most 64 KB.

| Route | Answer |
| --- | --- |
| `GET api/review` | `{ manifest, answers }`, where `answers` is the contents of `answers.json` or `null` |
| `POST api/answers` | Takes `{ verdicts: { itemId: "approved" \| "changes" }, notes: { itemId: text }, answers: { questionId: value }, other: { questionId: text }, comments: { questionId: text } }`. A `choice` answer is one option value, a `multi` answer a list of option values, a `text` answer text. The value `"other"` is also accepted on a question with the "Something else" choice (alone for `choice`, among the values for `multi`), and `other` holds the text the owner wrote, only for a question whose answer includes `"other"`. `comments` holds the comment on a question that has a comment box. A verdict for an item with `verdict: false` is refused. Saves it as the latest answers and returns `{ answers }` |
| `POST api/archive` | Marks the page archived (empty body or `{}`) and returns `{ answers }`. The page then shows an archived banner with the last answers, read-only |

A bad body, an unknown item or question id, or a value of the wrong type gets 400 with `{ error }` naming the problem. Answers sent to an archived page get 409. Other methods get 405.

Each send replaces the latest answers in `answers.json` (written to a temporary file and renamed, so it is never half written) and appends a line to `answers.jsonl`, the full record:

```json
{
  "page": "launch-clips",
  "sentAt": "2026-11-29T15:04:05.000Z",
  "verdicts": { "intro": "approved" },
  "notes": { "site": "The menu overlaps the logo on a phone." },
  "answers": { "post": ["intro", "other"], "day": "other", "notes": "" },
  "other": { "post": "The teaser", "day": "Friday, after the newsletter" },
  "comments": { "opening": "Only if the music is fixed" },
  "archived": false,
  "archivedAt": null
}
```

`other` and `comments` hold only what the owner wrote, keyed by question id. They are `{}` when there is nothing, and in files written before 1.2.0 they are missing: `readAnswers` and `GET api/review` fill them in as `{}`. Where `answers` holds `"other"`, the matching `other` entry is the answer, and it is missing when the owner picked "Something else" and wrote nothing. Item notes stay in `notes`, by item id; question comments are in `comments`, by question id.

The server does not serve `answers.json`, `answers.jsonl` or dot files as static files. It reads `review.json` on every request, so rebuilding the page needs no restart.

## Unsent answers

The page saves each field the owner changes in the browser's `localStorage` as they type, and restores it on the next load. A reload, a rotation or a closed tab does not lose it. The page never sends a restored answer on its own. One sentence at the top says that answers were restored, and **Discard unsent answers** removes them after a confirmation.

| Case | What the page does |
| --- | --- |
| Answers were sent from another device since | Fields changed here keep the unsent answer. Every other field shows the newer sent answer, and the sentence says when it was sent. A draft that matches what was sent is dropped |
| The page is archived | Shows the unsent answers read-only, and says they were never sent |
| A question or item was changed | Typed words come back. A picked option or verdict does not, because it was picked on the old wording. "Something else" is the exception. The sentence gives the number of picks left out |
| A question or item was removed | Shows the typed words in the notice at the top, so they can be copied. They are not sent |
| Two pages on one host | Each path and page `id` has its own draft |
| Storage is blocked or full | The page works as before, and the line beside Send says that this browser can't keep the edits |
| Answers are sent | Clears the draft. A field changed while the send was on its way stays unsent |

The draft stays in that browser until the owner sends or discards it. Keep an item's or question's `id` when you rebuild a page, because the draft is matched by `id`.

## Functions

| Function | Returns |
| --- | --- |
| `validateManifest(value)` | `{ ok: true, manifest }` or `{ ok: false, problems }` |
| `parseManifest(value)` | the manifest, or throws `ManifestError` with `problems` |
| `renderPage(manifest, { sizes? })` | the page HTML |
| `buildPage({ manifest, out })` | `Promise<{ file, warnings }>`; `manifest` is an object or a file path |
| `startReviewServer({ dir, basePath?, port?, host?, allowedHosts?, onRequest? })` | `Promise<{ server, host, port, url, close() }>`, listening |
| `createReviewApi({ dir, basePath?, manifestFile? })` | a `before` hook for `@uppercut-labs/static-file-server` that answers the API routes |
| `validateSubmission(manifest, body)` | `{ ok: true, submission }` or `{ ok: false, problems }` |
| `hasOtherChoice(question)`, `hasComment(question)` | whether a question has the "Something else" choice, and a comment box |
| `readAnswers(dir)` | `Promise` of the contents of `answers.json`, or `null` |
| `AnswersStore` | `submit(pageId, submission)` and `archive(pageId)` on a folder, one change at a time |
| `validateIndex(pages)`, `sortIndex(pages)`, `renderIndex(pages, { title? })` | the checked list, `{ open, archived }` ordered newest first, and the index HTML |
| `buildIndex({ pages, out, title? })` | `Promise<{ file, count }>`; `pages` is a list, a file or a folder |

An index entry is `{ id, title, url, host?, created?, updated?, status?, archived? }`, with dates in ISO 8601. Other fields are ignored, so a registry can keep more in each file.

Depends on `@uppercut-labs/static-file-server`, `@uppercut-labs/read-body-with-size-limit` and `@uppercut-labs/security-headers`. Node 18 or later.

## Changelog

### 1.3.0

- The page keeps unsent answers in the browser as the owner types and restores them on the next load, with a sentence that says so and a button to discard them. See [Unsent answers](#unsent-answers) for what happens after a send from another device, an archive, a rebuild, or when storage is blocked or full.
- Text typed before the saved answers finish loading is no longer overwritten by them.
- An archived page no longer describes unsent edits as answers that were sent.
- The manifest, the API and `answers.json` are unchanged. Rebuild a page with `build` to add this to it. A page still served by a version before 1.2.0 needs its server restarted on the new version too, because an older server refuses the `other` and `comments` fields the page sends.

### 1.2.0

- Questions take an optional `number`, shown as "Question 6" above the prompt. The author sets it from the project's running total; the kit never computes or renumbers it, and rejects a repeat within one page.
- `choice` and `multi` questions end with a "Something else" choice that opens a text box. It saves as the answer value `other` plus the text in a new `other` map. Turn it off for one question with `allowOther: false`. An option you already named `other` is used as that choice.
- Every question has a comment box, saved in a new `comments` map by question id, whether or not an option is picked. A comment can override the picked option. Turn it off with `allowComment: false`; `text` questions have none unless `allowComment: true`.
- Items take `verdict: false` for work that only informs: no Approve or Needs changes, the comment box stays, and the API refuses a verdict for it. Items without the field render and save as before, plus a Clear verdict button that appears once a verdict is picked, because a radio button cannot otherwise be unpicked.
- `answers.json`, `answers.jsonl` and `POST api/answers` gain `other` and `comments`. Both are always written, as `{}` when empty, and filled in as `{}` when an older file is read. Every other field is unchanged, so manifests and readers written for 1.1.1 keep working. A manifest option with the value `other` now gets the text box.

### 1.1.1

- The page speaks to the owner as the agent. The note under each item asks "What would you like me to change?" An empty page says the agent has nothing for the owner to review. Archiving says that after the owner archives the page, the agent will not take more answers. The archived banner dates that archive on its own, and says separately when the owner last sent answers. Unsent edits are called the owner's edits, so they stay distinct from a Needs changes verdict.
- The manifest example names the cuts and says that approving a cut means the agent will publish it. Option labels and the suggested title stay in the voice they already had.
- Approve, Needs changes, the values `approved` and `changes`, the API routes, and `answers.json` stay as they are.
