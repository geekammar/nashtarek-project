import { ActionLink, Card, Notice, PageHeading } from '../components/ui/primitives';
export default function HomePage() {
  return <div className="ns-stack">
    <PageHeading title="نشترك" description="معًا نشتري بقيمة أفضل."/>
    <Card className="ns-welcome">
      <h2>استكشف الشراء الجماعي</h2>
      <p>انضم إلى مجموعة على عرض موجود، وساهم بكمية الشراء التي تناسبك.</p>
      <Notice>المنصة قيد التطوير. لا تتوفر طلبات شراء حقيقية في هذه النسخة.</Notice>
      <ActionLink href="/preview/group">معاينة مجموعة تجريبية</ActionLink>
    </Card>
  </div>;
}
