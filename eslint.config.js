import js from '@eslint/js'
import tsPlugin from '@typescript-eslint/eslint-plugin'
import tsParser from '@typescript-eslint/parser'
import prettierPlugin from 'eslint-plugin-prettier'
import prettierConfig from 'eslint-config-prettier'

const nodeGlobals = {
  console: 'readonly',
  process: 'readonly',
  Buffer: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  Request: 'readonly',
  Response: 'readonly',
  ReadableStream: 'readonly',
  fetch: 'readonly',
  structuredClone: 'readonly',
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  __dirname: 'readonly',
  __filename: 'readonly',
  NodeJS: 'readonly',
}

export default [
  js.configs.recommended,
  {
    ignores: [
      '**/dist/**',
      'docs-site/**',
      '**/node_modules/**',
      '**/.nuxt/**',
      '**/.output/**',
      'pnpm-lock.yaml',
      // Deliberately minimal app sources for the Docker template e2e; some use
      // JSX and are not part of the repository's TypeScript build.
      'packages/app-build/test/fixtures/apps/**',
      // Generated from templates/*/template.yaml by scripts/templates/generate.mjs.
      'apps/plane/src/containerTemplates.generated.ts',
    ],
  },
  {
    files: ['**/*.mjs', '**/*.js'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'module', globals: nodeGlobals },
  },
  {
    // scripts/ are type-checked by TypeScript (scripts/tsconfig.json, checkJs).
    // Use the TypeScript parser and leave identifier/global resolution to tsc
    // so the JS-only no-undef assumption does not disagree with checked types.
    files: ['scripts/**/*.mjs', 'scripts/**/*.js'],
    ignores: ['scripts/test/**'],
    languageOptions: {
      parser: tsParser,
      parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
      globals: nodeGlobals,
    },
    plugins: { '@typescript-eslint': tsPlugin },
    rules: {
      'no-undef': 'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
      globals: nodeGlobals,
    },
    plugins: { '@typescript-eslint': tsPlugin, prettier: prettierPlugin },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      ...prettierConfig.rules,
      'no-undef': 'off',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-require-imports': 'error',
      'prettier/prettier': 'error',
    },
  },
]
