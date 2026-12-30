import { expect, test } from '@playwright/test';

const THEME_KEY = 'nashtarek.theme';

async function selectTheme(page: import('@playwright/test').Page, label: string) {
  await page.getByLabel('المظهر').selectOption({ label });
}

test('theme control switches between system, light and dark', async ({ page }) => {
  await page.goto('/');
  const html = page.locator('html');
  await expect(html).not.toHaveAttribute('data-theme');

  await selectTheme(page, 'فاتح');
  await expect(html).toHaveAttribute('data-theme', 'light');

  await selectTheme(page, 'داكن');
  await expect(html).toHaveAttribute('data-theme', 'dark');

  await selectTheme(page, 'النظام');
  await expect(html).not.toHaveAttribute('data-theme');
});

test('theme preference persists across reload and navigation', async ({ page }) => {
  await page.goto('/');
  await selectTheme(page, 'داكن');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.evaluate((key) => window.localStorage.getItem(key), THEME_KEY)).resolves.toBe('dark');

  await page.reload();
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByLabel('المظهر')).toHaveValue('dark');

  await page.getByRole('navigation', { name: 'التنقل الرئيسي' }).getByRole('link', { name: 'طلباتي' }).click();
  await expect(page).toHaveURL(/\/orders$/);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  await selectTheme(page, 'فاتح');
  await expect(html).toHaveAttribute('data-theme', 'light');
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect(page.evaluate((key) => window.localStorage.getItem(key), THEME_KEY)).resolves.toBe('light');
});

test('system theme leaves document theme unset and stores no override', async ({ page }) => {
  await page.goto('/');
  await selectTheme(page, 'داكن');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  await selectTheme(page, 'النظام');
  await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  const stored = await page.evaluate((key) => window.localStorage.getItem(key), THEME_KEY);
  expect(['system', null]).toContain(stored);
});
