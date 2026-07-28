// @ts-check
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: ["dist/**", "site/**", "node_modules/**", "catalog/**"],
  },
  {
    files: ["src/fingerprint/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*"],
              message:
                "src/fingerprint must stay environment-agnostic: no node:* imports.",
            },
          ],
          paths: [
            {
              name: "fs",
              message:
                "src/fingerprint must stay environment-agnostic: no node:* imports.",
            },
            {
              name: "path",
              message:
                "src/fingerprint must stay environment-agnostic: no node:* imports.",
            },
          ],
        },
      ],
    },
  },
);
