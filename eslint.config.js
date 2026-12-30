import js               from '@eslint/js'
import { defineConfig } from 'eslint/config'

import { rules, globals } from './scripts/eslint.rules.js'

export default defineConfig([
    {
        ignores: [
            'node_modules/**',
            '.claude/**', // the worktrees hold copies of this repo
            './scripts/eslint.rules.js',
        ],
    },
    {
        rules,
        plugins: { js },
        extends: [ 'js/recommended' ],
        files  : [
            'apps/**/*.js',
            'packages/**/*.js',
            'scripts/**/*.js',
            'test/**/*.js',
        ],
        languageOptions: {
            globals: globals.node
        },
    },
    {
        rules,
        plugins: { js },
        extends: [ 'js/recommended' ],
        files  : [
            'client/**/*.js',
        ],
        languageOptions: {
            globals: globals.browser
        },
    },
])
