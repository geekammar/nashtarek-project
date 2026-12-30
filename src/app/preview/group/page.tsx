import {GroupSummary} from '../../../components/groups/group-summary';
import {ActionLink, Notice} from '../../../components/ui/primitives';
import {previewGroup} from '../../../fixtures/group-preview';
export const metadata={title:'معاينة مجموعة'};
export default function GroupPreviewPage(){
  return <div className="ns-stack">
    <Notice>معاينة تصميمية ببيانات افتراضية. لا يمكن تسجيل طلب شراء حقيقي هنا.</Notice>
    <GroupSummary group={previewGroup}/>
    <ActionLink href="/preview/checkout">معاينة خطوات الشراء</ActionLink>
    <ActionLink href="/" secondary>العودة إلى الاستكشاف</ActionLink>
  </div>;
}
