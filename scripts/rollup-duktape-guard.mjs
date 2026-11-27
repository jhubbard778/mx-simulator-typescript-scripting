#!/usr/bin/env node
/**
 * Fails the build when the bundle references something MX Simulator's Duktape
 * cannot run. Babel happily emits code that throws at load time in game, most
 * notably the WeakMap/WeakSet helpers behind `#private` class members.
 *
 * Two things are checked, because terser renames the third:
 *   - globals Duktape lacks (WeakMap, Promise, Symbol, ...) — never mangled
 *   - the member accesses Babel's helpers make (Reflect.get.bind) — never mangled
 *   - helper names (_classPrivateFieldGet, _superPropGet) — readable detail that
 *     only survives an unminified build; the two checks above still cover them
 *
 * Also caught, because Babel neither transforms nor reports them: regexp flags
 * outside g/i/m (a `/a/y` literal compiles to `new RegExp("a", "y")`, which throws
 * when it runs) and regexp lookbehind, which is a parse error in Duktape.
 *
 * `Symbol` is only rejected as a call (`Symbol(...)`): Babel's own helpers
 * contain `typeof Symbol` checks and `[Symbol.iterator]` lookups that run only
 * after those checks, so rejecting every mention would fail every build that
 * uses destructuring, spread or `for...of`.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Rejects a bundle that cannot run in Duktape before Rollup writes it, so a bad
 * build never replaces a working dist/frills.js. Runs on the final code, after
 * terser, in dev, production and --watch alike.
 *
 * @returns {import('rollup').Plugin}
 */
export const duktapeGuard = () => ({
    name: 'duktape-guard',
    generateBundle: {
        order: 'post',
        /**
         * @this {import('rollup').PluginContext}
         * @param {import('rollup').NormalizedOutputOptions} _options
         * @param {import('rollup').OutputBundle} bundle
         */
        handler(_options, bundle) {
            for (const [fileName, output] of Object.entries(bundle)) {
                if (output.type !== 'chunk') continue;

                const problems = findProblems(output.code);
                if (problems.length > 0) {
                    this.error(formatProblems(fileName, problems));
                }
            }
        },
    },
});

/** `typeof X` does not throw in plain JS, so it is a safe mention, not a use. */
const SAFE_PREFIX = /typeof\s+$/;

/**
 * Babel's `_toPrimitive` helper reads `Symbol.toPrimitive` without a guard, but
 * only after an early return for non-objects: keys that are strings never reach
 * it, so the expression is harmless in a bundle where every computed key is a
 * primitive. The helper carries this message and terser keeps it, which is how
 * the helper's own read is told apart from a hand-written one.
 */
const TO_PRIMITIVE_HELPER_MARKER = '@@toPrimitive must return a primitive value';

/**
 * @typedef {object} Rule
 * @property {string} reason why the match cannot run in Duktape
 * @property {RegExp} pattern what to look for in the bundle text
 * @property {(source: string, index: number) => boolean} [skip] extra escape hatch
 */

/** @type {Rule[]} */
const RULES = [
    { reason: 'WeakMap is not defined in Duktape', pattern: /(?<![\w$.])WeakMap\b/g },
    { reason: 'WeakSet is not defined in Duktape', pattern: /(?<![\w$.])WeakSet\b/g },
    { reason: 'Promise is not defined in Duktape', pattern: /(?<![\w$.])Promise\b/g },
    { reason: 'Symbol cannot be called in Duktape', pattern: /(?<![\w$.])Symbol\s*\(/g },
    {
        reason: 'private class members compile to WeakMap/WeakSet helpers',
        pattern: /_class(?:Private|StaticPrivate)[A-Za-z]*/g,
    },
    {
        reason: 'super.method() compiles to Reflect.get with a receiver, which Duktape rejects',
        pattern: /_superPropGet\b/g,
    },
    {
        // Terser renames `_superPropGet`/`_get`, but not the member access: this is the
        // one marker of super-property access that survives a minified build.
        reason: 'super.method() compiles to Reflect.get with a receiver, which Duktape rejects',
        pattern: /Reflect\.get\.bind\s*\(/g,
    },
    {
        // Nothing downlevels the `n` suffix, so Duktape rejects the whole file at load.
        // This also matches a string that happens to contain something like "123n".
        reason: 'BigInt literals are not valid syntax in Duktape, so nothing in the file runs',
        pattern:
            /(?<![\w$.])(?:0[xX][0-9a-fA-F](?:_?[0-9a-fA-F])*|0[oO][0-7](?:_?[0-7])*|0[bB][01](?:_?[01])*|\d(?:_?\d)*)n\b/g,
    },
    {
        // `Symbol` is undefined, so the property read throws ReferenceError before
        // any guard below it can run; only the early return in Babel's helper
        // (see TO_PRIMITIVE_HELPER_MARKER) makes that one occurrence safe.
        reason: 'Symbol is not defined in Duktape, so reading Symbol.toPrimitive throws',
        pattern: /Symbol\.toPrimitive/g,
        skip: (source, index) => {
            const marker = source.indexOf(TO_PRIMITIVE_HELPER_MARKER, index);
            return marker !== -1 && marker - index < 400;
        },
    },
    {
        // Duktape's RegExp takes only g, i and m. Babel turns a `/a/y` literal into
        // `new RegExp("a", "y")`, which throws when the line runs rather than at load,
        // so a sticky regexp would otherwise ship silently.
        // Dynamic flags (a variable) are invisible here and to Babel.
        reason: 'Duktape accepts only the g, i and m regexp flags, so this call throws SyntaxError',
        pattern: /\bRegExp\s*\([^,()]*,\s*(['"])([^'"]*)\1/g,
        skip: (source, index) => {
            const call = source.slice(index, source.indexOf(')', index) + 1);
            const flags = /,\s*(['"])([^'"]*)\1/.exec(call);
            return !flags || /^[gim]*$/.test(flags[2]);
        },
    },
    {
        // Lookbehind has no Babel transform, so it reaches Duktape verbatim and the
        // file fails to parse. As a string pattern it throws when the regexp is built.
        // Named groups (`(?<name>`) are not matched: Babel rewrites those, and the
        // WeakMap rule above catches the helper it rewrites them into.
        reason: 'regexp lookbehind has no Babel transform and is a SyntaxError in Duktape',
        pattern: /\(\?<=|\(\?<!/g,
    },
];

/**
 * @param {string} source bundle contents
 * @returns {{ line: number, text: string, reason: string }[]} findings, ordered by line
 */
export function findProblems(source) {
    const problems = [];

    for (const { reason, pattern, skip } of RULES) {
        for (const match of source.matchAll(pattern)) {
            const index = match.index ?? 0;
            if (SAFE_PREFIX.test(source.slice(Math.max(0, index - 10), index))) continue;
            if (skip?.(source, index)) continue;

            const line = source.slice(0, index).split('\n').length;
            problems.push({ line, text: match[0], reason });
        }
    }

    return problems.sort((a, b) => a.line - b.line);
}

/**
 * @param {string} file label used in the message (a path or an output file name)
 * @param {{ line: number, text: string, reason: string }[]} problems findings from findProblems
 */
export function formatProblems(file, problems) {
    const lines = [`check-dist: ${file} uses features that fail in Duktape:`];

    for (const { line, text, reason } of problems.slice(0, 20)) {
        lines.push(`  ${file}:${line}  ${text}  — ${reason}`);
    }

    if (problems.length > 20) {
        lines.push(`  ... and ${problems.length - 20} more`);
    }

    return lines.join('\n');
}

function main() {
    const file = process.argv[2] ?? 'dist/frills.js';

    let source;
    try {
        source = readFileSync(file, 'utf8');
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`check-dist: cannot read ${file} (${message})`);
        process.exit(1);
    }

    const problems = findProblems(source);
    if (problems.length === 0) {
        process.exit(0);
    }

    console.error(formatProblems(file, problems));
    process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main();
}
