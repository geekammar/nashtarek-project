'use client';
import {useState} from 'react';
import {INITIAL_POLICY,validatePolicyChange,type PlatformPolicy,type VerificationMode} from '../../modules/platform-control/verification-policy';
import {ActionLink,Button,Card,Notice,PageHeading} from '../ui/primitives';
const modes:ReadonlyArray<{value:VerificationMode;title:string;detail:string}>=[
  {value:'account',title:'حساب متحقق منه',detail:'Google أو البريد الإلكتروني المتحقق منه.'},
  {value:'guest',title:'زائر تجريبي',detail:'للمجموعات الخاصة فقط، بعد تفعيل التجربة.'},
  {value:'phone',title:'رقم هاتف متحقق منه',detail:'يتطلب جاهزية خدمة التحقق أولًا.'},
];
export function PolicyPreview(){
  const [draft,setDraft]=useState<PlatformPolicy>({...INITIAL_POLICY,version:2});
  const validation=validatePolicyChange(INITIAL_POLICY,draft,{phoneVerifiedReady:false});
  return <div className="ns-stack">
    <PageHeading title="التحكم في المنصة" description="معاينة لوحة الفاوندر"/>
    <Notice>هذه واجهة معاينة محلية لا تحتاج حسابًا لأنها لا تتصل بأي بيانات أو إعدادات حقيقية. لوحة الفاوندر الفعلية ستتطلب مصادقة متعددة العوامل.</Notice>
    <Card><fieldset className="ns-fieldset"><legend>سياسة تحقق المشترين</legend>{modes.map(m=><label className="ns-choice" key={m.value}><input type="radio" name="buyer-mode" value={m.value} checked={draft.buyerMode===m.value} onChange={()=>setDraft(v=>({...v,buyerMode:m.value}))}/><span><strong>{m.title}</strong><small>{m.detail}</small></span></label>)}</fieldset></Card>
    <Card><fieldset className="ns-fieldset"><legend>سياسة تحقق المنظمين</legend><label className="ns-choice"><input type="radio" name="organizer-mode" checked={draft.organizerMode==='account'} onChange={()=>setDraft(v=>({...v,organizerMode:'account'}))}/><span>حساب متحقق منه</span></label><label className="ns-choice"><input type="radio" name="organizer-mode" checked={draft.organizerMode==='phone'} onChange={()=>setDraft(v=>({...v,organizerMode:'phone'}))}/><span>رقم هاتف متحقق منه</span></label></fieldset></Card>
    <Card><fieldset className="ns-fieldset"><legend>تشغيل التجربة</legend>
      <label className="ns-choice"><input type="checkbox" checked={draft.guestPilotEnabled} onChange={e=>setDraft(v=>({...v,guestPilotEnabled:e.target.checked}))}/><span><strong>تجربة الشراء كزائر</strong><small>لا تسمح بالشراء كزائر في مجموعات عامة.</small></span></label>
      <label className="ns-choice"><input type="checkbox" checked={draft.privateIntake} onChange={e=>setDraft(v=>({...v,privateIntake:e.target.checked}))}/><span>استقبال الطلبات الخاصة</span></label>
      <label className="ns-choice"><input type="checkbox" checked={draft.publicIntake} onChange={e=>setDraft(v=>({...v,publicIntake:e.target.checked}))}/><span>استقبال الطلبات العامة</span></label>
    </fieldset></Card>
    <div aria-live="polite"><Notice>{validation.allowed?'الاختيارات صالحة في نموذج المعاينة، ولا تُحفظ على الخادم.':validation.reason==='PHONE_NOT_READY'?'لا يمكن تفعيل التحقق الهاتفي قبل جاهزية مزود الخدمة.':validation.reason==='GUEST_DISABLED'?'فعّل تجربة الزائر قبل اختيار وضع الزائر.':'الاختيارات غير صالحة.'}</Notice></div>
    <Button className="ns-button-secondary" onClick={()=>setDraft({...INITIAL_POLICY,version:2})}>إعادة ضبط المعاينة</Button><ActionLink href="/" secondary>العودة للاستكشاف</ActionLink>
  </div>;
}
