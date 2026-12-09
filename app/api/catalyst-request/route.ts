import { NextResponse } from 'next/server';

async function getZohoAccessToken(): Promise<string | null> {
  try {
    const res = await fetch('https://accounts.zoho.com/oauth/v2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        refresh_token: process.env.ZOHO_REFRESH_TOKEN!,
        client_id:     process.env.ZOHO_CLIENT_ID!,
        client_secret: process.env.ZOHO_CLIENT_SECRET!,
        grant_type:    'refresh_token',
      }),
    });
    const data = await res.json();
    return data.access_token ?? null;
  } catch { return null; }
}

async function sendZohoEmail(
  accessToken: string,
  to: string,
  subject: string,
  body: string,
): Promise<boolean> {
  try {
    const accountId = process.env.ZOHO_MAIL_ACCOUNT_ID!;
    const res = await fetch(`https://mail.zoho.com/api/accounts/${accountId}/messages`, {
      method: 'POST',
      headers: {
        'Authorization': `Zoho-oauthtoken ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fromAddress: 'ian@crossoverresearch.com',
        toAddress:   to,
        subject,
        content:     body,
        mailFormat:  'html',
      }),
    });
    const d = await res.json();
    return d.status?.code === 200 || res.ok;
  } catch { return false; }
}

async function sendCliqNotification(text: string): Promise<void> {
  const url = process.env.CLIQ_LEAD_URL;
  if (!url) return;
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  }).catch(() => {});
}

const LIMITS: Record<string, number> = { firstName: 100, lastName: 100, email: 254, firm: 200, orgType: 100, mandate: 500 };
const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

// Cliq markup: strip formatting chars and line breaks so input can't forge lines.
function cliq(s: string): string {
  return s.replace(/[\r\n*_`~\[\]]/g, ' ');
}

// Best-effort per-IP limit (per serverless instance): 5 requests per 10 minutes.
const WINDOW_MS = 10 * 60 * 1000;
const MAX_HITS = 5;
const hits = new Map<string, number[]>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > MAX_HITS;
}

export async function POST(request: Request) {
  try {
    const ip = request.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'unknown';
    if (rateLimited(ip)) return NextResponse.json({ error: 'Too many requests' }, { status: 429 });

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Invalid request' }, { status: 400 });

    // Honeypot: real users never fill the hidden "website" field. Pretend success.
    if (body.website) return NextResponse.json({ success: true });

    const f: Record<string, string> = {};
    for (const [k, max] of Object.entries(LIMITS)) {
      const v = body[k] ?? '';
      if (typeof v !== 'string' || v.length > max) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
      f[k] = v.trim();
    }
    if (!f.firstName || !f.firm || !EMAIL_RE.test(f.email)) {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }

    const h = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, esc(v)]));
    const c = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, cliq(v)]));

    // ── Email + Cliq notification ────────────────────────────────────────────
    const notifyTo    = process.env.NOTIFY_TO_EMAIL ?? 'ian@crossoverresearch.com';
    const subject     = `New Catalyst Request. ${f.firstName} ${f.lastName} · ${f.firm}`.replace(/[\r\n]/g, ' ');
    const htmlBody    = `
      <div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:24px">
        <h2 style="margin:0 0 16px">New Catalyst Request</h2>
        <table style="width:100%;border-collapse:collapse;font-size:14px">
          <tr><td style="padding:8px 0;color:#666;width:120px">Name</td><td><strong>${h.firstName} ${h.lastName}</strong></td></tr>
          <tr><td style="padding:8px 0;color:#666">Email</td><td><a href="mailto:${h.email}">${h.email}</a></td></tr>
          <tr><td style="padding:8px 0;color:#666">Firm</td><td>${h.firm} (${h.orgType})</td></tr>
          <tr><td style="padding:8px 0;color:#666">Target</td><td>${h.mandate || '—'}</td></tr>
        </table>
        <p style="margin-top:20px;font-size:12px;color:#999">Submitted via sell-side-sample-ts.vercel.app</p>
      </div>
    `;

    let emailSent = false;
    const accessToken = await getZohoAccessToken();
    if (accessToken) {
      emailSent = await sendZohoEmail(accessToken, notifyTo, subject, htmlBody);
    }

    // Always send Cliq. guaranteed channel
    const cliqText = `*New Catalyst Request*\n*Name:* ${c.firstName} ${c.lastName}\n*Email:* ${c.email}\n*Firm:* ${c.firm} (${c.orgType})\n*Target:* ${c.mandate || 'not specified'}${emailSent ? '' : '\n_(email notification failed. check Zoho scopes)_'}`;
    await sendCliqNotification(cliqText);

    return NextResponse.json({ success: true });
  } catch (e) {
    console.error('Catalyst request error:', e);
    return NextResponse.json({ error: 'Failed' }, { status: 500 });
  }
}
