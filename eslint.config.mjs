import { defineConfig } from 'eslint/config';
import typescriptEslint from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import js from '@eslint/js';
import { FlatCompat } from '@eslint/eslintrc';
import globals from 'globals';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const compat = new FlatCompat({
    baseDirectory: __dirname,
    recommendedConfig: js.configs.recommended,
    allConfig: js.configs.all,
});

export default defineConfig([
    {
        extends: compat.extends(
            'eslint:recommended',
            'plugin:@typescript-eslint/eslint-recommended',
            'plugin:@typescript-eslint/recommended',
        ),

        plugins: {
            '@typescript-eslint': typescriptEslint,
        },

        languageOptions: {
            parser: tsParser,
            globals: { ...globals.node },
        },

        rules: {
            // electron-store and friends are CommonJS; the codebase uses require() for them
            '@typescript-eslint/no-require-imports': 'off',
            'no-empty': ['error', { allowEmptyCatch: true }],
        },
    },
    {
        // the renderer runs in the browser
        files: ['src/app/**/*.{ts,tsx}'],
        languageOptions: {
            globals: { ...globals.browser },
        },
    },
    {
        // AudioWorklet scope; its globals are declared in the file
        files: ['src/app/pitch-worklet.js', 'src/app/loudness-worklet.js', 'src/app/limiter-worklet.js'],
        languageOptions: {
            sourceType: 'script',
        },
    },
]);
