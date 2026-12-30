import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { assertNoHorizontalOverflow } from './helpers';

function factRow(page: Page, term: string) {
  return page.locator('.ns-facts > div').filter({ hasText: term });
}

test('checkout preview discloses the demo-only terms', async ({ page }) => {
  await page.goto('/preview/checkout');
  await expect(
    page.getByText('معاينة فقط — الأسعار والكمية افتراضية. لن يُسجّل طلب أو تُحفظ بيانات شخصية.'),
  ).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('الكمية وطريقة الاستلام');
});

test('quantity stepper enforces the min and max with disabled boundaries', async ({ page }) => {
  await page.goto('/preview/checkout');
  const decrease = page.getByRole('button', { name: 'تقليل الكمية' });
  const increase = page.getByRole('button', { name: 'زيادة الكمية' });
  const quantity = page.locator('output');

  await expect(quantity).toContainText('١');
  await expect(decrease).toBeDisabled();

  for (let step = 0; step < 13; step += 1) {
    await expect(increase).toBeEnabled();
    await increase.click();
  }
  await expect(quantity).toContainText('١٤');
  await expect(increase).toBeDisabled();

  await decrease.click();
  await expect(quantity).toContainText('١٣');
  await expect(increase).toBeEnabled();
});

test('pickup is free while delivery adds a flat fee', async ({ page }) => {
  await page.goto('/preview/checkout');
  const pickup = page.getByRole('radio', { name: 'الاستلام من نقطة متفق عليها' });
  const delivery = page.getByRole('radio', { name: 'توصيل محلي' });
  const total = page.locator('.ns-total');

  await expect(pickup).toBeChecked();
  await expect(factRow(page, 'رسوم الاستلام')).toContainText('مجانًا');
  await expect(total).toContainText('٨٠٫٠٠');

  await delivery.check();
  await expect(delivery).toBeChecked();
  await expect(factRow(page, 'رسوم الاستلام')).toContainText('١٥٫٠٠');
  await expect(total).toContainText('٩٥٫٠٠');
});

test('quantity two totals 160 EGP pickup and 175 EGP delivery', async ({ page }) => {
  await page.goto('/preview/checkout');
  const delivery = page.getByRole('radio', { name: 'توصيل محلي' });
  const increase = page.getByRole('button', { name: 'زيادة الكمية' });
  const quantity = page.locator('output');
  const total = page.locator('.ns-total');

  await increase.click();
  await expect(quantity).toContainText('٢');
  await expect(total).toContainText('١٦٠٫٠٠');

  await delivery.check();
  await expect(total).toContainText('١٧٥٫٠٠');
  await expect(factRow(page, 'رسوم الاستلام')).toContainText('١٥٫٠٠');
});

test('review and back preserve the selection and move focus', async ({ page }) => {
  await page.goto('/preview/checkout');
  const delivery = page.getByRole('radio', { name: 'توصيل محلي' });
  const increase = page.getByRole('button', { name: 'زيادة الكمية' });

  await increase.click();
  await delivery.check();
  await page.getByRole('button', { name: 'مراجعة الطلب' }).click();

  const heading = page.getByRole('heading', { level: 1 });
  await expect(heading).toHaveText('مراجعة طلب الشراء');
  await expect(heading).toBeFocused();

  await expect(factRow(page, 'طريقة الاستلام')).toContainText('توصيل محلي');
  await page.getByRole('button', { name: 'تعديل الكمية أو طريقة الاستلام' }).click();

  await expect(heading).toHaveText('الكمية وطريقة الاستلام');
  await expect(heading).toBeFocused();
  await expect(page.locator('output')).toContainText('٢');
  await expect(delivery).toBeChecked();
});

test('review shows cash on delivery and the conditional commitment', async ({ page }) => {
  await page.goto('/preview/checkout');
  await page.getByRole('button', { name: 'مراجعة الطلب' }).click();

  await expect(factRow(page, 'الدفع')).toContainText('عند الاستلام، لا دفع الآن');
  await expect(
    page.getByText('الشراء مشروط باكتمال المجموعة وتوفر العرض. يمكنك التراجع قبل الموعد المعلن.'),
  ).toBeVisible();
  await expect(
    page.getByText('في النسخة الفعلية ستُستكمل الهوية وبيانات الاستلام قبل الالتزام. لا يوجد زر شراء فعلي في المعاينة.'),
  ).toBeVisible();
});

test('checkout never offers a real order or personal data entry', async ({ page }) => {
  await page.goto('/preview/checkout');
  await page.getByRole('button', { name: 'مراجعة الطلب' }).click();

  await expect(page.locator('form')).toHaveCount(0);
  await expect(
    page.locator('input[type="email"], input[type="tel"], input[type="text"], input[type="password"], textarea'),
  ).toHaveCount(0);
  await expect(page.getByRole('button', { name: /شراء|تأكيد الطلب/ })).toHaveCount(0);
  await expect(page.getByText('لا يوجد زر شراء فعلي في المعاينة.')).toBeVisible();
});

test('checkout renders RTL without horizontal overflow at 320px and the project viewports', async (
  { page },
  testInfo,
) => {
  await page.goto('/preview/checkout');
  const html = page.locator('html');
  await expect(html).toHaveAttribute('lang', 'ar');
  await expect(html).toHaveAttribute('dir', 'rtl');
  expect(await html.evaluate((el) => getComputedStyle(el).direction)).toBe('rtl');
  await expect(page.getByRole('main')).toBeVisible();
  await assertNoHorizontalOverflow(page, '/preview/checkout @ project viewport');
  await page.screenshot({
    path: `test-results/screenshots/checkout-${testInfo.project.name}.png`,
    fullPage: true,
  });

  await page.setViewportSize({ width: 320, height: 680 });
  await assertNoHorizontalOverflow(page, '/preview/checkout @ 320px');
});

test('checkout has no critical or serious axe violations', async ({ page }) => {
  await page.goto('/preview/checkout');
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const blocking = results.violations.filter(
    (v) => v.impact === 'critical' || v.impact === 'serious',
  );
  expect(
    blocking.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length })),
  ).toEqual([]);
});
