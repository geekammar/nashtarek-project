import {GroupSummary} from '../../../components/groups/group-summary';
import {ActionLink, Notice} from '../../../components/ui/primitives';
const example={name:'عبوات تنظيف سعة ٥ لتر',specification:'عبوة واحدة بمواصفات ثابتة — مثال توضيحي',pricePiastres:8000,unitLabel:'عبوة',minimumUnits:20,committedUnits:16,capacityUnits:30,cutoffLabel:'١٥ يناير ٢٠٢٧، ٨ مساءً (مثال)',receiptLabel:'استلام من نقطة متفق عليها (مثال)'} as const;
export const metadata={title:'معاينة مجموعة'};
export default function GroupPreviewPage(){
  return <div className="ns-stack"><Notice>معاينة تصميمية ببيانات افتراضية. لا يمكن تسجيل طلب شراء حقيقي هنا.</Notice><GroupSummary group={example}/><ActionLink href="/" secondary>العودة إلى الاستكشاف</ActionLink></div>;
}
