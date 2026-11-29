// BLD agent-chat AC9: branch-added app code must not rely on web-only globals in Hermes.
import fs from "node:fs";
import path from "node:path";
const changedAppFiles = [
  "app/(tabs)/agent.tsx",
  "components/agent-access/ProposalCard.tsx",
  "components/ui/bna-toast.tsx",
  "lib/db/agent-chat.ts",
];

test("BLD agent-chat AC9 changed app code contains no bare crypto or unavailable browser stream globals", () => {
  // Keep the source list explicit: CI checks out a shallow commit and cannot
  // reliably resolve the feature's original branch-local revision.
  for (const file of changedAppFiles) {
    const source = fs.readFileSync(path.join(process.cwd(), file), "utf8");
    expect(source).not.toMatch(/\bcrypto\.(?:randomUUID|getRandomValues|subtle)\b/);
    expect(source).not.toMatch(/\b(?:EventSource|ReadableStream|TextEncoder|TextDecoder|structuredClone)\b/);
  }
});
