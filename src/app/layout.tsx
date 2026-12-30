import type { Metadata } from 'next';
import { AppShell } from '../components/shell/app-shell';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'نشترك', template: '%s | نشترك' },
  description: 'شراء جماعي منظم',
  icons: { icon: '/brand/app-icon.svg' },
};
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="ar" dir="rtl"><body><AppShell>{children}</AppShell></body></html>;
}
