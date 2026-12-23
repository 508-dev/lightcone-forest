import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * A tiny fake Stripe REST server for tests. Loopback only, ephemeral port, obviously fake ids
 * and fake prices. It returns API 2025-03-31.basil shapes (item-level current_period_end and
 * invoice parent subscription links) and records every request.
 */
export interface FakeStripeRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  form: Record<string, string>;
  query: Record<string, string>;
}

export interface FakeStripeCustomer {
  id: string;
  object: 'customer';
  email: string;
  metadata: Record<string, string>;
  deleted?: boolean;
}

export interface FakeStripeSubscription {
  id: string;
  object: 'subscription';
  customer: string;
  status: 'active' | 'trialing' | 'past_due' | 'unpaid' | 'canceled' | 'incomplete' | 'incomplete_expired' | 'paused';
  current_period_end: number;
  metadata: Record<string, string>;
  cancel_at_period_end: boolean;
  created: number;
  ended_at?: number | null;
  canceled_at?: number | null;
}

export interface FakeStripeSession {
  id: string;
  object: string;
  url: string;
  form: Record<string, string>;
}

export interface FakeStripeFailure {
  status: number;
  code?: string;
  type?: string;
}

export class FakeStripe {
  readonly customers = new Map<string, FakeStripeCustomer>();
  readonly subscriptions = new Map<string, FakeStripeSubscription>();
  readonly checkoutSessions: FakeStripeSession[] = [];
  readonly portalSessions: FakeStripeSession[] = [];
  readonly requests: FakeStripeRequest[] = [];
  /** Short names of completed operations, in order (for example subscription.cancel, customer.delete). */
  readonly calls: string[] = [];
  /** Extra final invoices created when a subscription is cancelled, keyed by customer id. */
  readonly invoices: Array<{ id: string; customer: string; subscription: string; status: string }> = [];
  failNext: FakeStripeFailure[] = [];
  down = false;
  delayMs = 0;
  port = 0;
  private server: Server | undefined;
  private counter = 0;
  private idempotency = new Map<string, { status: number; body: unknown }>();

  get baseUrl(): string { return `http://127.0.0.1:${this.port}`; }

  async listen(): Promise<number> {
    this.server = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server!.once('error', onError);
      this.server!.listen(0, '127.0.0.1', () => {
        this.server!.off('error', onError);
        resolve();
      });
    });
    this.port = (this.server.address() as { port: number }).port;
    return this.port;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = undefined;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  reset(): void {
    this.customers.clear();
    this.subscriptions.clear();
    this.checkoutSessions.length = 0;
    this.portalSessions.length = 0;
    this.requests.length = 0;
    this.calls.length = 0;
    this.invoices.length = 0;
    this.failNext = [];
    this.down = false;
    this.delayMs = 0;
    this.counter = 0;
    this.idempotency.clear();
  }

  addCustomer(input: { email?: string; workspaceId?: string; id?: string } = {}): FakeStripeCustomer {
    const id = input.id ?? `cus_fake_${++this.counter}`;
    const customer: FakeStripeCustomer = {
      id, object: 'customer', email: input.email ?? 'reader@example.test',
      metadata: input.workspaceId ? { workspace_id: input.workspaceId } : {},
    };
    this.customers.set(id, customer);
    return customer;
  }

  addSubscription(input: {
    id?: string; customer: string; status?: FakeStripeSubscription['status'];
    currentPeriodEnd?: Date | number; metadata?: Record<string, string>; cancelAtPeriodEnd?: boolean;
    created?: number; endedAt?: number | null;
  }): FakeStripeSubscription {
    const id = input.id ?? `sub_fake_${++this.counter}`;
    const period = input.currentPeriodEnd instanceof Date
      ? Math.floor(input.currentPeriodEnd.getTime() / 1000)
      : input.currentPeriodEnd ?? Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
    const created = input.created ?? Math.floor(Date.now() / 1000) + this.counter;
    const status = input.status ?? 'active';
    const subscription: FakeStripeSubscription = {
      id, object: 'subscription', customer: input.customer, status,
      current_period_end: period, metadata: input.metadata ?? {},
      cancel_at_period_end: input.cancelAtPeriodEnd === true,
      created,
      ...(input.endedAt !== undefined ? { ended_at: input.endedAt } : {}),
    };
    if (status === 'canceled' || status === 'incomplete_expired') {
      subscription.ended_at ??= Math.floor(Date.now() / 1000);
      subscription.canceled_at = subscription.ended_at;
    }
    this.subscriptions.set(id, subscription);
    return subscription;
  }

  setSubscription(id: string, patch: Partial<FakeStripeSubscription>): void {
    const existing = this.subscriptions.get(id);
    if (!existing) throw new Error(`No fake subscription ${id}`);
    Object.assign(existing, patch);
    if (existing.status === 'canceled' || existing.status === 'incomplete_expired') {
      existing.ended_at ??= Math.floor(Date.now() / 1000);
      existing.canceled_at ??= existing.ended_at;
    }
  }

  /** The 2025-03-31.basil subscription object: item-level billing period, no top-level period. */
  private serializeSubscription(subscription: FakeStripeSubscription): Record<string, unknown> {
    return {
      id: subscription.id,
      object: 'subscription',
      customer: subscription.customer,
      status: subscription.status,
      metadata: subscription.metadata,
      cancel_at_period_end: subscription.cancel_at_period_end,
      created: subscription.created,
      ...(subscription.ended_at ? { ended_at: subscription.ended_at } : {}),
      ...(subscription.canceled_at ? { canceled_at: subscription.canceled_at } : {}),
      items: {
        object: 'list',
        data: [{
          id: `si_fake_${subscription.id}`,
          object: 'subscription_item',
          current_period_start: subscription.created,
          current_period_end: subscription.current_period_end,
        }],
      },
    };
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
  }

  private error(res: ServerResponse, status: number, code = 'invalid_request_error', type = 'invalid_request_error'): void {
    this.send(res, status, { error: { code, type, message: 'fake stripe error' } });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const rawBody = method === 'GET' ? '' : await this.readBody(req);
    const rawHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') rawHeaders[key.toLowerCase()] = value;
      else if (Array.isArray(value)) rawHeaders[key.toLowerCase()] = value.join(',');
    }
    const form = Object.fromEntries(new URLSearchParams(rawBody));
    const query = Object.fromEntries(url.searchParams);
    const record: FakeStripeRequest = { method, path: url.pathname, headers: rawHeaders, form, query };
    this.requests.push(record);
    if (this.delayMs > 0) await new Promise(resolve => setTimeout(resolve, this.delayMs));
    if (this.down) return this.error(res, 503, 'api_error', 'api_error');
    const failure = this.failNext.shift();
    if (failure) return this.error(res, failure.status, failure.code ?? 'invalid_request_error', failure.type ?? 'api_error');

    const auth = rawHeaders.authorization ?? '';
    if (!auth.startsWith('Bearer ') || auth.length <= 'Bearer '.length) return this.error(res, 401, 'api_key_missing', 'authentication_error');

    const path = url.pathname;
    const key = method === 'POST' ? rawHeaders['idempotency-key'] : undefined;
    if (method === 'POST' && !key) return this.error(res, 400, 'idempotency_key_missing');
    const cacheKey = key ? `${method} ${path} ${key}` : '';
    if (cacheKey && this.idempotency.has(cacheKey)) {
      const cached = this.idempotency.get(cacheKey)!;
      return this.send(res, cached.status, cached.body);
    }
    const respond = (status: number, body: unknown): void => {
      if (cacheKey) this.idempotency.set(cacheKey, { status, body });
      this.send(res, status, body);
    };

    if (method === 'POST' && path === '/v1/customers') {
      const customer = this.addCustomer({ email: form.email, workspaceId: form['metadata[workspace_id]'] });
      this.calls.push('customer.create');
      return respond(200, customer);
    }
    if (method === 'POST' && path === '/v1/checkout/sessions') {
      const customerId = form.customer ?? '';
      if (!this.customers.has(customerId)) return this.error(res, 404, 'resource_missing');
      const id = `cs_fake_${++this.counter}`;
      const session: FakeStripeSession = { id, object: 'checkout.session', url: `https://checkout.fake-stripe.test/session/${id}`, form };
      this.checkoutSessions.push(session);
      this.calls.push('checkout.create');
      return respond(200, { id, object: 'checkout.session', url: session.url, customer: customerId, subscription: null, metadata: { workspace_id: form['metadata[workspace_id]'] ?? '' } });
    }
    if (method === 'POST' && path === '/v1/billing_portal/sessions') {
      const customerId = form.customer ?? '';
      if (!this.customers.has(customerId)) return this.error(res, 404, 'resource_missing');
      const id = `bps_fake_${++this.counter}`;
      const session: FakeStripeSession = { id, object: 'billing_portal.session', url: `https://portal.fake-stripe.test/session/${id}`, form };
      this.portalSessions.push(session);
      this.calls.push('portal.create');
      return respond(200, { id, object: 'billing_portal.session', url: session.url });
    }
    if (method === 'GET' && path === '/v1/subscriptions') {
      const customerId = query.customer ?? '';
      if (!customerId) return this.error(res, 400, 'missing_customer');
      const data = [...this.subscriptions.values()]
        .filter(subscription => subscription.customer === customerId)
        .map(subscription => this.serializeSubscription(subscription));
      return respond(200, { object: 'list', data, has_more: false, url: '/v1/subscriptions' });
    }
    const subMatch = /^\/v1\/subscriptions\/([^/]+)$/.exec(path);
    if (subMatch) {
      const id = decodeURIComponent(subMatch[1]!);
      const subscription = this.subscriptions.get(id);
      if (method === 'GET') {
        if (!subscription) return this.error(res, 404, 'resource_missing');
        return respond(200, this.serializeSubscription(subscription));
      }
      if (method === 'POST') {
        if (!subscription || subscription.status === 'canceled') return this.error(res, 404, 'resource_missing');
        if (form.cancel_at_period_end === 'true') {
          subscription.cancel_at_period_end = true;
          this.calls.push('subscription.cancel_at_period_end');
          return respond(200, this.serializeSubscription(subscription));
        }
        return this.error(res, 400, 'invalid_request_error');
      }
      if (method === 'DELETE') {
        if (!subscription || subscription.status === 'canceled') return this.error(res, 404, 'resource_missing');
        subscription.status = 'canceled';
        subscription.cancel_at_period_end = false;
        subscription.ended_at = Math.floor(Date.now() / 1000);
        subscription.canceled_at = subscription.ended_at;
        this.invoices.push({
          id: `in_fake_${++this.counter}`, customer: subscription.customer,
          subscription: subscription.id, status: 'finalized',
        });
        this.calls.push('subscription.cancel');
        return respond(200, this.serializeSubscription(subscription));
      }
    }
    const customerMatch = /^\/v1\/customers\/([^/]+)$/.exec(path);
    if (customerMatch) {
      const id = decodeURIComponent(customerMatch[1]!);
      const customer = this.customers.get(id);
      if (method === 'DELETE') {
        if (!customer || customer.deleted) return this.error(res, 404, 'resource_missing');
        const active = [...this.subscriptions.values()].some(sub => sub.customer === id && sub.status !== 'canceled');
        if (active) return this.error(res, 400, 'subscription_active');
        customer.deleted = true;
        this.calls.push('customer.delete');
        return respond(200, { id, object: 'customer', deleted: true });
      }
    }
    return this.error(res, 404, 'resource_missing');
  }
}
