/**
 * Record a fatal process error, then exit within a bounded time even if the recorder hangs. The
 * default 3 s timer is unref'd so a fast recording exits immediately; the server keeps the event
 * loop alive long enough for the timer to fire if the insert hangs.
 */
export const CRASH_EXIT_TIMEOUT_MS = 3000;

export function recordCrashAndExit(input: {
  record: () => Promise<unknown>;
  exit: (code: number) => void;
  onLog?: (message: string) => void;
  timeoutMs?: number;
}): void {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    input.exit(1);
  };
  const timer = setTimeout(finish, input.timeoutMs ?? CRASH_EXIT_TIMEOUT_MS);
  timer.unref();
  void Promise.resolve()
    .then(input.record)
    .catch(() => {})
    .finally(() => {
      clearTimeout(timer);
      finish();
    });
}
