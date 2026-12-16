export type BodyResult =
  | { ok: true; body: Buffer }
  | { ok: false; status: 413; error: string };

/** Read a request body up to `maxBytes`, rejecting larger bodies with a 413. */
export async function readBody(req: Request, maxBytes: number): Promise<BodyResult> {
  const reader = req.body?.getReader();
  if (!reader) return { ok: true, body: Buffer.alloc(0) };

  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const buf = Buffer.from(value);
    total += buf.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, status: 413, error: 'body too large' };
    }
    chunks.push(buf);
  }
  return { ok: true, body: Buffer.concat(chunks) };
}
