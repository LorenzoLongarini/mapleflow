import js from "@eslint/js";
import globals from "globals";

// TypeScript sources are checked by `tsc` in strict mode. ESLint covers the
// editor front end, which is plain browser JavaScript served as ES modules:
// `no-undef` is what catches a missing import there.
export default [
  {
    files: ["src/ui/static/**/*.js"],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: { ...globals.browser, lottie: "readonly" }
    },
    rules: {
      ...js.configs.recommended.rules,
      "no-unused-vars": ["error", { args: "after-used", argsIgnorePattern: "^_", caughtErrors: "none" }],
      "no-empty": ["error", { allowEmptyCatch: true }]
    }
  },
  {
    files: ["scripts/**/*.mjs", "eslint.config.js"],
    ...js.configs.recommended,
    languageOptions: { ecmaVersion: 2023, sourceType: "module", globals: globals.node }
  }
];
