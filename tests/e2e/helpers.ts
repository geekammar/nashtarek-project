import { expect, type Page } from '@playwright/test';

export const ROUTES = ['/', '/orders', '/my-groups', '/account', '/preview/group'] as const;

export async function assertNoHorizontalOverflow(page: Page, label: string) {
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
    `${label}: document element must not overflow horizontally`,
  ).toBeLessThanOrEqual(overflow.document.clientWidth);
  expect(
    overflow.body.scrollWidth,
    `${label}: body must not overflow horizontally`,
  ).toBeLessThanOrEqual(overflow.body.clientWidth);
}
