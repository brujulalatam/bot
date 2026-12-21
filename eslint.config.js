import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // security-rules/ holds deliberately vulnerable test files for the Opengrep rules.
  { ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', 'contracts/**', 'security-rules/**', 'test/fixtures/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['./*', '../*'],
              message: 'Use the @/ alias (or @test/ in tests), never relative imports.',
            },
          ],
        },
      ],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
);
