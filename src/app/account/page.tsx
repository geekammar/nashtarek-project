import {EmptyState, PageHeading} from '../../components/ui/primitives';
export default function AccountPage() {
  return <div className="ns-stack"><PageHeading title="حسابي"/><EmptyState icon="profile" title="الحساب والتحقق" description="تسجيل الدخول وإدارة بيانات الحساب غير متاحين في نسخة المعاينة الحالية."/></div>;
}
