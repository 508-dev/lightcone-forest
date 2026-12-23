import type { Hono } from 'hono';
import { JSDOM } from 'jsdom';

export class Browser {
  readonly app: Hono;
  readonly origin: string;
  readonly cookies = new Map<string, string>();
  /** The socket address the server sees (as @hono/node-server reports it). */
  address?: string;
  constructor(app: Hono, origin = 'http://127.0.0.1:47801') { this.app = app; this.origin = origin; }
  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('cookie', [...this.cookies].map(([k,v]) => `${k}=${v}`).join('; '));
    const env = this.address ? { incoming: { socket: { remoteAddress: this.address } } } : undefined;
    const response = await this.app.request(new URL(path, this.origin), { ...init, headers }, env);
    for (const value of response.headers.getSetCookie()) {
      const [pair] = value.split(';'); const index = pair!.indexOf('=');
      this.cookies.set(pair!.slice(0,index), pair!.slice(index + 1));
    }
    return response;
  }
  async get(path: string): Promise<string> {
    let response = await this.request(path);
    for (let redirects = 0; response.status >= 300 && response.status < 400 && redirects < 10; redirects++) {
      const location = response.headers.get('location');
      if (!location) break;
      response = await this.request(location);
    }
    return response.text();
  }
  async post(path: string, values: Record<string, string>, csrf: string): Promise<Response> {
    return this.request(path, {method: 'POST', headers: {origin: this.origin}, body: new URLSearchParams({...values, csrf})});
  }
}
export function field(body: string, name: string): string {
  const dom = new JSDOM(body);
  try { return (dom.window.document.querySelector(`input[name="${name}"]`) as HTMLInputElement | null)?.value ?? ''; }
  finally { dom.window.close(); }
}
export function formValues(body: string, action: string): Record<string,string> {
  const dom=new JSDOM(body);
  try {
    const form=dom.window.document.querySelector(`form[action="${action}"]`) as HTMLFormElement;
    return Object.fromEntries(new dom.window.FormData(form).entries()) as Record<string,string>;
  } finally {dom.window.close();}
}
/** Every successful control a browser would submit for the first form matching `selector`. */
export function formData(body: string, selector: string): Record<string,string> {
  const dom=new JSDOM(body);
  try {
    const form=dom.window.document.querySelector(selector) as HTMLFormElement;
    return Object.fromEntries(new dom.window.FormData(form).entries()) as Record<string,string>;
  } finally {dom.window.close();}
}
