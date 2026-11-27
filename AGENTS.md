# AGENTS.md

Contributor and agent notes for this template. `readme.md` is the user-facing documentation and the
source of truth for what someone picking this up needs; this file holds the detail behind it — how
the build guard works, how the Duktape limits were established, and the workflows that are only
worth reading once.

Keep the two in step. When a claim here changes, check whether `readme.md` says the same thing, and
the other way round.

## What this repo is

A template: write a script in `src/main.ts`, and Rollup + Babel bundle it into one ES5 file for
[Duktape](https://github.com/svaarala/duktape), the engine MX Simulator ships. `src/entry.ts` loads
the polyfills and then `main.ts`. `legacy/` is the original pre-TypeScript script, kept for
reference only: nothing imports it, and it sits outside `src/`, so it is not bundled, type-checked or
format-checked.

## Layout

- `src/entry.ts` — the Rollup input in `rollup.config.mjs`; imports `src/polyfills/*`, then
  `src/main.ts`.
- `src/polyfills/` — one file per built-in group, all imported by `entry.ts`. A new polyfill is
  three edits: the polyfill itself, the import in `entry.ts`, and the matching `lib` entry in
  `tsconfig.json`. Only add `lib` entries for methods that are actually polyfilled, so `tsc` cannot
  suggest something Duktape lacks at runtime.
- `src/types/*.d.ts` — declarations for the global `mx` and `mxserver` APIs.
- `scripts/rollup-duktape-guard.mjs` — the build guard, see below. It has its own
  `scripts/tsconfig.json` (JavaScript checked through `checkJs`), and `npm run typecheck` chains that
  project with the root one.
- `rollup.config.mjs` — Babel (`@babel/preset-env` targeting `ie 11` as an ES5 proxy, plus
  `preset-typescript`), terser only when `NODE_ENV=production`, then the guard.
- `tests/` — Vitest. Its own `tsconfig.json` targets `ESNext`, because tests run on Node rather than
  Duktape; `tests/setup.ts` installs the `mx` / `mxserver` mocks as globals.
- `dist/frills.js` — build output, and the guard's default file.
- `core-js` is a devDependency but imported nowhere: this template deliberately does not use it.

## Commands

```bash
npm run build        # dev bundle, readable
npm run build:prod   # minified via terser
npm run watch        # rebuild on save
npm run check:build  # run the guard over dist/frills.js without building
npm run typecheck    # root project + scripts/ project
npm test -- --run    # one-shot; plain `npm test` starts watch mode
```

## Build guard

`scripts/rollup-duktape-guard.mjs` is registered in `rollup.config.mjs` after
`production && terser()`, and hooks `generateBundle` with `order: 'post'`, so it inspects the final
code. It calls `this.error()`, which means Rollup never writes the output: a rejected build leaves
the previous `dist/frills.js` byte-identical. It runs for `build`, `build:prod` and `watch` alike.
The message is prefixed `check-dist:` either way, followed by `file:line  match  — reason`, capped
at 20 findings with an `... and N more` tail.

Eleven textual rules, in file order:

| Match                                         | Why it fails in Duktape                                             |
| --------------------------------------------- | ------------------------------------------------------------------- |
| `WeakMap`, `WeakSet`, `Promise`               | not defined                                                         |
| `Symbol(`                                     | `Symbol` cannot be called                                           |
| `_classPrivate*`, `_classStaticPrivate*`      | what `#private` members compile into                                |
| `_superPropGet`                               | `super.method()`, i.e. `Reflect.get` with a receiver                |
| `Reflect.get.bind(`                           | the same call, and the only form terser cannot rename               |
| BigInt literals                               | no transform downlevels the `n`; a parse error kills the whole file |
| `Symbol.toPrimitive`                          | `Symbol` is undefined, so the read throws before any guard above it |
| `RegExp("…", "flags")` with flags off `g i m` | Duktape accepts only those three flags                              |
| `(?<=`, `(?<!`                                | no Babel transform, and a parse error in Duktape                    |

Carve-outs, each of which was needed to let a working build through:

- A match preceded by `typeof ` is skipped. Babel's own helpers test globals that way, and it is
  what `readme.md` tells users not to rely on for detection.
- `Symbol` is rejected only as a call. Destructuring, spread and `for...of` emit `[Symbol.iterator]`
  lookups guarded by a `typeof` check, so rejecting every mention would fail almost every build.
- `Symbol.toPrimitive` is allowed inside Babel's `_toPrimitive` helper, which reads it
  unconditionally but returns early for non-objects, so string keys never reach it. The helper is
  recognised by its error string, `@@toPrimitive must return a primitive value`, within 400
  characters of the match; terser keeps that string. Without this carve-out the template's own
  build fails.
- Named groups (`(?<name>`) are deliberately not flagged: Babel rewrites them, and the helper it
  produces is caught by the `WeakMap` rule.

Known blind spots, both stated in the readme:

- Regexp flags held in a variable (`new RegExp(pattern, flags)`) are invisible here and to Babel;
  they only exist at runtime.
- The BigInt pattern is a text match, so a string literal containing something like `123n` is
  flagged. It errs toward failing loudly.

Minified builds rename the helpers, so the helper-name rules find nothing in `build:prod`; the
global and `Reflect.get.bind(` rules still cover the same hazards, and only the naming differs. Each
rule is a `{ reason, pattern, skip }` object — a `Rule` typedef, checked because
`scripts/tsconfig.json` has `checkJs` — so adding one is a single array entry plus, where it needs
one, a `skip(source, index)` predicate.

`npm run check:build [file]` runs the same `findProblems` over an existing bundle (default
`dist/frills.js`), exits 1 with the same output, and 1 again if the file cannot be read.

## Duktape limits: where the claims come from

Everything under "ES5 / Duktape Considerations" in `readme.md` was measured in game, not inferred
from Duktape's documentation: MX Simulator `2026-05-14-1684` reporting Duktape 2.20.0, a `Mintop`
server running a Babel-compiled `frills.js` built from a probe file, 26 constructs and 53 probes,
with errors read from `~/.mxsimulator/lastlog.txt` (2026-11-27). Re-probing the same way is how to
settle an argument about those tables.

Two findings shaped the code:

- **One failure kills the whole file.** A load-time `ReferenceError` from `WeakMap`, or a parse
  error from `123n`, means no script runs at all. That is why the guard is a build failure rather
  than a warning.
- **`typeof` is not a feature test here.** `transform-typeof-symbol` rewrites `typeof x` into
  `_typeof(x)`, which evaluates `x` first, so `typeof WeakMap` throws instead of returning
  `"undefined"`. Feature-detect inside a `try`, as the readme shows.

## Auto-build on save

`npm run watch` rebuilds whenever a file changes; it is already in `package.json`.

### Option 1: Rollup watch mode (any editor)

Run this in your terminal and leave it running:

```bash
npm run watch
```

### Option 2: VS Code task on save

If you're using VS Code you can make it run the build automatically on every save without keeping a
terminal open yourself.

1. Create `.vscode/tasks.json` in your project root:

```json
{
    "version": "2.0.0",
    "tasks": [
        {
            "label": "Watch & Build",
            "type": "shell",
            "command": "npm run watch",
            "isBackground": true,
            "problemMatcher": [],
            "runOptions": {
                "runOn": "folderOpen"
            }
        }
    ]
}
```

2. When VS Code asks _"This folder has tasks configured to run automatically"_, click **Allow**.

The watch task will start automatically whenever you open the project folder and rebuild on every
save.

### Option 3: VS Code + Trigger Task on Save extension

If you want more control, install the [Trigger Task on
Save](https://marketplace.visualstudio.com/items?itemName=Gruntfuggly.triggertaskonsave) extension,
then add this to your `.vscode/settings.json`:

```json
{
    "triggerTaskOnSave.tasks": {
        "Watch & Build": ["src/**/*.ts"]
    }
}
```

This only triggers the build when files inside `src/` change, ignoring unrelated edits.

## Working on this repo

- Keep changes behaviour-neutral when refactoring: the suite passes before and after, and each step
  is small enough to review on its own.
- `npm run format` only covers `src/**/*.{js,ts}`. `readme.md` and this file are hand-wrapped but
  Prettier-clean, so check them with `npx prettier --check readme.md AGENTS.md`.
- A change to the guard or to a Duktape finding usually needs an edit in three places: the rule or
  the tables, `readme.md`, and this file.
