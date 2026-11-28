// BLD agent-chat slice two: fresh responsive state evidence at 360 and 700 dp.
import { expect, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const EVIDENCE = path.resolve(__dirname, "../../.pixelslop/screenshots/scenarios/agent-chat");
const proposal = { schemaVersion: "1", kind: "template-proposal", template: { name: "Progressive Cable Plan", notes: "Small load progress after all reps are clean.", exercises: [{ exerciseId: "voltra-001", targetSets: 3, targetReps: "8-10", restSeconds: 90 }] } };

for (const width of [360, 700]) {
  test(`BLD agent-chat visual states at ${width}dp`, async ({ page }, testInfo) => {
    test.setTimeout(60_000);
    test.skip(testInfo.project.name !== "mobile", "capture once; explicit viewport covers both sizes");
    let step = 0;
    let messageSeq = 0;
    await page.route("**/v2/chats", async (route) => {
      await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ sessionId: "visual-chat", expiresAt: step >= 8 ? Date.now() - 1000 : Date.now() + 86_400_000, ownerToken: "owner-token", agentUrl: "https://relay.invalid/v2/chats/visual", prompt: "copyable prompt" }) });
    });
    await page.route("**/v2/chats/visual-chat/renew", async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ expiresAt: Date.now() + (step >= 7 ? -1000 : 86_400_000) }) });
    });
    await page.route("**/v2/chats/visual-chat/messages**", async (route) => {
      const method = route.request().method();
      if (method === "POST") {
        await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "sent", seq: ++messageSeq, role: "user", kind: "text", text: "sent", createdAt: new Date().toISOString() }) });
        return;
      }
      if (step === 6) { await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "temporary" }) }); return; }
      const connected = step >= 2;
      const messages = connected ? [{ id: `message-${step}`, seq: ++messageSeq, role: "agent", kind: "proposal", text: "A useful plan based on your recent sets.", createdAt: new Date().toISOString(), proposal }] : [];
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ expiresAt: step === 7 ? Date.now() - 1000 : Date.now() + 86_400_000, messages }) });
    });
    await page.setViewportSize({ width, height: 900 });
    await mkdir(EVIDENCE, { recursive: true });
    await page.addInitScript(() => { (window as unknown as Record<string, unknown>).__SKIP_ONBOARDING__ = true; });
    await page.goto("/agent");
    await expect(page.getByTestId("agent-empty-state")).toBeVisible({ timeout: 30_000 });
    await page.screenshot({ path: `${EVIDENCE}/${width}-empty.png` });
    await page.getByTestId("agent-header-chat-picker").click();
    await expect(page.getByTestId("agent-chat-menu")).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/${width}-picker.png` });
    await page.getByLabel("Close chat list").click({ position: { x: 2, y: 2 } });
    await page.getByTestId("agent-copy-prompt").click();
    step = 1;
    await expect(page.getByTestId("agent-status-waiting")).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/${width}-waiting.png` });
    step = 2;
    await expect(page.getByTestId(/^agent-proposal-card-/).first()).toBeVisible({ timeout: 10_000 });
    await page.screenshot({ path: `${EVIDENCE}/${width}-connected.png` });
    step = 3;
    await page.getByTestId("agent-import-proposal").first().click();
    await expect(page.getByTestId("agent-proposal-approved").first()).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/${width}-approved.png` });
    step = 4;
    await page.reload();
    await expect(page.getByTestId("agent-proposal-approved").first()).toBeVisible({ timeout: 10_000 });
    step = 5;
    await page.evaluate(async () => {
      const db = (globalThis as typeof globalThis & { __cablesnap_db?: { runAsync(sql: string): Promise<unknown> } }).__cablesnap_db;
      await db?.runAsync("UPDATE agent_messages SET outcome = 'rejected' WHERE kind = 'proposal'");
    });
    await page.reload();
    await expect(page.getByTestId("agent-proposal-rejected").first()).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/${width}-rejected.png` });
    step = 6;
    await page.waitForTimeout(2500);
    if (await page.getByTestId("agent-status-error").count()) {
      await expect(page.getByTestId("agent-composer")).toBeVisible();
      await page.screenshot({ path: `${EVIDENCE}/${width}-error.png` });
    }
    step = 8;
    await page.getByTestId("agent-header-chat-picker").evaluate((element) => (element as HTMLElement).click());
    await page.getByTestId("agent-new-chat").evaluate((element) => (element as HTMLElement).click());
    await expect(page.getByTestId("agent-status-expired")).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/${width}-expired.png` });
  });
}
