import AxeBuilder from '@axe-core/playwright';
import {expect,test,type Page} from '@playwright/test';
import {assertNoHorizontalOverflow} from './helpers';

async function fillOffer(page:Page){
  await page.getByLabel('اسم المنتج').fill('عبوات افتراضية');
  await page.getByLabel('المواصفات الثابتة').fill('حجم ثابت للاختبار');
  await page.getByLabel('سعر الوحدة بالجنيه المصري').fill('٨٠٫١٥');
  await page.getByLabel('الحد الأدنى لإتمام المجموعة').fill('٢٠');
  await page.getByLabel('أقصى عدد من الوحدات المتاحة').fill('٣٠');
}
async function fillReceipt(page:Page){
  await page.getByLabel('التاريخ',{exact:true}).fill('2027-02-15');
  await page.getByLabel('الوقت بتوقيت القاهرة').fill('20:00');
  await page.getByLabel('تفاصيل الاستلام (افتراضية)').fill('نقطة افتراضية');
}
async function next(page:Page){await page.getByRole('button',{name:'متابعة',exact:true}).click();}
async function review(page:Page){await page.getByRole('button',{name:'مراجعة المجموعة',exact:true}).click();}
async function assertAxe(page:Page){
  const result=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
  expect(result.violations.filter(v=>v.impact==='critical'||v.impact==='serious').map(v=>({id:v.id,impact:v.impact,nodes:v.nodes.length}))).toEqual([]);
}
test('organizer preview is reachable and rejects missing or inconsistent offer terms',async({page})=>{
  await page.goto('/my-groups');
  await page.getByRole('link',{name:'معاينة إنشاء مجموعة'}).click();
  await expect(page).toHaveURL(/\/preview\/organizer$/);
  await expect(page.getByText(/معاينة إنشاء مجموعة فقط/)).toBeVisible();
  await next(page);
  await expect(page.getByRole('main').getByRole('alert')).toContainText('أكمل اسم المنتج');
  await fillOffer(page);
  await page.getByLabel('أقصى عدد من الوحدات المتاحة').fill('١٩');
  await next(page);
  await expect(page.getByRole('main').getByRole('alert')).toContainText('لا تقل السعة عن الحد الأدنى');
  await page.getByLabel('أقصى عدد من الوحدات المتاحة').fill('٣٠');
  await page.getByLabel('سعر الوحدة بالجنيه المصري').fill('80.001');
  await next(page);
  await expect(page.getByRole('main').getByRole('alert')).toContainText('سعر وحدة صحيحًا');
  await page.getByLabel('سعر الوحدة بالجنيه المصري').fill('٨٠٫١٥');
  await next(page);
  const heading=page.getByRole('heading',{level:1});
  await expect(heading).toHaveText('الإغلاق والاستلام');
  await expect(heading).toBeFocused();
});
test('default private group and receipt method are explicit; invalid fulfillment is blocked',async({page})=>{
  await page.goto('/preview/organizer');
  await fillOffer(page);await next(page);
  await expect(page.getByRole('radio',{name:/خاصة/})).toBeChecked();
  await expect(page.getByRole('checkbox',{name:/استلام من نقطة/})).toBeChecked();
  await review(page);
  await expect(page.getByRole('main').getByRole('alert')).toContainText('حدد تاريخ ووقت');
  await fillReceipt(page);
  await page.getByRole('checkbox',{name:/استلام من نقطة/}).uncheck();
  await review(page);
  await expect(page.getByRole('main').getByRole('alert')).toContainText('طريقة استلام واحدة');
  await page.getByRole('checkbox',{name:'توصيل محلي'}).check();
  await review(page);
  await expect(page.getByRole('main').getByRole('alert')).toContainText('تكلفة توصيل صحيحة');
  await page.getByLabel('رسوم التوصيل لكل طلب بالجنيه').fill('٠');
  await review(page);
  await expect(page.getByRole('heading',{level:1})).toHaveText('مراجعة المجموعة');
  await expect(page.getByText('خاصة بالرابط',{exact:true})).toBeVisible();
});
test('Arabic price, delivery, public review and back navigation preserve the draft',async({page})=>{
  await page.goto('/preview/organizer');
  await fillOffer(page);await next(page);await fillReceipt(page);
  await page.getByRole('checkbox',{name:'توصيل محلي'}).check();
  await page.getByLabel('رسوم التوصيل لكل طلب بالجنيه').fill('١٥');
  await page.getByRole('radio',{name:/^عامة/}).check();
  await expect(page.getByText('تحتاج إلى مراجعة المنصة قبل النشر.')).toBeVisible();
  await review(page);
  await expect(page.getByRole('heading',{level:1})).toBeFocused();
  await expect(page.getByRole('heading',{name:'عبوات افتراضية'})).toBeVisible();
  await expect(page.locator('.ns-facts')).toContainText('٨٠٫١٥');
  await expect(page.locator('.ns-facts')).toContainText('١٥٫٠٠');
  await expect(page.getByText('عامة بعد المراجعة',{exact:true})).toBeVisible();
  await expect(page.getByText('عند الاستلام',{exact:true})).toBeVisible();
  await expect(page.getByText(/لا يوجد نشر أو رابط مشاركة حقيقي/)).toBeVisible();
  await page.getByRole('button',{name:'رجوع للتعديل'}).click();
  await expect(page.getByRole('radio',{name:/^عامة/})).toBeChecked();
  await expect(page.getByLabel('رسوم التوصيل لكل طلب بالجنيه')).toHaveValue('١٥');
  await page.getByRole('button',{name:'رجوع للتعديل'}).click();
  await expect(page.getByLabel('سعر الوحدة بالجنيه المصري')).toHaveValue('٨٠٫١٥');
  await expect(page.getByLabel('الحد الأدنى لإتمام المجموعة')).toHaveValue('٢٠');
  await page.reload();
  await expect(page.getByLabel('اسم المنتج')).toHaveValue('');
});
test('all three organizer steps are RTL and accessible at the configured and narrow viewports',async({page},testInfo)=>{
  await page.goto('/preview/organizer');
  await expect(page.locator('html')).toHaveAttribute('dir','rtl');
  await expect(page.locator('html')).toHaveAttribute('lang','ar');
  const viewport=page.viewportSize();
  if(!viewport)throw new Error('Expected configured viewport');
  const original={...viewport};
  async function checkStep(slug:string){
    await assertNoHorizontalOverflow(page,slug);
    await assertAxe(page);
    await page.screenshot({path:`test-results/screenshots/organizer-${slug}-${testInfo.project.name}.png`,fullPage:true});
    await page.setViewportSize({width:320,height:680});
    await assertNoHorizontalOverflow(page,slug+' @ 320');
    await page.setViewportSize(original);
  }
  await checkStep('offer');await fillOffer(page);await next(page);
  await checkStep('receipt');await fillReceipt(page);await review(page);
  await checkStep('review');
  await expect(page.getByRole('button',{name:/نشر|حفظ/})).toHaveCount(0);
  await page.getByRole('link',{name:'إنهاء المعاينة'}).click();
  await expect(page).toHaveURL(/\/my-groups$/);
});
