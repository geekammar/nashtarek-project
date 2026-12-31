'use client';
import {useEffect,useRef,useState,type ChangeEvent} from 'react';
import {ActionLink,Button,Card,Notice} from '../ui/primitives';
import {formatEGP} from '../checkout/quote-details';
import {parsePiastres,parseUnits,validateOffer,validateFulfillment,type OrganizerDraft} from '../../modules/groups/organizer-draft';
const initial:OrganizerDraft={
  name:'',specification:'',unitPrice:'',minimum:'',capacity:'',
  date:'',time:'',visibility:'private',pickup:true,delivery:false,deliveryFee:'',
  receiptDescription:'',
};
const titles=['المنتج والسعر','الإغلاق والاستلام','مراجعة المجموعة'] as const;
const number=new Intl.NumberFormat('ar-EG');
export function OrganizerPreview(){
  const [draft,setDraft]=useState<OrganizerDraft>(initial);
  const [step,setStep]=useState<0|1|2>(0);
  const [error,setError]=useState<string|null>(null);
  const heading=useRef<HTMLHeadingElement>(null);
  const moved=useRef(false);
  useEffect(()=>{if(moved.current)heading.current?.focus()},[step]);
  function set<K extends keyof OrganizerDraft>(key:K,value:OrganizerDraft[K]){setDraft(v=>({...v,[key]:value}));setError(null);}
  function field(key:'name'|'specification'|'unitPrice'|'minimum'|'capacity'|'date'|'time'|'deliveryFee'|'receiptDescription'){
    return {value:draft[key],onChange:(e:ChangeEvent<HTMLInputElement|HTMLTextAreaElement>)=>set(key,e.target.value)};
  }
  function go(next:0|1|2){setError(null);moved.current=true;setStep(next);}
  function advance(){const problem=step===0?validateOffer(draft):validateFulfillment(draft);if(problem){setError(problem);return;}go(step===0?1:2);}
  const price=parsePiastres(draft.unitPrice),minimum=parseUnits(draft.minimum),capacity=parseUnits(draft.capacity);
  return <div className="ns-stack">
    <Notice>معاينة إنشاء مجموعة فقط. استخدم بيانات افتراضية؛ لن تُحفظ أو تُرسل، ولن تُنشر مجموعة.</Notice>
    <header className="ns-page-heading"><p className="ns-muted">{number.format(step+1)} من ٣</p><h1 ref={heading} tabIndex={-1}>{titles[step]}</h1></header>
    {step===0&&<Card>
      <label className="ns-field"><span>اسم المنتج</span><input autoComplete="off" maxLength={120} placeholder="مثال: عبوات تنظيف سعة ٥ لتر" {...field('name')}/></label>
      <label className="ns-field"><span>المواصفات الثابتة</span><textarea autoComplete="off" rows={3} maxLength={500} placeholder="المقاس، العبوة، النوع" {...field('specification')}/></label>
      <label className="ns-field"><span>سعر الوحدة بالجنيه المصري</span><input inputMode="decimal" maxLength={16} autoComplete="off" placeholder="٨٠" {...field('unitPrice')}/></label>
      <label className="ns-field"><span>الحد الأدنى لإتمام المجموعة</span><input inputMode="numeric" maxLength={10} autoComplete="off" placeholder="٢٠" {...field('minimum')}/><small>عدد الوحدات المطلوب للوصول إلى سعر العرض.</small></label>
      <label className="ns-field"><span>أقصى عدد من الوحدات المتاحة</span><input inputMode="numeric" maxLength={10} autoComplete="off" placeholder="٣٠" {...field('capacity')}/></label>
    </Card>}
    {step===1&&<>
      <Card>
        <h2>موعد الإغلاق</h2>
        <label className="ns-field"><span>التاريخ</span><input type="date" {...field('date')}/></label>
        <label className="ns-field"><span>الوقت بتوقيت القاهرة</span><input type="time" {...field('time')}/></label>
        <p className="ns-muted">لا تُغلق المجموعة مبكرًا عند بلوغ الحد الأدنى. في النسخة الفعلية، يُتحقق من توفر العرض عند الإغلاق.</p>
      </Card>
      <Card><fieldset className="ns-fieldset"><legend>طريقة الاستلام</legend>
        <label className="ns-choice"><input type="checkbox" checked={draft.pickup} onChange={e=>set('pickup',e.target.checked)}/><span><strong>استلام من نقطة متفق عليها</strong><small>بدون رسوم</small></span></label>
        <label className="ns-choice"><input type="checkbox" checked={draft.delivery} onChange={e=>set('delivery',e.target.checked)}/><span>توصيل محلي</span></label>
        {draft.delivery&&<label className="ns-field"><span>رسوم التوصيل لكل طلب بالجنيه</span><input inputMode="decimal" maxLength={16} autoComplete="off" placeholder="١٥" {...field('deliveryFee')}/></label>}
        <label className="ns-field"><span>تفاصيل الاستلام (افتراضية)</span><textarea rows={2} maxLength={300} autoComplete="off" placeholder="مثال: نقطة الاستلام في الحي" {...field('receiptDescription')}/></label>
      </fieldset></Card>
      <Card><fieldset className="ns-fieldset"><legend>من يستطيع رؤية المجموعة؟</legend>
        <label className="ns-choice"><input type="radio" name="visibility" checked={draft.visibility==='private'} onChange={()=>set('visibility','private')}/><span><strong>خاصة</strong><small>يمكن الوصول إليها عبر رابط المشاركة.</small></span></label>
        <label className="ns-choice"><input type="radio" name="visibility" checked={draft.visibility==='public'} onChange={()=>set('visibility','public')}/><span><strong>عامة</strong><small>تحتاج إلى مراجعة المنصة قبل النشر.</small></span></label>
      </fieldset></Card>
    </>}
    {step===2&&<><Card>
      <h2>{draft.name}</h2><p>{draft.specification}</p>
      <dl className="ns-facts">
        <div><dt>سعر الوحدة</dt><dd>{price!==null?formatEGP(price):'—'}</dd></div>
        <div><dt>الحد الأدنى</dt><dd>{minimum!==null?number.format(minimum):'—'} وحدة</dd></div>
        <div><dt>السعة</dt><dd>{capacity!==null?number.format(capacity):'—'} وحدة</dd></div>
        <div><dt>الإغلاق</dt><dd><bdi>{draft.date} {draft.time}</bdi> (القاهرة)</dd></div>
        <div><dt>الاستلام</dt><dd>{draft.pickup?'نقطة استلام مجانية':''}{draft.pickup&&draft.delivery?' / ':''}{draft.delivery?'توصيل '+formatEGP(parsePiastres(draft.deliveryFee,true)??0):''}</dd></div>
        <div><dt>التفاصيل</dt><dd>{draft.receiptDescription}</dd></div>
        <div><dt>الظهور</dt><dd>{draft.visibility==='private'?'خاصة بالرابط':'عامة بعد المراجعة'}</dd></div>
        <div><dt>الدفع</dt><dd>عند الاستلام</dd></div>
      </dl></Card><Notice>لا يوجد نشر أو رابط مشاركة حقيقي في المعاينة. تُربط هذه الخطوة لاحقًا بالحساب والتحقق ومحرك المجموعات.</Notice></>}
    {error&&<p className="ns-form-error" role="alert">{error}</p>}
    {step<2?<Button onClick={advance}>{step===0?'متابعة':'مراجعة المجموعة'}</Button>:<ActionLink href="/my-groups">إنهاء المعاينة</ActionLink>}
    {step>0?<Button className="ns-button-secondary" onClick={()=>go(step===2?1:0)}>رجوع للتعديل</Button>:<ActionLink href="/my-groups" secondary>العودة إلى مجموعاتي</ActionLink>}
  </div>;
}
