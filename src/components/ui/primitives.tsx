import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';
import Link from 'next/link';

export function Card({className='', ...props}: HTMLAttributes<HTMLElement>) {
  return <section className={`ns-card ${className}`} {...props} />;
}
export function Button({className='', type='button', ...props}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type={type} className={`ns-button ${className}`} {...props}/>;
}
export function ActionLink({href, children, secondary=false}: {href:string; children:ReactNode; secondary?:boolean}) {
  return <Link href={href} className={`ns-button ${secondary?'ns-button-secondary':''}`}>{children}</Link>;
}
export function Icon({name}: {name:'home'|'bag'|'groups'|'profile'|'info'|'check'|'alert'|'plus'|'next'}) {
  return <span aria-hidden="true" className={`ns-icon ns-icon-${name}`}/>;
}
export function Notice({children}: {children:ReactNode}) {
  return <div className="ns-notice"><Icon name="info"/><div>{children}</div></div>;
}
export function EmptyState({icon, title, description, action}: {icon:'bag'|'groups'|'profile'|'home'; title:string; description:string; action?:ReactNode}) {
  return <Card className="ns-empty"><span className="ns-empty-icon"><Icon name={icon}/></span><h2>{title}</h2><p>{description}</p>{action}</Card>;
}
export function PageHeading({title, description}: {title:string; description?:string}) {
  return <header className="ns-page-heading"><h1>{title}</h1>{description&&<p>{description}</p>}</header>;
}
