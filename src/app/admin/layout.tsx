'use client';

import { useState, useEffect, useCallback } from 'react';
import { usePathname } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import AdminSidebar from '@/components/AdminSidebar';
import AdminHeader from '@/components/AdminHeader';
import { AUTH_STATE_CHANGED_EVENT } from '@/lib/auth-client';

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const isLoginRoute = pathname === '/admin/login';
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [adminUser, setAdminUser] = useState<{ email: string; name: string } | null>(null);
  const [checkingSession, setCheckingSession] = useState(!isLoginRoute);

  const verifyAdminSession = useCallback(async () => {
    if (isLoginRoute) return;
    try {
      const res = await fetch('/api/auth/me?scope=admin', { cache: 'no-store' });
      const data = res.ok ? await res.json() : null;
      if (data?.authenticated && data.user && data.user.role === 'ADMIN') {
        setAdminUser({ email: data.user.email, name: data.user.name });
        setCheckingSession(false);
      } else {
        setAdminUser(null);
        setCheckingSession(true);
        window.location.replace('/admin/login');
      }
    } catch {
      setAdminUser(null);
      setCheckingSession(true);
      window.location.replace('/admin/login');
    }
  }, [isLoginRoute]);

  useEffect(() => {
    if (isLoginRoute) return;

    const timer = window.setTimeout(() => {
      void verifyAdminSession();
    }, 0);

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setAdminUser(null);
        setCheckingSession(true);
        void verifyAdminSession();
      }
    };

    const handleAuthChanged = () => {
      void verifyAdminSession();
    };

    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener(AUTH_STATE_CHANGED_EVENT, handleAuthChanged);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener(AUTH_STATE_CHANGED_EVENT, handleAuthChanged);
    };
  }, [isLoginRoute, verifyAdminSession]);

  // If on login route, render children full screen without sidebar/header
  if (isLoginRoute) {
    return <>{children}</>;
  }

  if (checkingSession || !adminUser) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[#F9FAFB] text-[#0A0A0A]">
        <Loader2 className="h-8 w-8 animate-spin text-[#0089CF]" />
        <p className="text-xs font-medium text-[#6B7280]">Verifying administrator session...</p>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen bg-[#F9FAFB] text-[#0A0A0A]">
      <AdminSidebar
        isOpen={mobileSidebarOpen}
        onClose={() => setMobileSidebarOpen(false)}
      />
      <div className="flex-grow flex flex-col min-w-0">
        <AdminHeader
          adminUser={adminUser}
          onToggleMobileSidebar={() => setMobileSidebarOpen(true)}
          onLogoutStart={() => {
            setAdminUser(null);
            setCheckingSession(true);
          }}
        />
        <main className="relative flex-grow overflow-y-auto p-4 sm:p-6 lg:p-8">{children}</main>
      </div>
    </div>
  );
}
