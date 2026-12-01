type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
};

export type PwaInstallStatus = 'installed' | 'available' | 'unavailable';

let deferredPrompt: InstallPromptEvent | null = null;
let isInstalled = window.matchMedia('(display-mode: standalone)').matches;
const installListeners = new Set<() => void>();

function notifyInstallListeners() {
  installListeners.forEach((listener) => listener());
}

export function subscribePwaInstall(listener: () => void) {
  installListeners.add(listener);
  return () => {
    installListeners.delete(listener);
  };
}

export function getPwaInstallStatus(): PwaInstallStatus {
  if (isInstalled || window.matchMedia('(display-mode: standalone)').matches) {
    return 'installed';
  }
  return deferredPrompt ? 'available' : 'unavailable';
}

export async function requestPwaInstall() {
  const prompt = deferredPrompt;
  if (!prompt) return null;

  deferredPrompt = null;
  notifyInstallListeners();
  await prompt.prompt();
  const { outcome } = await prompt.userChoice;
  if (outcome === 'accepted') {
    isInstalled = true;
    notifyInstallListeners();
  }
  return outcome;
}

window.addEventListener('beforeinstallprompt', (event: Event) => {
  event.preventDefault();
  deferredPrompt = event as InstallPromptEvent;
  notifyInstallListeners();
});

window.addEventListener('appinstalled', () => {
  isInstalled = true;
  deferredPrompt = null;
  notifyInstallListeners();
});

const isLocalhost =
  location.hostname === '127.0.0.1' || location.hostname === 'localhost';

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    if (import.meta.env.PROD && !isLocalhost) {
      void navigator.serviceWorker.register('/sw.js');
      return;
    }
    void navigator.serviceWorker.getRegistrations().then((regs) =>
      Promise.all(regs.map((reg) => reg.unregister())),
    );
  });
}
