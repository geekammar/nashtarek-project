import { expect, test } from '@playwright/test';

test('bottom navigation routes to every shell page and tracks the active item', async ({ page }) => {
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'التنقل الرئيسي' });

  await nav.getByRole('link', { name: 'طلباتي' }).click();
  await expect(page).toHaveURL(/\/orders$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('طلباتي');
  await expect(nav.getByRole('link', { name: 'طلباتي' })).toHaveAttribute('aria-current', 'page');
  await expect(nav.getByRole('link', { name: 'استكشاف' })).not.toHaveAttribute('aria-current');

  await nav.getByRole('link', { name: 'مجموعاتي' }).click();
  await expect(page).toHaveURL(/\/my-groups$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('مجموعاتي');
  await expect(nav.getByRole('link', { name: 'مجموعاتي' })).toHaveAttribute('aria-current', 'page');

  await nav.getByRole('link', { name: 'حسابي' }).click();
  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('حسابي');
  await expect(nav.getByRole('link', { name: 'حسابي' })).toHaveAttribute('aria-current', 'page');

  await nav.getByRole('link', { name: 'استكشاف' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('نشترك');
  await expect(nav.getByRole('link', { name: 'استكشاف' })).toHaveAttribute('aria-current', 'page');
});

test('home CTA reaches the group preview and returns to the shell', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'معاينة مجموعة تجريبية' }).click();
  await expect(page).toHaveURL(/\/preview\/group$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('عبوات تنظيف سعة ٥ لتر');
  await expect(page).toHaveTitle(/معاينة مجموعة/);

  await page.getByRole('link', { name: 'العودة إلى الاستكشاف' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('نشترك');
});

test('secondary actions from empty states route back into the shell', async ({ page }) => {
  await page.goto('/orders');
  await page.getByRole('link', { name: 'استكشاف' }).first().click();
  await expect(page).toHaveURL(/\/$/);

  await page.goto('/my-groups');
  await page.getByRole('link', { name: 'معاينة مجموعة' }).first().click();
  await expect(page).toHaveURL(/\/preview\/group$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('عبوات تنظيف سعة ٥ لتر');
});
