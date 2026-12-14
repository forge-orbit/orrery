import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import { spock } from "vitest-spock/node";

export default defineConfig({
  plugins: [
    spock({
      rootDir: resolve(import.meta.dirname, "../.."),
    }),
  ],
});
