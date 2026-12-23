// In-Stock Converter Edge Function: turns pre-order and backorder products into in-stock products
//
// POST /functions/v1/instock   body: { "fn": "<name>", "args": { ... } }
// Headers:
//   Authorization: Bearer <SUPABASE_ANON_KEY>   (gateway check; the anon key is public by design)
//   x-sale-code: the Sale Manager's staff password (required for this tool)
//   x-sale-user: name of the person acting (URL encoded)
// Response: { ok: true, result } | { ok: false, error, code }
//
// Uses the Sale Manager's Shopify app, password and SALE_ALLOWED_ORIGINS, and the Receiving Tracker's
// SHOPIFY_FROM_LOCATION_ID (Marine Drive) and SHOPIFY_TO_LOCATION_ID (Renfrew). See INSTOCK.md.
import postgres from 'npm:postgres@3.4.5';
import { handle } from './core.js';
import { shopifyFromEnv } from '../sale-manager/shopify.js';

const allowedOrigins = (Deno.env.get('SALE_ALLOWED_ORIGINS') || '*').split(',').map((s) => s.trim()).filter(Boolean);
const shopify = shopifyFromEnv((key: string) => Deno.env.get(key));
const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { max: 3, prepare: false, idle_timeout: 20, onnotice: () => {} });
const db = {
  transaction: (fn: (tx: unknown) => Promise<unknown>) =>
    sql.begin((tx) => fn({ query: (text: string, params?: unknown[]) => tx.unsafe(text, (params || []) as never[]) }))
};

function cors(origin: string | null) {
  const allow = allowedOrigins.includes('*') ? '*' : (origin && allowedOrigins.includes(origin) ? origin : allowedOrigins[0] || '');
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-sale-code, x-sale-user',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin'
  };
}

// Caller's IP for the wrong-password lockout. A forged header only spreads attempts across "IPs";
// the per-password total limit in core.js still applies.
function clientIp(req: Request): string {
  const cf = req.headers.get('cf-connecting-ip');
  if (cf) return cf.trim();
  const forwarded = (req.headers.get('x-forwarded-for') || '').split(',').map((s) => s.trim()).filter(Boolean);
  return forwarded[0] || req.headers.get('x-real-ip') || '';
}

function reply(body: unknown, status: number, origin: string | null) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors(origin), 'Content-Type': 'application/json' } });
}

Deno.serve(async (req) => {
  const origin = req.headers.get('Origin');
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(origin) });
  if (req.method !== 'POST') return reply({ ok: false, error: 'Method not allowed' }, 405, origin);

  let body: { fn?: string; args?: unknown };
  try { body = await req.json(); } catch { return reply({ ok: false, error: 'Invalid JSON body.' }, 400, origin); }
  const fn = String(body.fn || '');
  let user = '';
  try { user = decodeURIComponent(req.headers.get('x-sale-user') || ''); } catch { user = ''; }

  try {
    const result = await handle(db, fn, body.args || {}, {
      code: req.headers.get('x-sale-code') || '', user, client: clientIp(req), shopify, locationId: Deno.env.get('SHOPIFY_FROM_LOCATION_ID') || '',
      renfrewId: Deno.env.get('SHOPIFY_TO_LOCATION_ID') || ''
    });
    return reply({ ok: true, result }, 200, origin);
  } catch (error) {
    const err = error as { message?: string; code?: string; name?: string };
    if (err && err.name === 'UserError') return reply({ ok: false, error: err.message, code: err.code || '' }, 200, origin);
    console.error(fn, error);
    // Details stay in the function log
    return reply({ ok: false, error: 'Server error. Please try again.' }, 500, origin);
  }
});
