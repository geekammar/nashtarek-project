import { expect, test } from '@playwright/test';
import { assertNoHorizontalOverflow, ROUTES } from './helpers';

for (const route of ROUTES) {
  test(`320px viewport renders ${route} without horizontal overflow`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 680 });
    await page.goto(route);
    await expect(page.getByRole('main')).toBeVisible();
    await assertNoHorizontalOverflow(page, `${route} @ 320px`);
  });

  test(`project viewport renders ${route} without horizontal overflow`, async ({ page }) => {
    await page.goto(route);
    await expect(page.getByRole('main')).toBeVisible();
    await assertNoHorizontalOverflow(page, `${route} @ project viewport`);
  });
}
