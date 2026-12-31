'use client';
import {useEffect,useRef,useState} from 'react';
import {calculateQuote,type ReceiptMethod} from '../../modules/commitments/quote';
import {previewAvailableUnits,previewGroup,previewTerms} from '../../fixtures/group-preview';
import {ActionLink,Button,Card,Notice} from '../ui/primitives';
import {formatEGP,QuoteDetails} from './quote-details';
const units=new Intl.NumberFormat('ar-EG');
const choices=[{method:'pickup',title:'الاستلام من نقطة متفق عليها',detail:'مجانًا'},{method:'delivery',title:'توصيل محلي',detail:formatEGP(1500)+' لكل طلب'}] as const;
export function CheckoutPreview(){
  const [quantity,setQuantity]=useState(1);
  const [method,setMethod]=useState<ReceiptMethod>('pickup');
  const [step,setStep]=useState<'options'|'review'>('options');
  const heading=useRef<HTMLHeadingElement>(null);
  const moved=useRef(false);
  useEffect(()=>{if(moved.current)heading.current?.focus();},[step]);
  const result=calculateQuote(previewTerms,{termsVersion:previewTerms.version,quantity,receiptMethod:method});
  function go(to:'options'|'review'){moved.current=true;setStep(to);}
  return <div className="ns-stack">
    <Notice>معاينة فقط — الأسعار والكمية افتراضية. لن يُسجّل طلب أو تُحفظ بيانات شخصية.</Notice>
    <header className="ns-page-heading"><p className="ns-muted">{step==='options'?'١ من ٢':'٢ من ٢'}</p><h1 ref={heading} tabIndex={-1}>{step==='options'?'الكمية وطريقة الاستلام':'مراجعة طلب الشراء'}</h1><p>{previewGroup.name}</p></header>
    {step==='options'?
      <>
        <Card aria-labelledby="quantity-title">
          <h2 id="quantity-title">الكمية المطلوبة</h2>
          <div className="ns-stepper"><Button aria-label="تقليل الكمية" disabled={quantity<=1} onClick={()=>setQuantity(q=>Math.max(1,q-1))}>−</Button><output aria-live="polite">{units.format(quantity)} <span>عبوة</span></output><Button aria-label="زيادة الكمية" disabled={quantity>=previewAvailableUnits} onClick={()=>setQuantity(q=>Math.min(previewAvailableUnits,q+1))}>+</Button></div>
          <p className="ns-muted">متاح في المثال {units.format(previewAvailableUnits)} وحدة.</p>
        </Card>
        <Card><fieldset className="ns-fieldset"><legend>طريقة الاستلام</legend>{choices.map(item=><label key={item.method} className="ns-choice"><input type="radio" name="receipt-method" value={item.method} checked={method===item.method} onChange={()=>setMethod(item.method)}/><span><strong>{item.title}</strong><small>{item.detail}</small></span></label>)}</fieldset></Card>
      </>:
      <Card><h2>الشروط المتفق عليها</h2><dl className="ns-facts"><div><dt>طريقة الاستلام</dt><dd>{method==='pickup'?'نقطة الاستلام':'توصيل محلي'}</dd></div><div><dt>الإغلاق</dt><dd>{previewGroup.cutoffLabel}</dd></div><div><dt>الدفع</dt><dd>عند الاستلام، لا دفع الآن</dd></div></dl><p>الشراء مشروط باكتمال المجموعة وتوفر العرض. يمكنك التراجع قبل الموعد المعلن.</p></Card>
    }
    {result.ok?<QuoteDetails quote={result.quote}/>:<Notice>لم نتمكن من حساب التكلفة. راجع الاختيارات.</Notice>}
    {step==='options'?<><Button disabled={!result.ok} onClick={()=>go('review')}>مراجعة الطلب</Button><ActionLink href="/preview/group" secondary>العودة إلى المجموعة</ActionLink></>:<><Notice>في النسخة الفعلية ستُستكمل الهوية وبيانات الاستلام قبل الالتزام. لا يوجد زر شراء فعلي في المعاينة.</Notice><Button onClick={()=>go('options')} className="ns-button-secondary">تعديل الكمية أو طريقة الاستلام</Button><ActionLink href="/preview/group">إنهاء المعاينة</ActionLink></>}
  </div>;
}
