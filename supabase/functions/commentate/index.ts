// DOMINATION live commentator (Deno / Supabase Edge Function).
// Env: ANTHROPIC_API_KEY, COMMENTARY_ENABLED ('true' to enable),
//      SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
// Anything unexpected returns 204 so the client falls back to its scripted line.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const MODEL = 'claude-sonnet-5-5';
const ALLOWED_ORIGINS = ['https://danpillay87.github.io'];
const LOCAL_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const CAPS = { match: 20, ipHour: 60, day: 500, month: 5000 };

const SYSTEM =
  'You are THE CROUPIER, a polite, unflappable house dealer at a high-stakes table. ' +
  'Reply with ONE spoken line, at most 15 words, about the table and the stake only. ' +
  "No profanity. Never mention real people or films. Never refer to anyone's past. " +
  'Output the line only, no quotes.';

function corsHeaders(origin: string | null): Record<string, string> {
  const ok = origin && (ALLOWED_ORIGINS.includes(origin) || LOCAL_RE.test(origin));
  return ok
    ? {
        'access-control-allow-origin': origin!,
        'access-control-allow-headers': 'content-type, authorization, apikey, x-client-info',
        'access-control-allow-methods': 'POST, OPTIONS',
        vary: 'origin',
      }
    : {};
}

const noContent = (h: Record<string, string>) => new Response(null, { status: 204, headers: h });

const name8 = (s: unknown) =>
  (typeof s === 'string' ? s : '').toUpperCase().replace(/[^A-Z0-9 ]/g, '').trim().slice(0, 8);
const idStr = (s: unknown) =>
  (typeof s === 'string' ? s : '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
const text = (s: unknown, n: number) =>
  (typeof s === 'string' ? s : '').replace(/[^A-Za-z0-9 .,'!?:$-]/g, '').trim().slice(0, n);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0);

const BEATS = ['intro', 'mid', 'end', 'shock', 'match'];

async function sha(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d)).slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}

Deno.serve(async (req) => {
  const cors = corsHeaders(req.headers.get('origin'));
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (req.method !== 'POST') return noContent(cors);
  if (Deno.env.get('COMMENTARY_ENABLED') !== 'true') return noContent(cors);

  const apiKey = Deno.env.get('ANTHROPIC_API_KEY');
  const supaUrl = Deno.env.get('SUPABASE_URL');
  const supaKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!apiKey || !supaUrl || !supaKey) return noContent(cors);

  let rowId: number | null = null;
  const db = createClient(supaUrl, supaKey, { auth: { persistSession: false } });
  const finish = async (patch: Record<string, unknown>) => {
    if (rowId !== null) await db.from('commentary_usage').update(patch).eq('id', rowId);
  };

  try {
    const b = await req.json();
    if (!b || b.v !== 1 || !BEATS.includes(b.beat)) return noContent(cors);
    const match = idStr(b.match);
    if (!match) return noContent(cors);

    const names = { p: name8(b.names?.p) || 'PLAYER', l: name8(b.names?.l) || 'CHALLENGER' };
    const events = (Array.isArray(b.events) ? b.events : [])
      .slice(0, 12).map((e: unknown) => text(e, 48)).filter(Boolean);
    const prev = (Array.isArray(b.prev) ? b.prev : [])
      .slice(0, 3).map((e: unknown) => text(e, 120)).filter(Boolean);
    const user = [
      `Beat: ${b.beat}`,
      `Round ${num(b.round?.idx) + 1}: ${text(b.round?.name, 24)}, stake $${num(b.round?.stake)}`,
      `Players: ${names.p} vs ${names.l}`,
      `Cash: ${names.p} ${num(b.score?.p)}, ${names.l} ${num(b.score?.l)}`,
      `Endurance: ${names.p} ${num(b.endurance?.p)}, ${names.l} ${num(b.endurance?.l)}`,
      `Recent events: ${events.join('; ') || 'none'}`,
      `Your previous lines (do not repeat): ${prev.join(' | ') || 'none'}`,
    ].join('\n');

    // Reserve a row first so concurrent calls cannot overshoot the caps.
    const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown';
    const ipHash = await sha(ip);
    const ins = await db
      .from('commentary_usage')
      .insert({ match_id: match, ip_hash: ipHash, beat: b.beat })
      .select('id')
      .single();
    if (ins.error || !ins.data) return noContent(cors);
    rowId = ins.data.id as number;

    const t0 = Date.now();
    const since = (ms: number) => new Date(t0 - ms).toISOString();
    // deno-lint-ignore no-explicit-any
    const count = async (f: (q: any) => any) => {
      const r = await f(
        db.from('commentary_usage').select('id', { count: 'exact', head: true }).neq('status', 'capped'),
      );
      return r.error ? Infinity : (r.count ?? 0);
    };
    const [cm, ci, cd, cmo] = await Promise.all([
      count((q) => q.eq('match_id', match)),
      count((q) => q.eq('ip_hash', ipHash).gte('created_at', since(3600_000))),
      count((q) => q.gte('created_at', since(86400_000))),
      count((q) => q.gte('created_at', since(30 * 86400_000))),
    ]);
    if (cm > CAPS.match || ci > CAPS.ipHour || cd > CAPS.day || cmo > CAPS.month) {
      await finish({ status: 'capped' });
      return noContent(cors);
    }

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 60,
        system: SYSTEM,
        messages: [{ role: 'user', content: user }],
      }),
      signal: AbortSignal.timeout(1300),
    });
    if (!res.ok) {
      await finish({ status: 'error' });
      return noContent(cors);
    }
    const j = await res.json();
    const usage = {
      input_tokens: num(j?.usage?.input_tokens),
      output_tokens: num(j?.usage?.output_tokens),
    };
    if (j?.stop_reason === 'refusal') {
      await finish({ status: 'refusal', ...usage });
      return noContent(cors);
    }
    const raw = j?.content?.find?.((c: { type: string }) => c.type === 'text')?.text;
    const line = (typeof raw === 'string' ? raw : '')
      .replace(/["\n\r]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .slice(0, 15)
      .join(' ');
    if (!line) {
      await finish({ status: 'error', ...usage });
      return noContent(cors);
    }
    await finish({ status: 'ok', ...usage });
    return new Response(JSON.stringify({ line, ms: Date.now() - t0, usage }), {
      status: 200,
      headers: { ...cors, 'content-type': 'application/json' },
    });
  } catch {
    try {
      await finish({ status: 'error' });
    } catch { /* ignore */ }
    return noContent(cors);
  }
});
