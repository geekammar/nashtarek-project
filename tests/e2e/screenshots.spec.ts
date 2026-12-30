import { expect, test } from '@playwright/test';

const PAGES = [
  { route: '/orders', slug: 'orders', heading: 'طلباتي' },
  { route: '/my-groups', slug: 'my-groups', heading: 'مجموعاتي' },
  { route: '/account', slug: 'account', heading: 'حسابي' },
  { route: '/preview/group', slug: 'preview-group', heading: 'عبوات تنظيف سعة ٥ لتر' },
] as const;

for (const { route, slug, heading } of PAGES) {
  test(`captures a full-page screenshot of ${route}`, async ({ page }, testInfo) => {
    await page.goto(route);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
    await page.screenshot({
      path: `test-results/screenshots/${slug}-${testInfo.project.name}.png`,
      fullPage: true,
    });
  });
}
