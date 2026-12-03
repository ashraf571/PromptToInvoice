"use client";

import React, { useEffect } from "react";
import { useRouter, usePathname } from "next/navigation";
import { useAuth } from "@/context/AuthContext";
import AppShell from "@/components/AppShell";

export default function AppLayout({ children }) {
  const { isSignedIn, isGuest, isLoaded } = useAuth();
  const router = useRouter();
  const pathname = usePathname();

  const hasAccess = isSignedIn || isGuest;

  useEffect(() => {
    if (isLoaded && !hasAccess) {
      router.replace(`/login?from=${encodeURIComponent(pathname)}`);
    }
  }, [isLoaded, hasAccess, pathname, router]);

  if (!isLoaded) {
    return (
      <div className="min-h-screen flex items-center justify-center text-gray-500">
        Loading...
      </div>
    );
  }

  if (!hasAccess) {
    return null;
  }

  return <AppShell>{children}</AppShell>;
}
