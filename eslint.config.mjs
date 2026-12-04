// Flat config. This file is .mjs on purpose: package.json has no "type" field,
// so a plain eslint.config.js would be read as CommonJS and `import` would fail.
//
// SiddTify runs two very different environments from one repo, and telling them
// apart is the whole point of this file. A single global set would either miss
// __dirname in the main process or miss window in the renderer - and a linter
// that cries wolf gets switched off, so these stay separate.
//
// Deliberately NOT extending js.configs.recommended: that pulls in ~50 style
// and correctness rules, none of which this codebase has ever been measured
// against. The two rules below are the ones that were actually missing, and a
// report nobody reads is not a safety net.
import globals from 'globals';

// JSX lives under parserOptions, not directly under languageOptions.
const JSX_PARSER = { parserOptions: { ecmaFeatures: { jsx: true } } };

/**
 * Warn, never error: no-unused-vars is noisy on a codebase that has never been
 * linted, and none of it should be able to stop a build.
 *
 *   after-used          only a trailing unused parameter is reported; earlier
 *                       ones cannot simply be deleted without changing the
 *                       call sites.
 *   ignoreRestSiblings  `const { cover, ...rest } = song` is the omit idiom:
 *                       `cover` has to be named in order to be dropped, so
 *                       reporting it is noise. coverLookup.js uses it.
 *   ^React$             webpack.config.js runs @babel/preset-react with no
 *                       options, which is the CLASSIC runtime, so <div />
 *                       compiles to React.createElement and every JSX file must
 *                       import React even though the name never appears in the
 *                       source. Without this ignore ESLint reports 15 false
 *                       positives, and the fix someone reaches for is deleting
 *                       an import the renderer needs. Only meaningful in the
 *                       renderer block; harmless elsewhere.
 */
const UNUSED = ['warn', {
  args: 'after-used',
  argsIgnorePattern: '^_',
  varsIgnorePattern: '^React$',
  ignoreRestSiblings: true,
  caughtErrors: 'none'
}];

export default [
  {
    ignores: ['dist/**', 'node_modules/**', 'src-tauri/**', '*.config.js', '*.config.mjs']
  },

  {
    // Electron main process: Node, CommonJS, run directly by Electron.
    files: ['electron/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: { ...globals.node }
    },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': UNUSED
    }
  },

  {
    // Renderer: bundled by webpack, ES modules, browser APIs, JSX.
    files: ['src/**/*.{js,jsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      ...JSX_PARSER,
      globals: { ...globals.browser }
    },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': UNUSED
    }
  },

  {
    // Build scripts: run by node directly, ES modules.
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node }
    },
    rules: { 'no-undef': 'error' }
  }
];