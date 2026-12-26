# @uppercut-labs/typescript-config

Strict tsconfig presets for four kinds of project: a Node program, a published Node library, a browser app and a Cloudflare Worker. They share one set of safety flags, so a project states what it is and gets the rest.

## Install

```sh
npm install --save-dev @uppercut-labs/typescript-config
```

It needs TypeScript 5.8 or later in the project.

## Use

A Node program that runs its `.ts` files directly:

```json
{
  "extends": "@uppercut-labs/typescript-config/node.json",
  "include": ["src", "test"]
}
```

A published library. `tsc` writes `dist` beside this file, and `import "./other.ts"` comes out as `./other.js`:

```json
{
  "extends": "@uppercut-labs/typescript-config/library.json"
}
```

A browser app built with Vite:

```json
{
  "extends": "@uppercut-labs/typescript-config/browser.json",
  "compilerOptions": { "types": ["vite/client"] },
  "include": ["src"]
}
```

The strict set then finds, for example, an array read that may be empty:

```text
a.ts(2,14): error TS2322: Type 'string | undefined' is not assignable to type 'string'.
  Type 'undefined' is not assignable to type 'string'.
```

## Presets

| Preset | For | Adds to the base |
| --- | --- | --- |
| `base.json` | Any project that sets its own target and modules | The flags below |
| `node.json` | Node 22 or later, running TypeScript directly | ES2024, `NodeNext` modules, Node's types and no DOM, `erasableSyntaxOnly`, `.ts` in imports, no output |
| `library.json` | A Node package built with `tsc` | `node.json`, plus `src` to `dist` with declarations and `.ts` imports rewritten to `.js` |
| `browser.json` | A bundled browser app | ES2023 with the DOM, `Bundler` resolution, `react-jsx`, no Node types, no output |
| `worker.json` | A Cloudflare Worker | ES2024, `Bundler` resolution, `@cloudflare/workers-types`, no DOM, no output |

## What the base refuses

| Flag | Refuses |
| --- | --- |
| `strict` | `null` where a value is expected, untyped parameters and the rest of the strict family |
| `noUncheckedIndexedAccess` | Using `list[0]` as if it were always there |
| `exactOptionalPropertyTypes` | Writing `undefined` into a property that may only be left out |
| `noImplicitOverride` | Overriding a method without saying `override` |
| `noFallthroughCasesInSwitch` | A `case` that runs on into the next |
| `noImplicitReturns` | A function that returns a value on some paths only |
| `noPropertyAccessFromIndexSignature` | `words.apple` on a `Record<string, number>`; write `words["apple"]` |
| `verbatimModuleSyntax` | Importing a type without `import type` |

The base also sets `isolatedModules`, `moduleDetection: "force"`, `resolveJsonModule`, `forceConsistentCasingInFileNames` and `skipLibCheck`.

## Rules it keeps

- A list in your own file replaces the preset's list. To keep Node's types and add others, write `"types": ["node", "vitest/globals"]`.
- A Worker that generates its types with `wrangler types` sets `"types": []` and includes the generated file.
- The types packages (`@types/node`, `@cloudflare/workers-types`) belong to your project, at the version you run.
- A library that also runs in a browser adds `"lib": ["ES2024", "DOM"]`.

## Limits

- Unused names and formatting are left to a linter and a formatter. There is no ESLint or Prettier preset here.
- `@cloudflare/workers-types` declares `process` and `Buffer` whether or not the Worker turns on Node compatibility, so `worker.json` cannot refuse those two.
- `erasableSyntaxOnly` refuses `enum`, namespaces with code and constructor parameter properties. A project that has them sets it to `false`.

## Tests

```sh
npm install && npm test
```

Each flag has code that must fail with its own error, and the same code must pass once that one flag is off. Each preset compiles a small project that must pass and refuses another runtime's globals. Everything runs from the packed package under TypeScript 5.9.3, 6.0.3 and 7.1.2, and the library output and the Node program are run.

## License

MIT
