import {Card, Notice} from '../ui/primitives';
export type GroupSummaryData=Readonly<{name:string;specification:string;pricePiastres:number;unitLabel:string;minimumUnits:number;committedUnits:number;capacityUnits:number;cutoffLabel:string;receiptLabel:string}>;
const money=new Intl.NumberFormat('ar-EG',{style:'currency',currency:'EGP',maximumFractionDigits:2});
const units=new Intl.NumberFormat('ar-EG');
export function GroupSummary({group:g}:{group:GroupSummaryData}) {
  const max=Math.max(1,g.minimumUnits);const value=Math.min(max,Math.max(0,g.committedUnits));const remaining=Math.max(0,g.minimumUnits-g.committedUnits);
  return <div className="ns-stack">
    <Card className="ns-group-card"><div className="ns-group-facts"><p className="ns-kicker">عرض شراء جماعي</p><h1>{g.name}</h1><p>{g.specification}</p></div>
      <div className="ns-price"><strong>{money.format(g.pricePiastres/100)}</strong><span> / {g.unitLabel}</span></div>
      <p className="ns-muted">السعر مشروط باكتمال المجموعة وتوفر العرض.</p>
      <div className="ns-progress-heading"><strong>{units.format(g.committedUnits)} من {units.format(g.minimumUnits)} وحدة</strong><span>{remaining>0?`متبقي ${units.format(remaining)} وحدة`:'تحقق الحد الأدنى'}</span></div>
      <progress className="ns-progress" value={value} max={max} aria-label="الوحدات الملتزم بها مقارنة بالحد الأدنى"/>
      <p className="ns-muted">السعة القصوى: {units.format(g.capacityUnits)} وحدة</p>
    </Card>
    <Card><h2>المواعيد والاستلام</h2><dl className="ns-facts"><div><dt>موعد الإغلاق</dt><dd>{g.cutoffLabel}</dd></div><div><dt>الاستلام</dt><dd>{g.receiptLabel}</dd></div><div><dt>الدفع</dt><dd>عند الاستلام</dd></div></dl></Card>
    <Notice>الالتزام بشراء الكمية مشروط باكتمال المجموعة وتوفر العرض. يمكنك التراجع قبل الإغلاق المعلن.</Notice>
  </div>;
}
