import net from 'node:net';
import tls from 'node:tls';

/** A tiny fake SMTP server for tests. Loopback only; ports are restricted to 47811–47813. */
export interface ReceivedMail {
  mailFrom: string;
  rcptTo: string[];
  raw: string;
  headers: Array<{ name: string; value: string }>;
  header: (name: string) => string | undefined;
  text: string;
  html: string;
  authenticated: boolean;
  encrypted: boolean;
}

export interface FakeSmtpOptions {
  mode?: 'plain' | 'starttls' | 'implicit';
  tlsKey?: string | Buffer;
  tlsCert?: string | Buffer;
  username?: string;
  password?: string;
  hangGreeting?: boolean;
}

type Reply = number | 'drop';

function decodeQuotedPrintable(body: string): string {
  const withoutSoftBreak = body.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < withoutSoftBreak.length; i++) {
    const ch = withoutSoftBreak[i]!;
    if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(withoutSoftBreak.slice(i + 1, i + 3))) {
      bytes.push(parseInt(withoutSoftBreak.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(...Buffer.from(ch, 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function decodeBody(body: string, encoding: string): string {
  const value = encoding.trim().toLowerCase();
  if (value === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  if (value === 'quoted-printable') return decodeQuotedPrintable(body);
  return body;
}

function splitHeaderBody(raw: string): { head: string; body: string } {
  const match = /\r?\n\r?\n/.exec(raw);
  if (!match) return { head: raw, body: '' };
  return { head: raw.slice(0, match.index), body: raw.slice(match.index + match[0].length) };
}

function parseHeaders(head: string): Array<{ name: string; value: string }> {
  const headers: Array<{ name: string; value: string }> = [];
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && headers.length) {
      headers[headers.length - 1]!.value += ' ' + line.trim();
      continue;
    }
    const index = line.indexOf(':');
    if (index <= 0) continue;
    headers.push({ name: line.slice(0, index).trim(), value: line.slice(index + 1).trim() });
  }
  return headers;
}

function headerValue(headers: Array<{ name: string; value: string }>, name: string): string | undefined {
  return headers.find(header => header.name.toLowerCase() === name.toLowerCase())?.value;
}

function parseMime(raw: string): { headers: Array<{ name: string; value: string }>; text: string; html: string } {
  const { head, body } = splitHeaderBody(raw);
  const headers = parseHeaders(head);
  const contentType = headerValue(headers, 'content-type') ?? 'text/plain; charset=utf-8';
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  if (type.startsWith('multipart/')) {
    const boundary = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
    const marker = boundary?.[1] ?? boundary?.[2];
    if (!marker) return { headers, text: '', html: '' };
    let text = '';
    let html = '';
    for (const section of body.split(`--${marker}`)) {
      if (!section.trim() || section.startsWith('--')) continue;
      const part = section.replace(/^\r?\n/, '');
      const { head: partHead, body: partBody } = splitHeaderBody(part);
      const partHeaders = parseHeaders(partHead);
      const partType = (headerValue(partHeaders, 'content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      const decoded = decodeBody(partBody.replace(/\r?\n$/, ''), headerValue(partHeaders, 'content-transfer-encoding') ?? '7bit');
      if (partType === 'text/plain') text = decoded;
      else if (partType === 'text/html') html = decoded;
    }
    return { headers, text, html };
  }
  const decoded = decodeBody(body, headerValue(headers, 'content-transfer-encoding') ?? '7bit');
  return { headers, text: type === 'text/plain' ? decoded : '', html: type === 'text/html' ? decoded : '' };
}

export class FakeSmtp {
  readonly messages: ReceivedMail[] = [];
  readonly authAttempts: Array<{ user: string; pass: string }> = [];
  readonly commands: string[] = [];
  connections = 0;
  rcptReplies: Reply[] = [];
  dataReplies: Reply[] = [];
  mailReplies: Reply[] = [];
  bodyReplies: Reply[] = [];
  private readonly options: FakeSmtpOptions;
  private server: net.Server | tls.Server | undefined;
  private readonly sockets = new Set<net.Socket>();
  port = 0;

  constructor(options: FakeSmtpOptions = {}) { this.options = options; }

  async listen(): Promise<number> {
    const handler = (socket: net.Socket) => this.attach(socket, this.options.mode === 'implicit');
    if (this.options.mode === 'implicit') {
      this.server = tls.createServer({
        key: this.options.tlsKey, cert: this.options.tlsCert,
        secureContext: tls.createSecureContext({ key: this.options.tlsKey, cert: this.options.tlsCert }),
      }, handler);
    } else {
      this.server = net.createServer(handler);
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server!.once('error', onError);
      this.server!.listen(0, '127.0.0.1', () => {
        this.server!.off('error', onError);
        resolve();
      });
    });
    this.port = (this.server!.address() as net.AddressInfo).port;
    return this.port;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  private attach(socket: net.Socket, encrypted: boolean): void {
    this.connections++;
    this.sockets.add(socket);
    socket.on('close', () => { this.sockets.delete(socket); });
    const state = {
      socket,
      encrypted,
      buffer: '',
      mode: 'command' as 'command' | 'data',
      dataLines: [] as string[],
      mailFrom: '',
      rcptTo: [] as string[],
      authenticated: false,
      authStep: null as null | 'plain' | 'login-user' | 'login-pass',
      loginUser: '',
      dataDrop: false,
    };

    const write = (line: string) => { if (!state.socket.destroyed) state.socket.write(line + '\r\n'); };
    const finishData = () => {
      const raw = state.dataLines.join('\r\n');
      const parsed = parseMime(raw);
      this.messages.push({
        mailFrom: state.mailFrom, rcptTo: [...state.rcptTo], raw,
        headers: parsed.headers, header: name => headerValue(parsed.headers, name),
        text: parsed.text, html: parsed.html,
        authenticated: state.authenticated, encrypted: state.encrypted,
      });
      state.mode = 'command'; state.dataLines = []; state.mailFrom = ''; state.rcptTo = [];
      const reply = this.bodyReplies.shift();
      if (reply === 'drop') { state.socket.destroy(); return; }
      if (reply && reply >= 300) { write(`${reply} Message refused`); return; }
      write(`250 2.0.0 Ok: queued as ${this.messages.length}`);
    };

    const handleLine = (line: string) => {
      if (state.mode === 'data') {
        if (line === '.') { finishData(); return; }
        state.dataLines.push(line.startsWith('..') ? line.slice(1) : line);
        return;
      }
      if (state.authStep === 'plain') {
        state.authStep = null;
        this.handlePlainAuth(state, line, write);
        return;
      }
      if (state.authStep === 'login-user') {
        state.loginUser = Buffer.from(line, 'base64').toString('utf8');
        state.authStep = 'login-pass';
        write('334 UGFzc3dvcmQ6');
        return;
      }
      if (state.authStep === 'login-pass') {
        const pass = Buffer.from(line, 'base64').toString('utf8');
        state.authStep = null;
        this.checkAuth(state, state.loginUser, pass, write);
        return;
      }
      this.commands.push(line);
      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO')) {
        write('250-fake.example.test');
        write('250-AUTH PLAIN LOGIN');
        if (this.options.mode === 'starttls' && !state.encrypted) write('250-STARTTLS');
        write('250 8BITMIME');
        return;
      }
      if (upper.startsWith('HELO')) { write('250 fake.example.test'); return; }
      if (upper === 'STARTTLS' && this.options.mode === 'starttls' && !state.encrypted) {
        if (!this.options.tlsKey || !this.options.tlsCert) { write('454 Temporary TLS failure'); return; }
        write('220 2.0.0 Ready to start TLS');
        const plainSocket = state.socket;
        plainSocket.removeAllListeners();
        const secureContext = tls.createSecureContext({ key: this.options.tlsKey, cert: this.options.tlsCert });
        const secureSocket = new tls.TLSSocket(plainSocket, { isServer: true, secureContext });
        this.sockets.add(secureSocket);
        secureSocket.on('close', () => { this.sockets.delete(secureSocket); });
        state.socket = secureSocket;
        state.encrypted = true;
        state.buffer = '';
        this.listenOn(state, secureSocket, handleLine);
        return;
      }
      if (upper.startsWith('AUTH ')) {
        const rest = line.slice(5).trim();
        const [mechanismRaw, ...args] = rest.split(/\s+/);
        const mechanism = (mechanismRaw ?? '').toUpperCase();
        if (mechanism === 'PLAIN') {
          const initial = args.join('');
          if (initial) this.handlePlainAuth(state, initial, write);
          else { state.authStep = 'plain'; write('334 '); }
          return;
        }
        if (mechanism === 'LOGIN') {
          state.authStep = 'login-user';
          write('334 VXNlcm5hbWU6');
          return;
        }
        write('504 5.5.4 Unrecognized authentication type');
        return;
      }
      if (upper.startsWith('MAIL FROM:')) {
        const reply = this.mailReplies.shift();
        if (reply === 'drop') { state.socket.destroy(); return; }
        if (reply && reply >= 300) { write(`${reply} Mail refused`); return; }
        state.mailFrom = /<([^>]*)>/.exec(line)?.[1] ?? '';
        state.rcptTo = []; state.dataLines = [];
        write('250 2.1.0 Ok');
        return;
      }
      if (upper.startsWith('RCPT TO:')) {
        const reply = this.rcptReplies.shift();
        if (reply === 'drop') { state.socket.destroy(); return; }
        if (reply && reply >= 300) { write(`${reply} Recipient refused`); state.mailFrom = ''; state.rcptTo = []; return; }
        state.rcptTo.push(/<([^>]*)>/.exec(line)?.[1] ?? '');
        write('250 2.1.5 Ok');
        return;
      }
      if (upper === 'DATA') {
        const reply = this.dataReplies.shift();
        if (reply === 'drop') { state.socket.destroy(); return; }
        if (reply && reply >= 300) { write(`${reply} Data refused`); return; }
        if (!state.rcptTo.length) { write('503 5.5.1 Error: need RCPT command'); return; }
        state.mode = 'data'; state.dataLines = [];
        write('354 End data with <CR><LF>.<CR><LF>');
        return;
      }
      if (upper === 'RSET') { state.mailFrom = ''; state.rcptTo = []; state.mode = 'command'; write('250 2.0.0 Ok'); return; }
      if (upper === 'NOOP') { write('250 2.0.0 Ok'); return; }
      if (upper === 'QUIT') { write('221 2.0.0 Bye'); state.socket.end(); return; }
      write('502 5.5.2 Command not recognized');
    };

    this.listenOn(state, socket, handleLine);
    if (!this.options.hangGreeting) write('220 fake.example.test ESMTP');
  }

  private listenOn(state: { socket: net.Socket; buffer: string }, socket: net.Socket, handleLine: (line: string) => void): void {
    state.socket = socket;
    socket.on('data', chunk => {
      state.buffer += chunk.toString('utf8');
      for (;;) {
        const index = state.buffer.indexOf('\n');
        if (index < 0) break;
        const line = state.buffer.slice(0, index).replace(/\r$/, '');
        state.buffer = state.buffer.slice(index + 1);
        handleLine(line);
      }
    });
    socket.on('error', () => {});
  }

  private handlePlainAuth(state: { authenticated: boolean }, encoded: string, write: (line: string) => void): void {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const parts = decoded.split('\0');
    const user = parts.length >= 3 ? parts[1] ?? '' : parts[0] ?? '';
    const pass = parts.length >= 3 ? parts[2] ?? '' : parts[1] ?? '';
    this.checkAuth(state, user, pass, write);
  }

  private checkAuth(state: { authenticated: boolean }, user: string, pass: string, write: (line: string) => void): void {
    this.authAttempts.push({ user, pass });
    if (this.options.username !== undefined && this.options.password !== undefined
      && (user !== this.options.username || pass !== this.options.password)) {
      write('535 5.7.8 Authentication credentials invalid');
      return;
    }
    state.authenticated = true;
    write('235 2.7.0 Authentication successful');
  }
}
