import {ActionLink, EmptyState, PageHeading} from '../../components/ui/primitives';
export default function MyGroupsPage() {
  return <div className="ns-stack"><PageHeading title="مجموعاتي"/><EmptyState icon="groups" title="نظّم مجموعاتك" description="سيكون بإمكانك إنشاء المجموعات ومتابعة الالتزامات بعد توصيل محرك المجموعة." action={<ActionLink href="/preview/group" secondary>معاينة مجموعة</ActionLink>}/><ActionLink href="/preview/organizer">معاينة إنشاء مجموعة</ActionLink></div>;
}
