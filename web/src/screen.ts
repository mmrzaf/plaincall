/** Keeps the screen from switching off until `signal` is aborted. */
export function keepScreenOn(signal: AbortSignal): void {
  if (!('wakeLock' in navigator)) return;
  let lock: WakeLockSentinel | undefined;
  const release = (): void => void lock?.release().catch(() => undefined);
  const request = async (): Promise<void> => {
    if (document.visibilityState !== 'visible') return;
    try {
      lock = await navigator.wakeLock.request('screen');
      if (signal.aborted) release();
    } catch {
      // Not permitted, for example on low battery. The call works without it.
    }
  };
  // The lock is dropped whenever the page is hidden, so ask for it again.
  document.addEventListener('visibilitychange', () => void request(), { signal });
  signal.addEventListener('abort', release, { once: true });
  void request();
}
