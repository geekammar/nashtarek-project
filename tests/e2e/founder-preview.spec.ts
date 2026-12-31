import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { assertNoHorizontalOverflow } from './helpers';

const BUYER_GROUP = 'سياسة تحقق المشترين';
const ORGANIZER_GROUP = 'سياسة تحقق المنظمين';
const PILOT_GROUP = 'تشغيل التجربة';
const ALLOWED_MESSAGE = 'الاختيارات صالحة في نموذج المعاينة، ولا تُحفظ على الخادم.';
const PHONE_GUARD = 'لا يمكن تفعيل التحقق الهاتفي قبل جاهزية مزود الخدمة.';
const GUEST_GUARD = 'فعّل تجربة الزائر قبل اختيار وضع الزائر.';
const LIVE_REGION = 'div[aria-live="polite"]';

test('founder preview opens on the verified-account default with both intakes disabled', async ({
  page,
}) => {
  await page.goto('/preview/founder');
  const buyer = page.getByRole('group', { name: BUYER_GROUP });
  const organizer = page.getByRole('group', { name: ORGANIZER_GROUP });
  const pilot = page.getByRole('group', { name: PILOT_GROUP });

  await expect(buyer.getByRole('radio', { name: 'حساب متحقق منه' })).toBeChecked();
  await expect(buyer.getByRole('radio', { name: 'زائر تجريبي' })).not.toBeChecked();
  await expect(organizer.getByRole('radio', { name: 'حساب متحقق منه' })).toBeChecked();
  await expect(pilot.getByRole('checkbox', { name: 'استقبال الطلبات الخاصة' })).not.toBeChecked();
  await expect(pilot.getByRole('checkbox', { name: 'استقبال الطلبات العامة' })).not.toBeChecked();
  await expect(page.locator(LIVE_REGION)).toContainText(ALLOWED_MESSAGE);
});

test('buyer guest mode stays guarded until the pilot toggle', async ({ page }) => {
  await page.goto('/preview/founder');
  const buyer = page.getByRole('group', { name: BUYER_GROUP });
  const pilot = page.getByRole('group', { name: PILOT_GROUP });

  await buyer.getByRole('radio', { name: 'زائر تجريبي' }).check();
  await expect(page.locator(LIVE_REGION)).toContainText(GUEST_GUARD);

  await pilot.getByRole('checkbox', { name: 'تجربة الشراء كزائر' }).check();
  await expect(page.locator(LIVE_REGION)).toContainText(ALLOWED_MESSAGE);
});

test('the guest pilot copy restricts guest buying to private groups', async ({ page }) => {
  await page.goto('/preview/founder');
  await expect(page.getByText('لا تسمح بالشراء كزائر في مجموعات عامة.')).toBeVisible();
  await expect(
    page.getByText('للمجموعات الخاصة فقط، بعد تفعيل التجربة.').first(),
  ).toBeVisible();
});

test('phone verification is guarded for buyer and organizer until the provider is ready', async ({
  page,
}) => {
  await page.goto('/preview/founder');
  const buyer = page.getByRole('group', { name: BUYER_GROUP });
  const organizer = page.getByRole('group', { name: ORGANIZER_GROUP });

  await buyer.getByRole('radio', { name: 'رقم هاتف متحقق منه' }).check();
  await expect(page.locator(LIVE_REGION)).toContainText(PHONE_GUARD);

  await buyer.getByRole('radio', { name: 'حساب متحقق منه' }).check();
  await expect(page.locator(LIVE_REGION)).toContainText(ALLOWED_MESSAGE);

  await organizer.getByRole('radio', { name: 'رقم هاتف متحقق منه' }).check();
  await expect(page.locator(LIVE_REGION)).toContainText(PHONE_GUARD);
});

test('reset restores the default policy preview', async ({ page }) => {
  await page.goto('/preview/founder');
  const buyer = page.getByRole('group', { name: BUYER_GROUP });
  const pilot = page.getByRole('group', { name: PILOT_GROUP });

  await buyer.getByRole('radio', { name: 'زائر تجريبي' }).check();
  await pilot.getByRole('checkbox', { name: 'تجربة الشراء كزائر' }).check();
  await pilot.getByRole('checkbox', { name: 'استقبال الطلبات العامة' }).check();
  await page.getByRole('button', { name: 'إعادة ضبط المعاينة' }).click();

  await expect(buyer.getByRole('radio', { name: 'حساب متحقق منه' })).toBeChecked();
  await expect(pilot.getByRole('checkbox', { name: 'تجربة الشراء كزائر' })).not.toBeChecked();
  await expect(pilot.getByRole('checkbox', { name: 'استقبال الطلبات العامة' })).not.toBeChecked();
  await expect(page.locator(LIVE_REGION)).toContainText(ALLOWED_MESSAGE);
});

test('preview settings are not persisted and need no real founder session', async ({ page }) => {
  await page.goto('/preview/founder');
  await expect(
    page.getByText('هذه واجهة معاينة محلية لا تحتاج حسابًا لأنها لا تتصل بأي بيانات أو إعدادات حقيقية.'),
  ).toBeVisible();
  await expect(page.getByText('لوحة الفاوندر الفعلية ستتطلب مصادقة متعددة العوامل.')).toBeVisible();

  const buyer = page.getByRole('group', { name: BUYER_GROUP });
  const pilot = page.getByRole('group', { name: PILOT_GROUP });
  await buyer.getByRole('radio', { name: 'زائر تجريبي' }).check();
  await pilot.getByRole('checkbox', { name: 'تجربة الشراء كزائر' }).check();

  await page.reload();
  await expect(buyer.getByRole('radio', { name: 'حساب متحقق منه' })).toBeChecked();
  await expect(pilot.getByRole('checkbox', { name: 'تجربة الشراء كزائر' })).not.toBeChecked();
  await expect(page.locator(LIVE_REGION)).toContainText(ALLOWED_MESSAGE);
});

test('founder preview renders RTL without horizontal overflow at 320px and the project viewports', async ({
  page,
}, testInfo) => {
  await page.goto('/preview/founder');
  const html = page.locator('html');
  await expect(html).toHaveAttribute('lang', 'ar');
  await expect(html).toHaveAttribute('dir', 'rtl');
  expect(await html.evaluate((el) => getComputedStyle(el).direction)).toBe('rtl');
  await expect(page.getByRole('main')).toBeVisible();
  await assertNoHorizontalOverflow(page, '/preview/founder @ project viewport');
  await page.screenshot({
    path: `test-results/screenshots/founder-${testInfo.project.name}.png`,
    fullPage: true,
  });

  await page.setViewportSize({ width: 320, height: 680 });
  await assertNoHorizontalOverflow(page, '/preview/founder @ 320px');
});

test('founder preview has no critical or serious axe violations', async ({ page }) => {
  await page.goto('/preview/founder');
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
