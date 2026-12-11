/**
 * The play page's card-size counter in a real browser (UX sign-off, 11 Dec 2026): it follows typing in every card
 * field and in every fact, added and removed fact rows included, with the same count as the save
 * (lib/agent/play-limits.ts playCardChars); the note shows past 2,000; the counter turns red only over the limit, and
 * nothing is disabled then. Runs the real PlayForm from tests/fixtures/play-card-counter-harness.tsx (served by
 * tests/e2e/helpers/harness.ts), its server action stubbed. The save's refusal: tests/integration/play-card-limit.test.ts
 * and tests/unit/play-card-limit-editor.test.tsx.
 */
import { expect, test } from "@playwright/test";
import { startHarness, type Harness } from "./helpers/harness";
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";
import { playCardChars } from "@/lib/agent/play-limits";

let harness: Harness;

test.beforeAll(async () => {
  harness = await startHarness("tests/fixtures/play-card-counter-harness.tsx", ["components/sas/sas.css", "app/app/[account]/setup/playbook/playbook.css"], [
    { from: "app/app/[account]/setup/playbook/plays/[play]/actions", to: "tests/fixtures/play-form-actions-stub.ts" },
  ]);
});
test.afterAll(async () => { await harness?.close(); });

const NOTE = "Long cards are harder for the agent to follow in a live conversation.";
const fmt = (n: number) => `${n.toLocaleString("en-US")} / 4,000`;

test("the counter follows typing, added and removed facts; the note past 2,000", async ({ page }) => {
  await page.goto(harness.url);
  const count = page.locator("[data-card-count]");
  await expect(count).toHaveCount(0);
  await page.getByRole("button", { name: "Use my own card" }).click();
  const base = playCardChars(DEFAULT_PLAYS.locked_in, []);
  await expect(count).toHaveText(fmt(base));
  // Typing in a card field.
  const when = page.locator('textarea[name="play.locked_in.when"]');
  await when.fill("Short.");
  const base2 = playCardChars({ ...DEFAULT_PLAYS.locked_in, when: "Short." }, []);
  await expect(count).toHaveText(fmt(base2));
  // An added fact row, typed in, counts; removed, it no longer does.
  await page.getByRole("button", { name: "Add fact" }).click();
  await page.locator('textarea[name="play.locked_in.fact.0.text"]').fill("x".repeat(600));
  await expect(count).toHaveText(fmt(base2 + 600));
  for (let i = 1; i < 3; i++) {
    await page.getByRole("button", { name: "Add fact" }).click();
    await page.locator(`textarea[name="play.locked_in.fact.${i}.text"]`).fill("y".repeat(600));
  }
  await expect(count).toHaveText(fmt(base2 + 1800));
  await expect(page.locator("[data-card-note]")).toHaveText(NOTE);
  // Muted past 2,000.
  expect(await count.evaluate((el) => getComputedStyle(el).color)).toBe(await page.locator(".sas-small").first().evaluate((el) => getComputedStyle(el).color));
  await page.locator('[data-fact="2"] button').click();
  await expect(count).toHaveText(fmt(base2 + 1200));
  await expect(page.locator("[data-card-note]")).toHaveCount(0);
  // The announced container holds the note/error; the counter is outside it.
  await expect(page.locator('[aria-live="polite"] [data-card-count]')).toHaveCount(0);
});

test("a stored play over the limit: the counter red; nothing disabled", async ({ page }) => {
  await page.goto(`${harness.url}#stored=long`);
  const count = page.locator("[data-card-count]");
  await expect(count).toHaveAttribute("data-over", "");
  const n = Number((await count.textContent())!.split(" / ")[0].replace(/,/g, ""));
  expect(n).toBeGreaterThan(4000);
  const red = await count.evaluate((el) => getComputedStyle(el).color);
  const danger = await page.evaluate(() => { const s = document.createElement("span"); s.className = "sas-error"; document.querySelector(".sas-app")!.append(s); return getComputedStyle(s).color; });
  expect(red).toBe(danger);
  await expect(page.getByRole("button", { name: "Save to draft" })).toBeEnabled();
});
