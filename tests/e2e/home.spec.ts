import { expect, test, type Page } from '@playwright/test';

async function assertArabicShell(page: Page) {
  await expect(page).toHaveTitle(/نشترك/);
  const html = page.locator('html');
  await expect(html).toHaveAttribute('lang', 'ar');
  await expect(html).toHaveAttribute('dir', 'rtl');
  const direction = await html.evaluate((el) => getComputedStyle(el).direction);
  expect(direction).toBe('rtl');

  const main = page.getByRole('main');
  await expect(main).toBeVisible();

  const headings = page.getByRole('heading', { level: 1 });
  await expect(headings).toHaveCount(1);
  await expect(headings).toHaveText('نشترك');

  await expect(page.getByText('معًا نشتري بقيمة أفضل.')).toBeVisible();
  await expect(page.getByText('المنصة قيد التطوير.')).toBeVisible();

  const overflow = await page.evaluate(() => ({
    document: {
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    },
    body: {
      scrollWidth: document.body.scrollWidth,
      clientWidth: document.body.clientWidth,
    },
  }));
  expect(
    overflow.document.scrollWidth,
    'document element must not overflow horizontally',
  ).toBeLessThanOrEqual(overflow.document.clientWidth);
  expect(
    overflow.body.scrollWidth,
    'body must not overflow horizontally',
  ).toBeLessThanOrEqual(overflow.body.clientWidth);
}

test('home renders the Arabic RTL shell', async ({ page }, testInfo) => {
  await page.goto('/');
  await assertArabicShell(page);
  await page.screenshot({
    path: `test-results/screenshots/home-${testInfo.project.name}.png`,
    fullPage: true,
  });
});
