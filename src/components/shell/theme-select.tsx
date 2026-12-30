'use client';
import { useEffect, useSyncExternalStore } from 'react';
type Theme = 'system'|'light'|'dark';
const key='nashtarek.theme';
const eventName='nashtarek-theme-change';
let volatileTheme: Theme='system';
function getPreference(): Theme {
  try { const v=window.localStorage.getItem(key); return v==='light'||v==='dark'||v==='system'?v:volatileTheme; }
  catch {return volatileTheme;}
}
function subscribe(callback:()=>void) {
  window.addEventListener('storage',callback);
  window.addEventListener(eventName,callback);
  return ()=>{window.removeEventListener('storage',callback);window.removeEventListener(eventName,callback);};
}
export function ThemeSelect() {
  const theme=useSyncExternalStore(subscribe,getPreference,():Theme=>'system');
  useEffect(()=>{if(theme==='system')delete document.documentElement.dataset.theme;else document.documentElement.dataset.theme=theme;},[theme]);
  return <label className="ns-theme"><span>المظهر</span><select value={theme} onChange={e=>{
    const v=e.target.value;if(v!=='system'&&v!=='light'&&v!=='dark')return;
    volatileTheme=v;try{window.localStorage.setItem(key,v);}catch{/* preference remains in memory */}
    window.dispatchEvent(new Event(eventName));
  }}><option value="system">النظام</option><option value="light">فاتح</option><option value="dark">داكن</option></select></label>;
}
