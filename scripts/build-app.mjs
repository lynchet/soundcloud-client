// Bundles the renderer (src/app) into tsc/app and copies its static files.
import * as esbuild from 'esbuild';
import { cp, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const src = path.join(root, 'src', 'app');
const out = path.join(root, 'tsc', 'app');
const dev = process.argv.includes('--dev');

await mkdir(out, { recursive: true });
await Promise.all([
    cp(path.join(src, 'index.html'), path.join(out, 'index.html')),
    cp(path.join(src, 'pitch-worklet.js'), path.join(out, 'pitch-worklet.js')),
    cp(path.join(src, 'loudness-worklet.js'), path.join(out, 'loudness-worklet.js')),
    cp(path.join(src, 'limiter-worklet.js'), path.join(out, 'limiter-worklet.js')),
    cp(path.join(src, 'fonts'), path.join(out, 'fonts'), { recursive: true }),
]);

// styles: Tailwind with Polar's theme, compiled from the classes the components use
const tw = spawnSync(
    process.execPath,
    [
        path.join(root, 'node_modules', '@tailwindcss', 'cli', 'dist', 'index.mjs'),
        '-i',
        path.join(src, 'app.css'),
        '-o',
        path.join(out, 'app.css'),
        ...(dev ? [] : ['--minify']),
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] },
);
if (tw.status !== 0) process.exit(tw.status ?? 1);

await esbuild.build({
    entryPoints: { app: path.join(src, 'main.tsx') },
    outdir: out,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome140',
    jsx: 'automatic',
    jsxImportSource: 'preact',
    // fonts are copied as-is and referenced relative to app.css
    external: ['*.woff2'],
    minify: !dev,
    sourcemap: true,
    legalComments: 'none',
    logLevel: 'info',
});
