#!/usr/bin/env node
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildIndex, buildPage } from './build.js';
import { ManifestError } from './manifest.js';
import { startReviewServer } from './server.js';

const HELP = `Usage:
  review-page build <review.json> --out <dir>
      Check the manifest and write <dir>/index.html and <dir>/review.json.
      Media paths in the manifest are relative to <dir>.

  review-page serve <dir> [--base /<id>] [--port <n>] [--host <name>] [--allow-host <name>]...
      Serve the page, its media (with range requests) and its API on 127.0.0.1.
      --base        URL prefix, for example /starter-shorts (default: the root)
      --port        Port to listen on (default 8080, 0 picks a free port)
      --host        Interface to bind (default 127.0.0.1)
      --allow-host  Accept requests for this Host name; repeat for more.
                    Loopback names are always accepted once any is given.

  review-page index <pages.json | folder> --out <dir> [--title <text>]
      Write <dir>/index.html listing review pages: open pages newest first,
      archived pages in their own section.

  review-page --help
`;

function fail(message: string): number {
  process.stderr.write(`${message}\n\nRun review-page --help for usage.\n`);
  return 2;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === '-h' || command === '--help' || command === 'help') {
    process.stdout.write(HELP);
    return command === undefined ? 2 : 0;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        out: { type: 'string', short: 'o' },
        base: { type: 'string' },
        port: { type: 'string', short: 'p' },
        host: { type: 'string' },
        'allow-host': { type: 'string', multiple: true },
        title: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    return fail((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (positionals.length !== 1) return fail(`${command} takes exactly one path.`);
  const target = positionals[0]!;

  if (command === 'build') {
    if (!values.out) return fail('build needs --out <dir>.');
    const result = await buildPage({ manifest: target, out: values.out });
    for (const warning of result.warnings) process.stderr.write(`warning: ${warning}\n`);
    process.stdout.write(`Wrote ${result.file}\n`);
    return 0;
  }

  if (command === 'index') {
    if (!values.out) return fail('index needs --out <dir>.');
    const result = await buildIndex({ pages: target, out: values.out, title: values.title });
    process.stdout.write(`Wrote ${result.file} (${result.count} ${result.count === 1 ? 'page' : 'pages'})\n`);
    return 0;
  }

  if (command === 'serve') {
    const port = values.port === undefined ? 8080 : Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) return fail(`Invalid port: ${values.port}`);
    const running = await startReviewServer({
      dir: target,
      basePath: values.base,
      port,
      host: values.host,
      allowedHosts: values['allow-host'],
    });
    const base = (values.base ?? '').split('/').filter(Boolean).join('/');
    process.stdout.write(`Serving ${path.resolve(target)} at ${running.url}/${base === '' ? '' : `${base}/`}\n`);
    const stop = () => {
      void running.close().then(() => process.exit(0));
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return -1;
  }

  return fail(`Unknown command: ${command}`);
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof ManifestError || error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
