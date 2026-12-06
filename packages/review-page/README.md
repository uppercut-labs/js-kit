# @uppercut-labs/review-page

Builds a phone-friendly review page from a JSON manifest and serves it with a small API that saves the reviewer's answers to JSON files beside the page. A page shows videos, images, audio, links and downloadable files. The reviewer marks each item Approve or Needs changes, adds a note, answers any questions at the top, and presses Send once. Whoever made the page reads the answers back from `answers.json`.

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
  "summary": "Three cuts for the launch post. Pick the ones that go up.",
  "questions": [
    {
      "id": "post",
      "prompt": "Which clips go up?",
      "type": "multi",
      "options": [
        { "value": "intro", "label": "Intro cut", "detail": "0:45" },
        { "value": "demo", "label": "Demo cut" }
      ],
      "default": ["intro"]
    },
    {
      "id": "opening",
      "prompt": "Which opening goes in the launch post?",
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
    { "id": "day", "prompt": "Which day?", "type": "choice", "options": [{ "value": "mon", "label": "Monday" }, { "value": "tue", "label": "Tuesday" }] },
    { "id": "notes", "prompt": "Anything else", "type": "text" }
  ],
  "items": [
    {
      "id": "intro",
      "kind": "video",
      "title": "Intro cut",
      "src": "intro.mp4",
      "poster": "intro.jpg",
      "status": "Ready to post",
      "facts": ["0:45", "1080x1920", "60 fps"],
      "downloads": [{ "label": "Without music", "src": "versions/intro-dry.mp4" }],
      "sections": [
        { "heading": "Suggested title", "text": "What the launch looks like", "copy": true },
        { "heading": "On screen", "table": [["At", "Shows"], ["0:10", "Sign-in"], ["0:30", "Dashboard"]] },
        { "heading": "Notes", "list": ["Captions burned in", "Music at -14 LUFS"] }
      ]
    },
    { "id": "site", "kind": "link", "title": "Preview site", "href": "https://preview.example.com/" },
    { "id": "pack", "kind": "file", "title": "Project files", "src": "project.zip" }
  ],
  "footer": "Cut from the launch recordings."
}
```

| Field | Meaning |
| --- | --- |
| `id` | Lowercase letters, digits and hyphens. Usually the URL path the page is published under |
| `title`, `summary`, `footer` | Page heading, the paragraph under it, and a closing line |
| `questions[]` | Shown first. `type` is `choice` (one option), `multi` (any options) or `text`. `choice` and `multi` need `options` with `value` and `label` (and an optional `detail` line). `default` preselects a value (`choice`, `text`) or a list (`multi`) |
| `questions[].sections[]` | Information shown between the prompt and the answer controls, in the same shape as `items[].sections[]` |
| `questions[].media[]` | Videos and images shown between the prompt and the answer controls, after any sections: `kind` (`video` or `image`), `src`, and optional `poster` (videos), `alt` (images; the caption, then the prompt, is used when it is missing) and `caption`, shown under it. One per row on a phone, two per row from about 720 px wide. A question with media spans the full width of the page |
| `items[]` | One card each. `kind` is `video`, `image`, `audio`, `link` or `file` |
| `items[].src` | The media or file. Every kind except `link` needs it |
| `items[].href` | For `link` items: an `http` or `https` URL, opened in a new tab |
| `items[].poster` | Video poster image |
| `items[].alt` | Image description; the title is used when it is missing |
| `items[].size` | For `file` items: bytes, or text such as `142 MB`. Read from the file when left out |
| `items[].status`, `facts[]` | A status line and short facts such as length and resolution |
| `items[].downloads[]` | Extra files: `label`, `src` and an optional `size` |
| `items[].sections[]` | A `heading` with `text` (and `copy: true` for a Copy button), a `list`, or a `table` whose first row is the header |

Answer options are plain text, so a question can word its choices however it needs ("Keep the long opening", "Hold for a week"); Approve and Needs changes are only the item verdicts.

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
| `POST api/answers` | Takes `{ verdicts: { itemId: "approved" \| "changes" }, notes: { itemId: text }, answers: { questionId: value } }`. A `choice` answer is one option value, a `multi` answer a list of option values, a `text` answer text. Saves it as the latest answers and returns `{ answers }` |
| `POST api/archive` | Marks the page archived (empty body or `{}`) and returns `{ answers }`. The page then shows an archived banner with the last answers, read-only |

A bad body, an unknown item or question id, or a value of the wrong type gets 400 with `{ error }` naming the problem. Answers sent to an archived page get 409. Other methods get 405.

Each send replaces the latest answers in `answers.json` (written to a temporary file and renamed, so it is never half written) and appends a line to `answers.jsonl`, the full record:

```json
{
  "page": "launch-clips",
  "sentAt": "2026-11-29T15:04:05.000Z",
  "verdicts": { "intro": "approved", "site": "changes" },
  "notes": { "site": "The menu overlaps the logo on a phone." },
  "answers": { "post": ["intro"], "day": "mon", "notes": "" },
  "archived": false,
  "archivedAt": null
}
```

The server does not serve `answers.json`, `answers.jsonl` or dot files as static files. It reads `review.json` on every request, so rebuilding the page needs no restart.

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
| `readAnswers(dir)` | `Promise` of the contents of `answers.json`, or `null` |
| `AnswersStore` | `submit(pageId, submission)` and `archive(pageId)` on a folder, one change at a time |
| `validateIndex(pages)`, `sortIndex(pages)`, `renderIndex(pages, { title? })` | the checked list, `{ open, archived }` ordered newest first, and the index HTML |
| `buildIndex({ pages, out, title? })` | `Promise<{ file, count }>`; `pages` is a list, a file or a folder |

An index entry is `{ id, title, url, host?, created?, updated?, status?, archived? }`, with dates in ISO 8601. Other fields are ignored, so a registry can keep more in each file.

Depends on `@uppercut-labs/static-file-server`, `@uppercut-labs/read-body-with-size-limit` and `@uppercut-labs/security-headers`. Node 18 or later.
