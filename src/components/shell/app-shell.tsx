import type { ReactNode } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { Navigation } from './navigation';
import { ThemeSelect } from './theme-select';
export function AppShell({children}:{children:ReactNode}) {
  return <>
    <a className="ns-skip" href="#main-content">انتقل إلى المحتوى</a>
    <header className="ns-header"><div className="ns-header-inner">
      <Link href="/" className="ns-brand" aria-label="نشترك — الرئيسية">
        <Image className="ns-logo-light" src="/brand/logo-light.svg" alt="" width={156} height={66} priority unoptimized/>
        <Image className="ns-logo-dark" src="/brand/logo-dark.svg" alt="" width={156} height={66} priority unoptimized/>
      </Link>
      <ThemeSelect/>
    </div></header>
    <main tabIndex={-1} id="main-content" className="ns-main">{children}</main>
    <Navigation/>
  </>;
}
