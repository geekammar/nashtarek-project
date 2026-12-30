'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Icon } from '../ui/primitives';
const entries=[
  {href:'/',label:'استكشاف',icon:'home'},
  {href:'/orders',label:'طلباتي',icon:'bag'},
  {href:'/my-groups',label:'مجموعاتي',icon:'groups'},
  {href:'/account',label:'حسابي',icon:'profile'},
] as const;
export function Navigation() {
  const pathname=usePathname();
  return <nav className="ns-navigation" aria-label="التنقل الرئيسي">{entries.map(item=>{
    const active=item.href==='/'?pathname==='/':pathname===item.href||pathname.startsWith(item.href+'/');
    return <Link key={item.href} href={item.href} aria-current={active?'page':undefined} className={active?'ns-nav-link ns-nav-active':'ns-nav-link'}><Icon name={item.icon}/><span>{item.label}</span></Link>;
  })}</nav>;
}
