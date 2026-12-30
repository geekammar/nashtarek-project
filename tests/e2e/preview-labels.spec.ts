import { expect, test } from '@playwright/test';

test('home discloses the platform is in development', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('المنصة قيد التطوير. لا تتوفر طلبات شراء حقيقية في هذه النسخة.')).toBeVisible();
});

test('orders states the page is preview only', async ({ page }) => {
  await page.goto('/orders');
  await expect(page.getByText('ستظهر طلباتك هنا بعد ربط الحسابات ومحرك الشراء. هذه النسخة للمعاينة فقط.')).toBeVisible();
});

test('my-groups points to the future group engine', async ({ page }) => {
  await page.goto('/my-groups');
  await expect(page.getByText('سيكون بإمكانك إنشاء المجموعات ومتابعة الالتزامات بعد توصيل محرك المجموعة.')).toBeVisible();
});

test('account discloses that sign-in is unavailable in the preview', async ({ page }) => {
  await page.goto('/account');
  await expect(page.getByText('تسجيل الدخول وإدارة بيانات الحساب غير متاحين في نسخة المعاينة الحالية.')).toBeVisible();
});

test('group preview labels every number as demo data', async ({ page }) => {
  await page.goto('/preview/group');
  await expect(page.getByText('معاينة تصميمية ببيانات افتراضية. لا يمكن تسجيل طلب شراء حقيقي هنا.')).toBeVisible();
  await expect(page.getByText('عرض شراء جماعي')).toBeVisible();
  await expect(page.getByText(/من ٢٠ وحدة/)).toBeVisible();
  await expect(page.getByText('السعر مشروط باكتمال المجموعة وتوفر العرض.')).toBeVisible();
  await expect(page.getByText('موعد الإغلاق')).toBeVisible();
  await expect(page.getByText(/مثال/).first()).toBeVisible();
});
