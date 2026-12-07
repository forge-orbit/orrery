import { appendFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const ADMIN_EMAIL = "admin@orrery.test";
export const ADMIN_PASSWORD = "browser-checked-admin-password";

// fileURLToPath, not .pathname: the latter breaks on Windows ("/C:/...").
const secretsUsed = fileURLToPath(new URL("./.secrets-used", import.meta.url));

export const recordSecret = (value: string) => appendFile(secretsUsed, `${value}\n`, "utf8");
