import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['data/', 'dist/', '.cache/', 'coverage/', 'node_modules/', 'test/fixtures/'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2025, sourceType: 'module', globals: { ...globals.node } },
    rules: {
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true }],
      'no-empty': ['error', { allowEmptyCatch: true }]
    }
  },
  { files: ['public/**/*.js'], languageOptions: { globals: { ...globals.browser } } }
];
