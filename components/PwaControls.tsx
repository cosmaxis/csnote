import React, { useEffect, useState } from 'react';
import { Download, WifiOff, X, Smartphone } from 'lucide-react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState(false);
  const [isIOS, setIsIOS] = useState(false);

  useEffect(() => {
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    setIsInstalled(isStandalone);

    const ua = window.navigator.userAgent.toLowerCase();
    setIsIOS(/iphone|ipad|ipod/.test(ua));

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  const install = async () => {
    if (!deferredPrompt) return false;
    await deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
      setIsInstalled(true);
      setDeferredPrompt(null);
      return true;
    }
    return false;
  };

  return {
    isInstallable: Boolean(deferredPrompt),
    isInstalled,
    isIOS,
    install,
  };
}

export function useOnlineStatus() {
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return isOnline;
}

export const PWAInstallButton: React.FC<{
  onInstalled?: () => void;
  compact?: boolean;
}> = ({ onInstalled, compact = false }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) return null;

  const handleClick = async () => {
    if (isInstallable) {
      const accepted = await install();
      if (accepted) onInstalled?.();
      return;
    }
    setShowGuide(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => void handleClick()}
        title="Install Cosmaxis Lattis as a standalone offline app"
        className={`rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-[var(--content-primary)] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
          compact ? 'h-8 px-2.5 text-[11.5px]' : 'w-full h-8 px-2.5 text-[11.5px] justify-center'
        }`}
      >
        <Download className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
        <span className="truncate">{isInstallable ? 'Install App' : 'Install PWA'}</span>
      </button>

      {showGuide && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center p-4 bg-black/65 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pwa-install-guide-title"
          onClick={() => setShowGuide(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl bg-[var(--surface-default)] border border-[var(--border-default)] cosmaxis-edge shadow-2xl p-5 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Smartphone className="w-4 h-4 text-[var(--accent)]" />
                <h3
                  id="pwa-install-guide-title"
                  className="font-display font-semibold text-sm text-[var(--content-primary)]"
                >
                  Install Cosmaxis Lattis
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                aria-label="Close install instructions"
                className="w-7 h-7 rounded-lg flex items-center justify-center text-[var(--content-secondary)] hover:bg-[var(--surface-raised)] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            {isIOS ? (
              <ol className="text-xs text-[var(--content-secondary)] space-y-1.5 list-decimal list-inside leading-relaxed">
                <li>
                  Tap the <strong className="text-[var(--content-primary)]">Share</strong> button in Safari.
                </li>
                <li>
                  Scroll down and choose{' '}
                  <strong className="text-[var(--content-primary)]">Add to Home Screen</strong>.
                </li>
                <li>Launch Cosmaxis Lattis offline anytime with full local PQ encryption.</li>
              </ol>
            ) : (
              <p className="text-xs text-[var(--content-secondary)] leading-relaxed">
                Open your browser&apos;s address bar menu and choose{' '}
                <strong className="text-[var(--content-primary)]">Install Cosmaxis Lattis</strong>{' '}
                (or <strong className="text-[var(--content-primary)]">Add to Dock / Home Screen</strong>)
                to run as a standalone offline-ready app.
              </p>
            )}
            <button
              type="button"
              onClick={() => setShowGuide(false)}
              className="w-full h-9 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] text-xs font-semibold cursor-pointer"
            >
              Got it
            </button>
          </div>
        </div>
      )}
    </>
  );
};

export const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-[70px] lg:bottom-5 left-4 z-50 px-3 py-2 rounded-xl bg-amber-500/15 border border-amber-500/45 backdrop-blur-md text-xs font-medium text-amber-300 shadow-xl inline-flex items-center gap-2"
    >
      <WifiOff className="w-3.5 h-3.5 shrink-0" />
      <span>Offline mode — Local PQ Vault &amp; Search active</span>
    </div>
  );
};
