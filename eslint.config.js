import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['node_modules/', 'dist/', '.aws-sam/', 'coverage/', '.remember/'] },
  js.configs.recommended,
  // Type-aware rules catch async mistakes such as a forgotten `await` inside a Lambda handler.
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    rules: {
      // Lambda handlers are async by contract (errors must become rejected promises), even
      // when a pure step such as calculate-total has nothing to await.
      '@typescript-eslint/require-await': 'off',
    },
  },
  // Plain JS config files are not part of tsconfig, so lint them without type information.
  { files: ['**/*.js'], ...tseslint.configs.disableTypeChecked },
  // Must stay last: turns off stylistic rules that would fight with Prettier.
  prettier,
);
