import {ActionLink, EmptyState, PageHeading} from '../../components/ui/primitives';
export default function OrdersPage() {
  return <div className="ns-stack"><PageHeading title="طلباتي"/><EmptyState icon="bag" title="متابعة طلباتك" description="ستظهر طلباتك هنا بعد ربط الحسابات ومحرك الشراء. هذه النسخة للمعاينة فقط." action={<ActionLink href="/" secondary>استكشاف</ActionLink>}/></div>;
}
