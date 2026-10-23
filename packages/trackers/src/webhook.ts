import { createHmac, timingSafeEqual } from 'node:crypto';

export function hmacHex(secret: string, body: Buffer, algo: 'sha256' = 'sha256'): string {
  return createHmac(algo, secret).update(body).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** GitHub: `X-Hub-Signature-256: sha256=<hex>` over the raw body. */
export function verifyGithubSignature(secret: string, headers: Headers, rawBody: Buffer) {
  const sig = headers.get('x-hub-signature-256') ?? '';
  const ok = sig.startsWith('sha256=') && safeEqual(sig.slice(7), hmacHex(secret, rawBody));
  return {
    ok,
    deliveryId: headers.get('x-github-delivery') ?? '',
    eventType: headers.get('x-github-event') ?? '',
  };
}

/** Linear: `Linear-Signature: <hex>` HMAC-SHA256; payloads older than 60 s are rejected (section 7.3). */
export function verifyLinearSignature(secret: string, headers: Headers, rawBody: Buffer, now = Date.now()) {
  const sig = headers.get('linear-signature') ?? '';
  let ok = sig !== '' && safeEqual(sig, hmacHex(secret, rawBody));
  let eventType = headers.get('linear-event') ?? '';
  try {
    const body = JSON.parse(rawBody.toString('utf8')) as {
      webhookTimestamp?: number;
      type?: string;
      action?: string;
    };
    if (typeof body.webhookTimestamp !== 'number' || Math.abs(now - body.webhookTimestamp) > 60_000)
      ok = false;
    if (!eventType && body.type) eventType = `${body.type}.${body.action ?? ''}`;
  } catch {
    ok = false;
  }
  return { ok, deliveryId: headers.get('linear-delivery') ?? '', eventType };
}
