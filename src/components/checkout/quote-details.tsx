import type {Quote} from '../../modules/commitments/quote';
import {Card} from '../ui/primitives';
const currency=new Intl.NumberFormat('ar-EG',{style:'currency',currency:'EGP',maximumFractionDigits:2});
export function formatEGP(piastres:number){return currency.format(piastres/100);}
const number=new Intl.NumberFormat('ar-EG');
export function QuoteDetails({quote}:{quote:Quote}) {
  return <Card aria-labelledby="quote-title">
    <h2 id="quote-title">ملخص التكلفة</h2>
    <dl className="ns-facts">
      <div><dt>سعر الوحدة</dt><dd>{formatEGP(quote.unitPricePiastres)}</dd></div>
      <div><dt>الكمية</dt><dd>{number.format(quote.quantity)} وحدة</dd></div>
      <div><dt>إجمالي المنتجات</dt><dd>{formatEGP(quote.subtotalPiastres)}</dd></div>
      <div><dt>رسوم الاستلام</dt><dd>{quote.receiptFeePiastres===0?'مجانًا':formatEGP(quote.receiptFeePiastres)}</dd></div>
    </dl>
    <div className="ns-total" aria-live="polite"><strong>الإجمالي عند الاستلام</strong><strong>{formatEGP(quote.totalPiastres)}</strong></div>
  </Card>;
}
