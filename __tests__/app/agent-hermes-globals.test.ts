// BLD agent-chat AC9: branch-added app code must not rely on web-only globals in Hermes.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const appRoots = ["app", "components", "hooks", "lib", "shared"];

test("BLD agent-chat AC9 changed app code contains no bare crypto or unavailable browser stream globals", () => {
  const changed = execFileSync("git", ["diff", "--name-only", "a181bb71"], { encoding: "utf8" })
    .trim().split("\n").filter((file) => /\.(?:ts|tsx)$/.test(file) && appRoots.some((root) => file.startsWith(`${root}/`)));
  for (const file of changed) {
    const source = fs.readFileSync(path.join(process.cwd(), file), "utf8");
    expect(source).not.toMatch(/\bcrypto\.(?:randomUUID|getRandomValues|subtle)\b/);
    expect(source).not.toMatch(/\b(?:EventSource|ReadableStream|TextEncoder|TextDecoder|structuredClone)\b/);
  }
});
