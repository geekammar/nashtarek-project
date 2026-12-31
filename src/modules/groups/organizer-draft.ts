// Preview validation only; server must revalidate every field and resolve Cairo cutoff to an instant.
export function normalizeDigits(value:string):string {
  return value.trim().replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-0x660))
    .replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-0x6f0)).replace(/٫/g,'.');
}
export function parseUnits(value:string):number|null {
  const normalized=normalizeDigits(value);
  if(!/^\d+$/.test(normalized))return null;
  const amount=Number(normalized);
  return Number.isSafeInteger(amount)&&amount>0&&amount<=2147483647?amount:null;
}
export function parsePiastres(value:string, allowZero=false):number|null {
  const normalized=normalizeDigits(value);
  if(!/^\d+(\.\d{1,2})?$/.test(normalized))return null;
  const [whole,fraction='']=normalized.split('.');
  const amount=BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0'));
  return amount<=BigInt(Number.MAX_SAFE_INTEGER)&&(allowZero||amount>0n)?Number(amount):null;
}
export type OrganizerDraft={
  name:string;specification:string;unitPrice:string;minimum:string;capacity:string;
  date:string;time:string;visibility:'private'|'public';pickup:boolean;delivery:boolean;
  deliveryFee:string;receiptDescription:string;
};
export function validateOffer(draft:OrganizerDraft):string|null {
  if(!draft.name.trim()||!draft.specification.trim())return 'أكمل اسم المنتج والمواصفات الثابتة.';
  if(parsePiastres(draft.unitPrice)===null)return 'أدخل سعر وحدة صحيحًا بالجنيه، بحد أقصى منزلتين عشريتين.';
  const minimum=parseUnits(draft.minimum),capacity=parseUnits(draft.capacity);
  if(minimum===null||capacity===null||minimum>capacity)return 'أدخل حدًا أدنى وسعة بالأعداد الصحيحة، بحيث لا تقل السعة عن الحد الأدنى.';
  return null;
}
export function validateFulfillment(draft:OrganizerDraft):string|null {
  if(!/^\d{4}-\d{2}-\d{2}$/.test(draft.date)||!/^\d{2}:\d{2}$/.test(draft.time))return 'حدد تاريخ ووقت إغلاق المجموعة.';
  if(!draft.pickup&&!draft.delivery)return 'اختر طريقة استلام واحدة على الأقل.';
  if(draft.delivery&&parsePiastres(draft.deliveryFee,true)===null)return 'أدخل تكلفة توصيل صحيحة بالجنيه، أو صفر للتوصيل المجاني.';
  if(!draft.receiptDescription.trim())return 'وضح طريقة الاستلام في وصف قصير دون بيانات شخصية.';
  return null;
}
