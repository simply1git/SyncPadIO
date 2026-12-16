import { useState, useEffect, useCallback } from 'react';

export function usePWAInstall() {
  const [canInstall, setCanInstall] = useState(false);
  const [isInstalled, setIsInstalled] = useState(false);
  const [isIOS, setIsIOS] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    // Check if already running as installed standalone app
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      Boolean((navigator as unknown as { standalone?: boolean }).standalone) ||
      document.referrer.includes('android-app://');

    setIsInstalled(isStandalone);

    // Detect iOS Safari
    const ua = window.navigator.userAgent.toLowerCase();
    const isAppleMobile = /iphone|ipad|ipod/.test(ua) && !('MSStream' in window);
    setIsIOS(isAppleMobile);

    // Do not call preventDefault(): lets Chromium display its native install UI cleanly
    // without logging "Banner not shown: beforeinstallpromptevent.preventDefault() called."
    const handleBeforeInstall = () => {
      setCanInstall(true);
    };

    const handleAppInstalled = () => {
      setIsInstalled(true);
      setCanInstall(false);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstall);
    window.addEventListener('appinstalled', handleAppInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstall);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  const triggerInstall = useCallback(async (): Promise<boolean> => {
    return false;
  }, []);

  return {
    isInstallable: canInstall || isIOS,
    hasNativePrompt: false,
    isInstalled,
    isIOS,
    triggerInstall,
  };
}
