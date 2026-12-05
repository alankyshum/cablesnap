import { expect, test } from "@playwright/test";
import path from "node:path";

const OUT_DIR = path.resolve(__dirname, "../../.pixelslop/screenshots/scenarios/progress-muscles-layout");

test.describe("@scenario progress muscles responsive layout", () => {
  // eslint-disable-next-line no-empty-pattern -- Playwright 1.59 requires a destructured fixtures argument.
  test.beforeAll(({}, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "Single seeded browser run covers explicit phone and tablet widths");
  });

  test("tabs and muscle content fit phone widths without breaking tablet", async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as Record<string, unknown>;
      w.__SKIP_ONBOARDING__ = true;
    });

    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto("/progress?segment=muscles");
    await expect(page.getByText("No workouts this week. Complete a session to see muscle volume.")).toBeVisible({ timeout: 20_000 });

    for (const width of [360, 430, 768]) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 1024 });
      await page.waitForTimeout(100);

      const metrics = await page.evaluate(() => {
        const viewportWidth = document.documentElement.clientWidth;
        const tabs = Array.from(document.querySelectorAll('[role="tab"]')).map((tab) => {
          const rect = tab.getBoundingClientRect();
          return { left: rect.left, right: rect.right, width: rect.width };
        });
        const scroll = document.querySelector('[data-testid="muscle-volume-scroll"]') as HTMLElement | null;
        const contentCard = Array.from(document.querySelectorAll("div")).find((element) =>
          element.textContent?.includes("No workouts this week. Complete a session to see muscle volume."));
        const contentRect = contentCard?.getBoundingClientRect();
        return {
          viewportWidth,
          tabs,
          documentWidth: document.documentElement.scrollWidth,
          segmentClientWidth: scroll?.clientWidth ?? 0,
          segmentScrollWidth: scroll?.scrollWidth ?? 0,
          contentLeft: contentRect?.left ?? 0,
          contentRight: contentRect?.right ?? 0,
        };
      });

      expect(metrics.documentWidth).toBeLessThanOrEqual(metrics.viewportWidth + 1);
      expect(metrics.segmentScrollWidth).toBeLessThanOrEqual(metrics.segmentClientWidth + 1);
      for (const tab of metrics.tabs) {
        expect(tab.left).toBeGreaterThanOrEqual(0);
        expect(tab.right).toBeLessThanOrEqual(width + 1);
        expect(tab.width).toBeGreaterThan(44);
      }
      expect(metrics.contentRight).toBeLessThanOrEqual(width + 1);
      expect(metrics.contentLeft).toBeGreaterThanOrEqual(0);

      await page.screenshot({ path: path.join(OUT_DIR, `muscles-${width}.png`), fullPage: true });
    }
  });
});
