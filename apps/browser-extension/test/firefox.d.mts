export const extensionDir: string;
export const OFFLINE_PREFS: Record<string, string | number | boolean>;

export function until<T>(
  label: string,
  check: () => T | Promise<T>,
  opts?: { timeout?: number; every?: number },
): Promise<NonNullable<T>>;

export interface BidiFirefoxOptions {
  prefs?: Record<string, string | number | boolean>;
  env?: Record<string, string>;
  profilePrefix?: string;
  bidiTimeoutMs?: number;
}

export interface BidiFirefoxSession {
  bidi: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  listeners: Set<(event: { method: string; params: Record<string, unknown> }) => void>;
  evaluate: (context: string, expression: string, opts?: { userActivation?: boolean }) => Promise<Record<string, unknown>>;
  value: <T = unknown>(context: string, expression: string) => Promise<T>;
  navigate: (context: string, url: string) => Promise<void>;
  setViewport: (context: string, width: number, height?: number, devicePixelRatio?: number) => Promise<void>;
  screenshot: (context: string, opts?: { origin?: 'document' | 'viewport' }) => Promise<Buffer>;
  click: (context: string, selector: string) => Promise<void>;
  stderr: string[];
  close: () => Promise<void>;
}

export function launchBidiFirefox(opts?: BidiFirefoxOptions): Promise<BidiFirefoxSession>;
