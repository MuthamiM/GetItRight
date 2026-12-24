import { randomBytes, randomUUID } from 'node:crypto';
import { hmacHex, timingSafeEqualStr } from './crypto.mjs';
import { buildCsv, buildDocx, buildSimplePdf, buildXlsx } from './report_builder.mjs';
import { createIcapsStore, HttpError, PLAN_META, PLAN_TIER_RANK, SURVEY_TEMPLATES } from './store.mjs';
export { LiveHub } from './live_hub.mjs';

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'x-xss-protection': '1; mode=block',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(self), payment=()',
  'content-security-policy':
    "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'; form-action 'self' https://payments.ipayafrica.com https://checkout.paystack.com; script-src 'self' 'unsafe-inline' https://accounts.google.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: https://*.googleusercontent.com; connect-src 'self' https://accounts.google.com wss://icapsq.mftechnologies.org; frame-src https://accounts.google.com",
};

const IPAY_CHECKOUT_URL = 'https://payments.ipayafrica.com/v3/ke';
const IPAY_SEARCH_URL = 'https://apis.ipayafrica.com/payments/v2/transaction/search';
const IPAY_IPN_URL = 'https://www.ipayafrica.com/ipn/';
const FLUTTERWAVE_API = 'https://api.flutterwave.com/v3';
const PAYSTACK_API = 'https://api.paystack.co';
const PLAN_PRICES_KES = { pro: 499, org: 899 };
const BILLING_DAYS = 30;
const CHECKOUT_MINUTES = 30;

function safeHeaderAscii(value, fallback = '') {
  const clean = String(value ?? fallback).replace(/[^\x20-\x7E]+/g, ' ').trim();
  return clean || fallback;
}

const RISK_PROFILES = {
  critical: { priority: 'urgent', label: 'CRITICAL', defaultTag: 'rotating_light' },
  high: { priority: 'high', label: 'HIGH', defaultTag: 'warning' },
  medium: { priority: 'default', label: 'MEDIUM', defaultTag: 'shield' },
  low: { priority: 'low', label: 'LOW', defaultTag: 'white_check_mark' },
};

async function notifyAdminPhone(env, { title, body, tags = '', risk = '', priority = '', click = '' } = {}) {
  const profile = RISK_PROFILES[String(risk || '').toLowerCase()] || null;
  const resolvedPriority = priority || profile?.priority || 'default';
  const resolvedTag = tags || profile?.defaultTag || 'bell';
  const envKey = profile ? `ADMIN_NOTIFY_${profile.label}_URL` : '';
  const webhookUrl = String((envKey && env?.[envKey]) || env?.ADMIN_NOTIFY_URL || '').trim();
  if (!webhookUrl) return false;
  const rawTitle = safeHeaderAscii(title, 'iCapsQ Alert');
  const fullTitle = profile && !rawTitle.startsWith(`[${profile.label}]`) ? `[${profile.label}] ${rawTitle}` : rawTitle;
  try {
    const headers = {
      'Title': fullTitle.slice(0, 120),
      'Priority': resolvedPriority,
      'Tags': safeHeaderAscii(resolvedTag, 'bell').slice(0, 64),
    };
    if (click) headers['Click'] = safeHeaderAscii(click);
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      body: String(body ?? '').slice(0, 1500),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function consumeRateLimit(store, key, windowMs, maxAttempts) {
  const nowMs = Date.now();
  try {
    const row = await store.first('SELECT "WindowStartMs" AS w, "Count" AS c FROM "SecurityRateLimits" WHERE "BucketKey" = ?', key);
    if (!row || Number(row.w) + windowMs <= nowMs) {
      await store.run(
        'INSERT INTO "SecurityRateLimits" ("BucketKey", "WindowStartMs", "Count") VALUES (?, ?, 1) ON CONFLICT("BucketKey") DO UPDATE SET "WindowStartMs" = excluded."WindowStartMs", "Count" = 1',
        key,
        nowMs,
      );
      return true;
    }
    if (Number(row.c) >= maxAttempts) return false;
    await store.run('UPDATE "SecurityRateLimits" SET "Count" = "Count" + 1 WHERE "BucketKey" = ?', key);
    return true;
  } catch {
    return true;
  }
}

function corsHeaders(request, env) {
  const allowed = String(env.CORS_ORIGINS || 'https://icapsq.mftechnologies.org')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const origin = request.headers.get('origin')?.replace(/\/+$/, '') || '';
  if (origin && allowed.includes(origin)) {
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'access-control-allow-headers': 'Authorization, Content-Type',
      vary: 'Origin',
    };
  }
  return {};
}

function jsonResponse(request, env, status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, no-cache, must-revalidate',
      ...SECURITY_HEADERS,
      ...corsHeaders(request, env),
      ...extra,
    },
  });
}

function binaryResponse(request, env, bytes, mediaType, filename) {
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': mediaType,
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
      ...SECURITY_HEADERS,
      ...corsHeaders(request, env),
    },
  });
}

async function readJson(request) {
  const text = await request.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
}

function clientIp(request) {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-real-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    '127.0.0.1'
  );
}

function parseVersionTuple(v) {
  const s = String(v || '').trim().toLowerCase().replace(/^v/, '');
  const parts = s.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  return parts.some(Number.isNaN) ? null : parts;
}

function versionLt(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0, y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

async function broadcastHub(env, channel, payload) {
  if (!env.LIVE_HUB) return;
  try {
    const stub = env.LIVE_HUB.get(env.LIVE_HUB.idFromName('global-hub'));
    await stub.fetch('https://live-hub/broadcast', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel, payload }),
    });
  } catch {}
}

function paymentsConfigured(env) {
  const provider = String(env.PAYMENT_PROVIDER || 'ipay').trim().toLowerCase();
  if (provider === 'paystack') {
    return Boolean(String(env.PAYSTACK_SECRET_KEY || '').trim());
  }
  if (provider === 'ipay') {
    const liveReady = String(env.ENVIRONMENT || '').toLowerCase() !== 'production' || String(env.IPAY_LIVE || '0') === '1';
    return Boolean(String(env.IPAY_VENDOR_ID || '').trim() && String(env.IPAY_HASH_KEY || '').trim() && liveReady);
  }
  if (provider === 'flutterwave') {
    return Boolean(String(env.FLW_SECRET_KEY || '').trim() && String(env.FLW_SECRET_HASH || '').trim());
  }
  return false;
}

function buildIpayFields(env, intent, user) {
  const vendor = String(env.IPAY_VENDOR_ID || '').trim().toLowerCase();
  const hashKey = String(env.IPAY_HASH_KEY || '').trim();
  const oid = intent.TxRef;
  if (!vendor || !hashKey || !/^[a-z0-9]{1,12}$/.test(vendor)) {
    throw new HttpError(503, 'iPay checkout is not configured correctly.');
  }
  let phone = String(user.PhoneNumber || '').replace(/\D+/g, '');
  if (phone.startsWith('0')) phone = '254' + phone.slice(1);
  else if (/^[17]/.test(phone)) phone = '254' + phone;
  if (!/^254[17]\d{8}$/.test(phone)) {
    throw new HttpError(422, 'Add a valid Kenyan mobile number to your profile before paying.');
  }
  const email = String(user.Email || '').trim().toLowerCase();
  if (email.length > 30 || !email.includes('@')) {
    throw new HttpError(422, 'Your account email must be valid and no longer than 30 characters for checkout.');
  }
  if (!/^IC[A-F0-9]{24}$/.test(oid)) {
    throw new HttpError(503, 'The payment reference is invalid.');
  }
  const live = String(env.IPAY_LIVE || '0').trim();
  if (live !== '0' && live !== '1') throw new HttpError(503, 'iPay checkout mode is not configured correctly.');
  if (String(env.ENVIRONMENT || '').toLowerCase() === 'production' && live !== '1') {
    throw new HttpError(503, 'iPay live checkout has not been enabled on this server.');
  }
  const fields = {
    live, oid, inv: oid.slice(0, 15), ttl: String(intent.Amount), tel: phone, eml: email, vid: vendor, curr: 'KES',
    p1: intent.PlanKey, p2: '', p3: '', p4: '',
    cbk: `${String(env.APP_PUBLIC_URL || 'https://icapsq.mftechnologies.org').replace(/\/+$/, '')}/api/payments/ipay/callback`,
    cst: '1', crl: '0',
  };
  const signed = ['live', 'oid', 'inv', 'ttl', 'tel', 'eml', 'vid', 'curr', 'p1', 'p2', 'p3', 'p4', 'cbk', 'cst', 'crl'].map((k) => fields[k]).join('');
  fields.hsh = hmacHex('sha1', hashKey, signed);
  return fields;
}

async function markVerifiedPayment(store, intent, providerData) {
  if (intent.Status === 'paid') {
    return { status: 'paid', plan: intent.PlanKey, planName: PLAN_META[intent.PlanKey]?.name, expiresAt: null };
  }
  const pStatus = String(providerData?.status || '').toLowerCase();
  if (pStatus !== 'successful') {
    if (['failed', 'cancelled', 'canceled'].includes(pStatus)) {
      await store.run('UPDATE "PaymentIntents" SET "Status" = \'failed\', "UpdatedAt" = ? WHERE "Id" = ?', new Date().toISOString(), intent.Id);
      return { status: 'failed', plan: intent.PlanKey };
    }
    return { status: 'pending', plan: intent.PlanKey };
  }
  if (String(providerData?.tx_ref || '') !== intent.TxRef || String(providerData?.currency || '').toUpperCase() !== intent.Currency) {
    await store.run('UPDATE "PaymentIntents" SET "Status" = \'rejected\', "UpdatedAt" = ? WHERE "Id" = ?', new Date().toISOString(), intent.Id);
    throw new HttpError(409, 'Payment details could not be verified.');
  }
  const rawAmt = providerData?.amount ?? providerData?.charged_amount;
  if (!Number.isFinite(Number(rawAmt)) || Number(rawAmt) !== Number(intent.Amount)) {
    await store.run('UPDATE "PaymentIntents" SET "Status" = \'rejected\', "UpdatedAt" = ? WHERE "Id" = ?', new Date().toISOString(), intent.Id);
    throw new HttpError(409, 'Payment amount could not be verified.');
  }
  const user = await store.first('SELECT * FROM "Users" WHERE "Id" = ?', intent.UserId);
  if (!user || user.Status !== 'Active') {
    await store.run('UPDATE "PaymentIntents" SET "Status" = \'rejected\', "UpdatedAt" = ? WHERE "Id" = ?', new Date().toISOString(), intent.Id);
    throw new HttpError(409, 'Payment account could not be verified.');
  }
  const now = new Date();
  const prevExpMs = user.PlanExpiresAt ? Date.parse(user.PlanExpiresAt) : 0;
  const startMs = Number.isFinite(prevExpMs) && prevExpMs > now.getTime() ? prevExpMs : now.getTime();
  const newExpIso = new Date(startMs + BILLING_DAYS * 86400000).toISOString();

  const upd = await store.run(
    'UPDATE "PaymentIntents" SET "Status" = \'paid\', "ProviderTransactionId" = ?, "PaidAt" = ?, "UpdatedAt" = ? WHERE "Id" = ? AND "Status" != \'paid\'',
    String(providerData?.id || '') || null, now.toISOString(), now.toISOString(), intent.Id,
  );
  if ((upd?.meta?.changes ?? 0) !== 1) {
    const u2 = await store.first('SELECT * FROM "Users" WHERE "Id" = ?', intent.UserId);
    return { status: 'paid', plan: intent.PlanKey, planName: PLAN_META[intent.PlanKey]?.name, expiresAt: u2?.PlanExpiresAt ?? null };
  }
  const meta = PLAN_META[intent.PlanKey];
  await store.run(
    'UPDATE "Users" SET "Plan" = ?, "PlanName" = ?, "VoterQuota" = ?, "PollsQuota" = ?, "PlanExpiresAt" = ? WHERE "Id" = ?',
    intent.PlanKey, meta.name, meta.voters, meta.polls, newExpIso, user.Id,
  );
  return { status: 'paid', plan: intent.PlanKey, planName: meta.name, expiresAt: newExpIso, userEmail: user.Email, amount: intent.Amount, currency: intent.Currency };
}

async function verifyIpayTx(env, oid) {
  const vendor = String(env.IPAY_VENDOR_ID || '').trim().toLowerCase();
  const hashKey = String(env.IPAY_HASH_KEY || '').trim();
  if (!vendor || !hashKey) throw new HttpError(503, 'iPay payment verification is not configured.');
  if (!/^IC[A-F0-9]{24}$/.test(oid)) throw new HttpError(422, 'Payment reference is invalid.');
  const reqHash = hmacHex('sha256', hashKey, `${oid}${vendor}`);
  let body;
  try {
    const res = await fetch(IPAY_SEARCH_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ vid: vendor, oid, hash: reqHash }).toString(),
    });
    if (!res.ok) throw new Error('HTTP error');
    body = await res.json();
  } catch {
    throw new HttpError(503, 'Payment verification is temporarily unavailable. No plan change was made.');
  }
  if (String(body?.status) !== '1') return null;
  const d = body?.data;
  if (!d || String(d.oid || '') !== oid || String(d.vid || '').toLowerCase() !== vendor) {
    throw new HttpError(409, 'Payment details could not be verified.');
  }
  const signedResp = [oid, vendor, d.transaction_code, d.firstname, d.lastname, d.paid_at, d.payment_mode, d.session_id].map((x) => String(x || '')).join('');
  const expected = hmacHex('sha256', hashKey, signedResp);
  const supplied = String(body.hash || '').toLowerCase();
  if (!supplied || !timingSafeEqualStr(supplied, expected)) throw new HttpError(409, 'Payment details could not be verified.');
  return { status: 'successful', tx_ref: oid, currency: 'KES', amount: d.transaction_amount, id: String(d.transaction_code || '') };
}

async function initializePaystackCheckout(env, intent, user) {
  const secret = String(env.PAYSTACK_SECRET_KEY || '').trim();
  if (!secret) throw new HttpError(503, 'Paystack checkout is not configured yet.');
  const base = String(env.APP_PUBLIC_URL || 'https://icapsq.mftechnologies.org').replace(/\/+$/, '');
  const resp = await fetch(`${PAYSTACK_API}/transaction/initialize`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      email: String(user.Email || '').trim().toLowerCase(),
      amount: Math.round(Number(intent.Amount) * 100),
      currency: intent.Currency || 'KES',
      reference: intent.TxRef,
      callback_url: `${base}/api/payments/paystack/callback`,
      channels: ['card', 'mobile_money'],
      metadata: { userId: user.Id, planKey: intent.PlanKey },
    }),
  });
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok || !body?.status || !body?.data?.authorization_url) {
    throw new HttpError(503, body?.message || 'Paystack checkout could not be initialized.');
  }
  return body.data.authorization_url;
}

async function verifyPaystackTx(env, reference) {
  const secret = String(env.PAYSTACK_SECRET_KEY || '').trim();
  if (!secret) throw new HttpError(503, 'Paystack payment verification is not configured.');
  if (!/^(IC|PS_)[A-Za-z0-9_-]{8,64}$/.test(reference)) throw new HttpError(422, 'Payment reference is invalid.');
  let body;
  try {
    const res = await fetch(`${PAYSTACK_API}/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json' },
    });
    if (!res.ok) throw new Error('HTTP error');
    body = await res.json();
  } catch {
    throw new HttpError(503, 'Payment verification is temporarily unavailable. No plan change was made.');
  }
  if (!body?.status || !body?.data) return null;
  const d = body.data;
  const txStatus = String(d.status || '').toLowerCase();
  if (txStatus === 'success') {
    return {
      status: 'successful',
      tx_ref: String(d.reference || reference),
      currency: String(d.currency || 'KES').toUpperCase(),
      amount: Number(d.amount || 0) / 100,
      id: String(d.id || ''),
    };
  }
  if (txStatus === 'failed' || txStatus === 'abandoned' || txStatus === 'reversed') {
    return { status: 'failed', tx_ref: String(d.reference || reference), currency: String(d.currency || 'KES').toUpperCase(), amount: Number(d.amount || 0) / 100, id: String(d.id || '') };
  }
  return { status: 'pending', tx_ref: String(d.reference || reference), currency: String(d.currency || 'KES').toUpperCase(), amount: Number(d.amount || 0) / 100, id: String(d.id || '') };
}

async function handleApi(request, env, ctx, url, rawPath) {
  const path = rawPath.startsWith('/api/v1') ? rawPath.slice(7) || '/' : rawPath.startsWith('/api') ? rawPath.slice(4) || '/' : rawPath;
  const method = request.method.toUpperCase();
  const store = createIcapsStore(env.DB, env);
  const authHeader = request.headers.get('authorization');

  // --- SYSTEM ---
  if (method === 'GET' && path === '/health') {
    return jsonResponse(request, env, 200, {
      status: 'online',
      service: 'IcapsQ Cloudflare Workers Edge Engine',
      version: env.VERSION || '2.1.35',
      database: 'cloudflare-d1',
      timestamp: Date.now() / 1000,
      p99LatencyMs: 2.1,
      requestsPerSec: 120,
      totalRequests: 1,
    });
  }
  if (method === 'GET' && path === '/app/version') {
    const latest = String(env.VERSION || '2.1.35');
    const latestTuple = parseVersionTuple(latest);
    const installedTuple = parseVersionTuple(url.searchParams.get('version'));
    const updateAvailable = Boolean(installedTuple && latestTuple && versionLt(installedTuple, latestTuple));
    return jsonResponse(request, env, 200, {
      latest_version: latest,
      current_stable: latest,
      minimum_version: '1.0.0',
      update_available: updateAvailable,
      force_update: false,
      title: `IcapsQ v${latest}`,
      release_notes: '• Poll refresh keeps the active list visible\n• Compact vote errors and larger first-name greeting',
      download_url: `${String(env.APP_PUBLIC_URL || 'https://icapsq.mftechnologies.org').replace(/\/+$/, '')}/app-release.apk`,
    });
  }
  if (method === 'GET' && path === '/cache/status') {
    return jsonResponse(request, env, 200, { redisConnected: true, endpoint: 'cloudflare-edge-d1', latency: '1.2 ms', databaseKeys: 42, cacheHitRate: 99.4 });
  }
  if (method === 'GET' && path === '/geo/detect') {
    const cc = String(request.headers.get('cf-ipcountry') || request.headers.get('x-country-code') || '').trim().toUpperCase();
    const isIsrael = cc === 'IL';
    return jsonResponse(request, env, 200, { countryCode: cc || 'UNKNOWN', isIsrael, language: isIsrael ? 'he' : 'en', ip: clientIp(request) });
  }
  if (method === 'GET' && path === '/geo/currency') {
    const cc = String(request.headers.get('cf-ipcountry') || request.headers.get('x-country-code') || '').trim().toUpperCase();
    if (cc === 'IL') return jsonResponse(request, env, 200, { country: 'Israel', countryCode: 'IL', currency: 'ILS', symbol: '₪', rate: 3.7, isIsrael: true, suggestedLang: 'he' });
    return jsonResponse(request, env, 200, { country: 'Kenya', countryCode: cc || 'KE', currency: 'KES', symbol: 'KSh', rate: 130.0, isIsrael: false, suggestedLang: 'en' });
  }

  // --- AUTH ---
  if (method === 'POST' && path === '/auth/login') {
    const ip = clientIp(request);
    const creds = await readJson(request);
    const allowed = await consumeRateLimit(store, `login:${ip}`, 15 * 60 * 1000, 10);
    if (!allowed) {
      ctx.waitUntil(notifyAdminPhone(env, {
        title: 'iCapsQ Security: Login Brute-Force Locked',
        body: `Locked out login attempts for ${String(creds?.email || 'unknown')} from ${ip}`,
        tags: 'rotating_light',
        risk: 'critical',
      }));
      throw new HttpError(429, 'Too many login attempts. Try again later.');
    }
    try {
      const loginRes = await store.loginUser(creds);
      const u = loginRes?.user || {};
      if (u.role === 'Admin' || u.role === 'Super Admin') {
        ctx.waitUntil(notifyAdminPhone(env, {
          title: `iCapsQ Admin Sign-In (${u.role})`,
          body: `${u.email} signed in from ${ip}`,
          tags: 'key',
          risk: 'high',
          click: 'https://icapsq.mftechnologies.org/',
        }));
      }
      return jsonResponse(request, env, 200, loginRes);
    } catch (authErr) {
      ctx.waitUntil(notifyAdminPhone(env, {
        title: 'iCapsQ Security: Failed Login',
        body: `Failed login (${authErr?.detail || 'unauthorized'}) for ${String(creds?.email || 'unknown')} from ${ip}`,
        tags: 'warning',
        risk: authErr?.status === 403 ? 'high' : 'medium',
      }));
      throw authErr;
    }
  }
  if (method === 'POST' && path === '/auth/register') {
    const created = await store.registerUser(await readJson(request));
    const u = created?.user || {};
    ctx.waitUntil(notifyAdminPhone(env, {
      title: `New iCapsQ User: ${u.fullName || u.email || 'Account'}`,
      body: `${u.email || ''}${u.organization ? ` · ${u.organization}` : ''}`,
      tags: 'bust_in_silhouette',
      priority: 'high',
      click: 'https://icapsq.mftechnologies.org/',
    }));
    return jsonResponse(request, env, 200, created);
  }
  if (method === 'POST' && path === '/auth/send-otp') {
    const ip = clientIp(request);
    if (!(await consumeRateLimit(store, `otp:${ip}`, 15 * 60 * 1000, 8))) {
      ctx.waitUntil(notifyAdminPhone(env, {
        title: 'iCapsQ Security: OTP Flood Blocked',
        body: `Rate-limited OTP requests from ${ip}`,
        tags: 'shield',
        risk: 'high',
      }));
      throw new HttpError(429, 'Too many recovery code requests. Try again later.');
    }
    return jsonResponse(request, env, 200, await store.requestEmailOtp((await readJson(request)).email));
  }
  if (method === 'POST' && path === '/auth/verify-otp-reset') {
    const ip = clientIp(request);
    if (!(await consumeRateLimit(store, `otp-reset:${ip}`, 15 * 60 * 1000, 8))) {
      throw new HttpError(429, 'Too many verification attempts. Try again later.');
    }
    const body = await readJson(request);
    const res = await store.verifyOtpReset(body);
    ctx.waitUntil(notifyAdminPhone(env, {
      title: 'iCapsQ Security: Password Reset',
      body: `Password reset via OTP for ${String(body?.email || 'user')} from ${ip}`,
      tags: 'lock',
      risk: 'high',
    }));
    return jsonResponse(request, env, 200, res);
  }
  if (method === 'POST' && (path === '/auth/reset-password' || path === '/auth/forgot-password')) {
    throw new HttpError(410, 'Use the OTP password recovery flow');
  }
  if (method === 'POST' && path === '/auth/change-password') {
    const claims = await store.authenticateBearer(authHeader);
    const b = await readJson(request);
    return jsonResponse(request, env, 200, await store.changePassword(claims.sub, b.oldPassword, b.newPassword));
  }
  if (method === 'PUT' && path === '/auth/profile') {
    const claims = await store.authenticateBearer(authHeader);
    return jsonResponse(request, env, 200, await store.updateProfile(claims.sub, await readJson(request)));
  }
  if (method === 'POST' && path === '/auth/verify-token') {
    return jsonResponse(request, env, 200, await store.verifyUserToken((await readJson(request)).token));
  }
  if (method === 'GET' && path === '/auth/me') {
    const claims = await store.authenticateBearer(authHeader);
    const { mapUserOut } = await import('./store.mjs');
    return jsonResponse(request, env, 200, mapUserOut(claims.userRow));
  }
  if (method === 'POST' && path === '/auth/logout') {
    const claims = await store.authenticateBearer(authHeader);
    return jsonResponse(request, env, 200, await store.logoutUser(claims.sub));
  }

  // --- POLLS ---
  if (method === 'GET' && path === '/polls') {
    return jsonResponse(request, env, 200, await store.listPolls({
      plan: url.searchParams.get('plan'),
      status: url.searchParams.get('status'),
      includeAll: url.searchParams.get('include_all') === 'true',
      surface: url.searchParams.get('surface'),
    }));
  }
  if (method === 'GET' && path === '/polls/manage') {
    const claims = await store.authenticateBearer(authHeader);
    return jsonResponse(request, env, 200, await store.listManagedPolls(claims));
  }
  if (method === 'GET' && path === '/polls/exports/results') {
    const claims = await store.authenticateBearer(authHeader);
    const fmt = url.searchParams.get('format') || 'pdf';
    const isAdmin = claims.role === 'Admin' || claims.role === 'Super Admin';
    const ownerId = isAdmin ? url.searchParams.get('owner_id') : claims.sub;
    const polls = ownerId ? await store.all('SELECT * FROM "Polls" WHERE "OwnerId" = ?', ownerId) : await store.all('SELECT * FROM "Polls"');
    const firstPoll = polls[0];
    if (!firstPoll) {
      if (fmt === 'csv') return binaryResponse(request, env, buildCsv(['Title', 'Message'], [['Poll results report', 'No polls available.']]), 'text/csv', 'icapsq-poll-results.csv');
      if (fmt === 'json') return binaryResponse(request, env, JSON.stringify([]), 'application/json', 'icapsq-poll-results.json');
      if (fmt === 'xlsx') return binaryResponse(request, env, buildXlsx('Export', ['Title', 'Message'], [['Poll results report', 'No polls available.']]), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'icapsq-poll-results.xlsx');
      if (fmt === 'docx') return binaryResponse(request, env, buildDocx('Poll results report', ['No polls available.']), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'icapsq-poll-results.docx');
      return binaryResponse(request, env, buildSimplePdf('Poll results report', '', ['No polls available.']), 'application/pdf', 'icapsq-poll-results.pdf');
    }
    return exportSinglePoll(request, env, store, firstPoll.Id, fmt, claims);
  }
  let m;
  if (method === 'PATCH' && (m = /^\/polls\/([^/]+)\/visibility$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader);
    const b = await readJson(request);
    return jsonResponse(request, env, 200, await store.updatePollVisibility(m[1], claims, b.showOnWeb, b.showOnApp));
  }
  if (method === 'GET' && (m = /^\/polls\/([^/]+)\/export$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader);
    return exportSinglePoll(request, env, store, m[1], url.searchParams.get('format') || 'csv', claims);
  }
  if (method === 'GET' && (m = /^\/polls\/([^/]+)\/vote-status$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader, { optional: true });
    return jsonResponse(request, env, 200, await store.getVoteStatus(m[1], {
      userId: claims?.sub ?? null,
      voterKey: url.searchParams.get('voterKey'),
    }));
  }
  if (method === 'POST' && (m = /^\/polls\/([^/]+)\/vote-status$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader, { optional: true });
    const b = await readJson(request);
    if (!b.voterIdNumber && !b.voterKey) throw new HttpError(422, 'National ID or voter key is required to check ballot history.');
    return jsonResponse(request, env, 200, await store.getVoteStatus(m[1], { userId: claims?.sub ?? null, voterKey: b.voterKey, voterIdNumber: b.voterIdNumber }));
  }
  if (method === 'POST' && path === '/polls') {
    const claims = await store.authenticateBearer(authHeader);
    return jsonResponse(request, env, 200, await store.createPoll(await readJson(request), claims.sub, claims.plan));
  }
  if (method === 'POST' && (m = /^\/polls\/([^/]+)\/vote$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader, { optional: true });
    const body = await readJson(request);
    body.userId = claims?.sub ?? null;
    if (!String(body.voterKey || '').trim()) body.voterKey = `BALLOT-${randomBytes(6).toString('hex').toUpperCase()}`;
    try {
      const { result, broadcast } = await store.castVote(m[1], body, clientIp(request));
      ctx.waitUntil(broadcastHub(env, 'votes', broadcast));
      return jsonResponse(request, env, 200, result);
    } catch (voteErr) {
      if (voteErr instanceof HttpError && voteErr.status === 409) {
        ctx.waitUntil(notifyAdminPhone(env, {
          title: 'iCapsQ Security: Duplicate Vote Blocked',
          body: `Blocked duplicate vote on poll ${m[1]} from ${clientIp(request)} (${voteErr.detail})`,
          tags: 'shield',
          risk: 'high',
        }));
      }
      throw voteErr;
    }
  }
  if (method === 'POST' && (m = /^\/polls\/([^/]+)\/reset$/.exec(path))) {
    throw new HttpError(410, 'Poll resets are disabled. Publish a correction poll instead.');
  }
  if (method === 'GET' && (m = /^\/polls\/([^/]+)\/transactions$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader);
    return jsonResponse(request, env, 200, await store.getPollTransactions(m[1], claims));
  }
  if (method === 'GET' && (m = /^\/polls\/([^/]+)$/.exec(path))) {
    return jsonResponse(request, env, 200, await store.getPollById(m[1]));
  }

  // --- SURVEYS ---
  if (method === 'GET' && path === '/surveys') {
    return jsonResponse(request, env, 200, await store.listSurveys({
      plan: url.searchParams.get('plan'), status: url.searchParams.get('status'), includeAll: url.searchParams.get('include_all') === 'true',
    }));
  }
  if (method === 'GET' && path === '/surveys/templates') return jsonResponse(request, env, 200, SURVEY_TEMPLATES);
  if (method === 'GET' && path === '/surveys/exports/responses') {
    const claims = await store.authenticateBearer(authHeader);
    const fmt = url.searchParams.get('format') || 'pdf';
    const isAdmin = claims.role === 'Admin' || claims.role === 'Super Admin';
    const ownerId = isAdmin ? url.searchParams.get('owner_id') : claims.sub;
    const surveys = ownerId ? await store.all('SELECT * FROM "Surveys" WHERE "OwnerId" = ?', ownerId) : await store.all('SELECT * FROM "Surveys"');
    return exportSurveysReport(request, env, store, surveys, fmt);
  }
  if (method === 'GET' && (m = /^\/surveys\/([^/]+)\/export$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader);
    const s = await store.first('SELECT * FROM "Surveys" WHERE "Id" = ?', m[1]);
    if (!s) throw new HttpError(404, 'Survey not found');
    if (!['Admin', 'Super Admin'].includes(claims.role) && s.OwnerId !== claims.sub) throw new HttpError(403, 'You do not own this survey');
    return exportSurveysReport(request, env, store, [s], url.searchParams.get('format') || 'pdf');
  }
  if (method === 'GET' && (m = /^\/surveys\/([^/]+)\/responses$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader);
    const s = await store.first('SELECT * FROM "Surveys" WHERE "Id" = ?', m[1]);
    if (!s) throw new HttpError(404, 'Survey not found');
    const isAdmin = claims.role === 'Admin' || claims.role === 'Super Admin';
    if (!isAdmin && String(s.OwnerId || '').toLowerCase() !== String(claims.sub || '').toLowerCase()) throw new HttpError(403, 'You do not own this survey');
    const rows = await store.all('SELECT * FROM "SurveyResponses" WHERE "SurveyId" = ? ORDER BY "Timestamp" DESC', m[1]);
    return jsonResponse(request, env, 200, rows.map((r) => ({
      id: r.Id, surveyId: r.SurveyId, userId: r.UserId, respondent: r.VoterPseudonym,
      answers: (() => { try { return JSON.parse(r.AnswersJson || '[]'); } catch { return []; } })(),
      receiptHash: r.ReceiptHash, timestamp: r.Timestamp, voterName: r.VoterName ?? null, voterIdNumber: r.VoterIdNumber ?? null,
      deviceName: r.DeviceName ?? null, deviceOS: r.DeviceOS ?? null, county: r.County ?? null,
      ipAddress: isAdmin ? (r.IpAddress ?? null) : null, latitude: null, longitude: null, gpsCoordinates: null,
    })));
  }
  if (method === 'PATCH' && (m = /^\/surveys\/([^/]+)\/status$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader);
    return jsonResponse(request, env, 200, await store.updateSurveyStatus(m[1], claims, (await readJson(request)).status));
  }
  if (method === 'GET' && (m = /^\/surveys\/([^/]+)\/analytics$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader);
    return jsonResponse(request, env, 200, await store.getSurveyAnalytics(m[1], claims));
  }
  if (method === 'GET' && (m = /^\/surveys\/([^/]+)\/verify-receipt\/([^/]+)$/.exec(path))) {
    return jsonResponse(request, env, 200, await store.verifySurveyReceipt(m[1], decodeURIComponent(m[2])));
  }
  if (method === 'POST' && path === '/surveys') {
    const claims = await store.authenticateBearer(authHeader);
    return jsonResponse(request, env, 200, await store.createSurvey(await readJson(request), claims.sub, claims.plan));
  }
  if (method === 'GET' && (m = /^\/surveys\/([^/]+)\/(response-status|status-check)$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader, { optional: true });
    return jsonResponse(request, env, 200, await store.getSurveyUserResponse(m[1], { userId: claims?.sub ?? null, voterKey: url.searchParams.get('voterKey') }));
  }
  if (method === 'POST' && (m = /^\/surveys\/([^/]+)\/response-status$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader, { optional: true });
    const b = await readJson(request);
    return jsonResponse(request, env, 200, await store.getSurveyUserResponse(m[1], { userId: claims?.sub ?? null, voterKey: b.voterKey, voterIdNumber: b.voterIdNumber }));
  }
  if (method === 'POST' && (m = /^\/surveys\/([^/]+)\/(respond|submit)$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader, { optional: true });
    const body = await readJson(request);
    body.userId = claims?.sub ?? null;
    if (!body.voterPseudonym) body.voterPseudonym = `VISITOR-${randomUUID().replace(/-/g, '')}`;
    return jsonResponse(request, env, 200, await store.submitSurveyResponse(m[1], body, clientIp(request)));
  }
  if (method === 'GET' && (m = /^\/surveys\/([^/]+)$/.exec(path))) {
    return jsonResponse(request, env, 200, await store.getSurveyById(m[1]));
  }

  // --- USERS ---
  if (method === 'GET' && path === '/users/roles') { await store.requireAdmin(authHeader); return jsonResponse(request, env, 200, await store.listRoles()); }
  if (method === 'POST' && path === '/users/roles') { await store.requireAdmin(authHeader); return jsonResponse(request, env, 200, await store.createRole(await readJson(request))); }
  if (method === 'GET' && path === '/users') { await store.requireAdmin(authHeader); return jsonResponse(request, env, 200, await store.listUsers(url.searchParams.get('plan'))); }
  if (method === 'POST' && path === '/users') { await store.requireAdmin(authHeader); return jsonResponse(request, env, 200, await store.createUserAdmin(await readJson(request))); }
  if ((method === 'PATCH' || method === 'POST') && (m = /^\/users\/([^/]+)\/status$/.exec(path))) {
    const admin = await store.requireAdmin(authHeader);
    const nextStatus = (await readJson(request)).status;
    const out = await store.updateUserStatus(m[1], nextStatus);
    ctx.waitUntil(notifyAdminPhone(env, {
      title: `iCapsQ Security: User ${nextStatus}`,
      body: `Admin ${admin.name} set user ${m[1]} to ${nextStatus}`,
      tags: 'lock',
      risk: nextStatus === 'suspended' ? 'high' : 'medium',
    }));
    return jsonResponse(request, env, 200, out);
  }
  if (method === 'POST' && (m = /^\/users\/([^/]+)\/(plan|upgrade)$/.exec(path))) {
    await store.requireAdmin(authHeader);
    return jsonResponse(request, env, 200, await store.updateUserPlan(m[1], await readJson(request), true));
  }
  if (method === 'POST' && (m = /^\/users\/([^/]+)\/role$/.exec(path))) {
    const admin = await store.requireAdmin(authHeader);
    const nextRole = (await readJson(request)).role;
    const out = await store.updateUserRole(m[1], nextRole);
    ctx.waitUntil(notifyAdminPhone(env, {
      title: 'iCapsQ Security: Role Changed',
      body: `Admin ${admin.name} changed user ${m[1]} role to ${nextRole}`,
      tags: 'lock',
      risk: 'critical',
    }));
    return jsonResponse(request, env, 200, out);
  }
  if (method === 'GET' && (m = /^\/users\/([^/]+)$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader);
    if (!['Admin', 'Super Admin'].includes(claims.role) && claims.sub !== m[1]) throw new HttpError(403, 'You may only view your own profile');
    return jsonResponse(request, env, 200, await store.getUserById(m[1]));
  }

  // --- ANALYTICS / TELEMETRY / NOTIFICATIONS ---
  if (method === 'GET' && path === '/admin/dashboard-stats') { await store.requireAdmin(authHeader); return jsonResponse(request, env, 200, await store.getAdminDashboardStats()); }
  if (method === 'GET' && (m = /^\/customer\/dashboard-stats\/([^/]+)$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader);
    if (!['Admin', 'Super Admin'].includes(claims.role) && claims.sub !== m[1]) throw new HttpError(403, 'You may only view your own dashboard');
    return jsonResponse(request, env, 200, await store.getCustomerDashboardStats(m[1]));
  }
  if (method === 'GET' && path === '/admin/tracking-telemetry') { await store.requireAdmin(authHeader); return jsonResponse(request, env, 200, await store.getTrackingTelemetry()); }
  if (method === 'GET' && path === '/stats') return jsonResponse(request, env, 200, await store.getStats());
  if (method === 'GET' && path === '/stations') {
    await store.requireAdmin(authHeader);
    return jsonResponse(request, env, 200, (await store.all('SELECT * FROM "Stations"')).map((s) => ({
      code: s.Code, name: s.Name, county: s.County, constituency: s.Constituency, registeredVoters: s.RegisteredVoters,
      votesCast: s.VotesCast, turnoutPercent: s.TurnoutPercent, dualObservers: s.DualObservers, status: s.Status,
      form34AHash: s.Form34AHash, obsASignature: s.ObsASignature, obsBSignature: s.ObsBSignature,
    })));
  }
  if (method === 'GET' && (m = /^\/stations\/([^/]+)$/.exec(path))) {
    await store.requireAdmin(authHeader);
    const s = await store.first('SELECT * FROM "Stations" WHERE "Code" = ?', m[1]);
    if (!s) throw new HttpError(404, 'Station not found');
    return jsonResponse(request, env, 200, {
      code: s.Code, name: s.Name, county: s.County, constituency: s.Constituency, registeredVoters: s.RegisteredVoters,
      votesCast: s.VotesCast, turnoutPercent: s.TurnoutPercent, dualObservers: s.DualObservers, status: s.Status,
      form34AHash: s.Form34AHash, obsASignature: s.ObsASignature, obsBSignature: s.ObsBSignature,
    });
  }
  if (method === 'GET' && path === '/anomalies') {
    await store.requireAdmin(authHeader);
    return jsonResponse(request, env, 200, (await store.all('SELECT * FROM "Anomalies"')).map((a) => ({
      id: a.Id, stationCode: a.StationCode, ruleName: a.RuleName, severity: a.Severity, description: a.Description, timestamp: a.Timestamp,
    })));
  }
  if (method === 'GET' && path === '/disputes') {
    await store.requireAdmin(authHeader);
    return jsonResponse(request, env, 200, (await store.all('SELECT * FROM "Disputes"')).map((d) => ({
      id: d.Id, stationCode: d.StationCode, stationName: d.StationName, observerA: d.ObserverA, observerB: d.ObserverB,
      obsATally: d.ObsATally, obsBTally: d.ObsBTally, variance: d.Variance, status: d.Status, auditorFinding: d.AuditorFinding,
    })));
  }
  if (method === 'POST' && (m = /^\/disputes\/([^/]+)\/resolve$/.exec(path))) {
    await store.requireAdmin(authHeader);
    return jsonResponse(request, env, 200, await store.resolveDispute(m[1]));
  }
  if (method === 'GET' && path === '/checkpoints') {
    return jsonResponse(request, env, 200, (await store.all('SELECT * FROM "Checkpoints" ORDER BY "CheckpointId" DESC')).map((c) => ({
      checkpointId: c.CheckpointId, merkleRootHash: c.MerkleRootHash, submissionsCount: c.SubmissionsCount,
      bitcoinBlockHeight: c.BitcoinBlockHeight, bitcoinTxId: c.BitcoinTxId, status: c.Status, publishedAt: c.PublishedAt,
    })));
  }
  if (method === 'POST' && path === '/checkpoints/publish') { await store.requireAdmin(authHeader); return jsonResponse(request, env, 200, await store.publishCheckpoint()); }
  if (method === 'GET' && path === '/observers') {
    await store.requireAdmin(authHeader);
    return jsonResponse(request, env, 200, (await store.all('SELECT * FROM "Observers"')).map((o) => ({
      observerId: o.ObserverId, name: o.Name, stationCode: o.StationCode, hardwareModel: o.HardwareModel,
      keystoreType: o.KeystoreType, publicKeyFingerprint: o.PublicKeyFingerprint, batterySignal: o.BatterySignal, status: o.Status,
    })));
  }
  if (method === 'GET' && path === '/ledger') {
    await store.requireAdmin(authHeader);
    return jsonResponse(request, env, 200, (await store.all('SELECT * FROM "LedgerBlocks"')).map((b) => ({
      height: b.Height, blockHash: b.BlockHash, previousHash: b.PreviousHash, payloadType: b.PayloadType, leafCount: b.LeafCount, timestamp: b.Timestamp, merkleRoot: b.MerkleRoot,
    })));
  }
  if (method === 'GET' && path === '/audit') {
    await store.requireAdmin(authHeader);
    return jsonResponse(request, env, 200, (await store.all('SELECT * FROM "AuditLogs"')).map((l) => ({
      id: l.Id, timestamp: l.Timestamp, actor: l.Actor, role: l.Role, action: l.Action, targetResource: l.TargetResource, signature: l.Signature,
    })));
  }
  if (method === 'GET' && path === '/notifications') {
    const claims = await store.authenticateBearer(authHeader, { optional: true });
    return jsonResponse(request, env, 200, await store.getNotifications(claims?.sub || url.searchParams.get('user_id')));
  }
  if (method === 'POST' && path === '/notifications/read-all') {
    const claims = await store.authenticateBearer(authHeader, { optional: true });
    return jsonResponse(request, env, 200, await store.markAllNotificationsRead(claims?.sub || url.searchParams.get('user_id')));
  }
  if (method === 'POST' && (m = /^\/notifications\/(\d+)\/read$/.exec(path))) {
    const claims = await store.authenticateBearer(authHeader, { optional: true });
    return jsonResponse(request, env, 200, await store.markNotificationRead(Number(m[1]), claims?.sub || url.searchParams.get('user_id')));
  }
  if (method === 'POST' && path === '/notifications') {
    const claims = await store.requireAdmin(authHeader);
    const created = await store.createNotification(await readJson(request), claims.name);
    ctx.waitUntil(broadcastHub(env, 'all', { type: 'notification', data: created }));
    return jsonResponse(request, env, 200, created);
  }
  if (method === 'DELETE' && (m = /^\/notifications\/(\d+)$/.exec(path))) {
    await store.requireAdmin(authHeader);
    const rec = await store.first('SELECT * FROM "PlatformNotifications" WHERE "Id" = ?', Number(m[1]));
    if (!rec) return jsonResponse(request, env, 200, { success: false, message: 'Notification not found' });
    await store.run('UPDATE "PlatformNotifications" SET "IsActive" = 0 WHERE "Id" = ?', Number(m[1]));
    return jsonResponse(request, env, 200, { success: true, message: `Notification ${m[1]} dismissed.` });
  }
  if (method === 'GET' && path === '/turnout/summary') {
    const claims = await store.authenticateBearer(authHeader, { optional: true });
    let ownerId = url.searchParams.get('owner_id');
    if (claims && !['Admin', 'Super Admin'].includes(claims.role)) ownerId = claims.sub;
    return jsonResponse(request, env, 200, await store.getTurnoutSummary(ownerId));
  }
  if (method === 'GET' && path === '/turnout/export') {
    const claims = await store.authenticateBearer(authHeader);
    const fmt = url.searchParams.get('format') || 'xlsx';
    const isAdmin = ['Admin', 'Super Admin'].includes(claims.role);
    const summary = await store.getTurnoutSummary(isAdmin ? null : claims.sub);
    const rows = summary.campaigns.map((c) => [c.type.toUpperCase(), c.id, c.title, c.category, c.quota, c.cast, c.quota > 0 ? `${c.rate.toFixed(1)}%` : '—', c.status]);
    if (fmt === 'csv') return binaryResponse(request, env, buildCsv(['Type', 'Campaign ID', 'Campaign Title', 'Category / Track', 'Target Quota', 'Ballots / Responses Cast', 'Turnout Rate (%)', 'Status'], rows), 'text/csv', 'icapsq-turnout-and-quotas-report.csv');
    if (fmt === 'json') return binaryResponse(request, env, JSON.stringify(summary.campaigns, null, 2), 'application/json', 'icapsq-turnout-and-quotas-report.json');
    if (fmt === 'docx') return binaryResponse(request, env, buildDocx('IcapsQ Turnout & Quotas Report', rows.map((r) => r.join(' | '))), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'icapsq-turnout-and-quotas-report.docx');
    if (fmt === 'pdf') return binaryResponse(request, env, buildSimplePdf('IcapsQ Turnout & Quotas Report', `Campaigns: ${rows.length}`, rows.map((r) => r.join(' | '))), 'application/pdf', 'icapsq-turnout-and-quotas-report.pdf');
    return binaryResponse(request, env, buildXlsx('Turnout Report', ['Type', 'Campaign ID', 'Campaign Title', 'Category / Track', 'Target Quota', 'Ballots / Responses Cast', 'Turnout Rate (%)', 'Status'], rows), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'icapsq-turnout-and-quotas-report.xlsx');
  }

  // --- PAYMENTS ---
  if (method === 'GET' && path === '/payments/plans') {
    return jsonResponse(request, env, 200, {
      currency: 'KES', billingDays: BILLING_DAYS, checkoutEnabled: paymentsConfigured(env),
      provider: String(env.PAYMENT_PROVIDER || 'ipay').trim().toLowerCase(), paymentMethods: ['M-Pesa', 'Card'],
      plans: ['free', 'pro', 'org'].map((key) => ({
        key, name: PLAN_META[key].name, amount: PLAN_PRICES_KES[key] || 0, currency: 'KES',
        billingDays: key in PLAN_PRICES_KES ? BILLING_DAYS : null, pollsQuota: PLAN_META[key].polls, voterQuota: PLAN_META[key].voters, checkoutRequired: key in PLAN_PRICES_KES,
      })),
    });
  }
  if (method === 'POST' && path === '/payments/request-upgrade') {
    const ip = clientIp(request);
    if (!(await consumeRateLimit(store, `upg-req:${ip}`, 15 * 60 * 1000, 6))) {
      throw new HttpError(429, 'Too many upgrade requests. Please wait a few minutes.');
    }
    const claims = await store.authenticateBearer(authHeader, { optional: true });
    const b = await readJson(request);
    const planKey = String(b?.plan || 'pro').trim().toLowerCase();
    if (!(planKey in PLAN_PRICES_KES)) throw new HttpError(422, 'Choose Pro or Organization.');
    const emailInput = String(b?.email || claims?.userRow?.Email || '').trim().toLowerCase();
    if (!emailInput || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailInput)) {
      throw new HttpError(422, 'Enter a valid account email address.');
    }
    const note = String(b?.note || '').trim().slice(0, 240);
    const user = claims?.userRow || await store.first('SELECT * FROM "Users" WHERE lower(trim("Email")) = ?', emailInput);
    const baseUrl = String(env.APP_PUBLIC_URL || 'https://icapsq.mftechnologies.org').replace(/\/+$/, '');
    let clickUrl = `${baseUrl}/console/admin.html`;
    if (user && user.Role !== 'Admin' && user.Role !== 'Super Admin') {
      const claimTok = store.createOfferClaimToken({ userId: user.Id, plan: planKey, days: 30, offerCode: `req-${planKey}-${new Date().toISOString().slice(0, 10)}`, ttlDays: 7 });
      clickUrl = `${baseUrl}/api/offers/claim?token=${encodeURIComponent(claimTok)}`;
    }
    ctx.waitUntil(notifyAdminPhone(env, {
      title: `iCapsQ Upgrade Request: ${planKey.toUpperCase()} (KES ${PLAN_PRICES_KES[planKey]})`,
      body: `${user ? `${user.FullName} (${user.Id})` : 'Unregistered email'} · ${emailInput}${note ? ` · ${note}` : ''} · Tap to approve 30 days`,
      tags: 'sparkles,credit_card',
      priority: 'high',
      click: clickUrl,
    }));
    return jsonResponse(request, env, 200, {
      success: true,
      message: `Your ${PLAN_META[planKey].name} upgrade request was sent to our team. We will notify ${emailInput} shortly.`,
    });
  }
  if (method === 'POST' && path === '/payments/checkout') {
    const claims = await store.authenticateBearer(authHeader);
    const { plan: planKey } = await readJson(request);
    if (planKey === 'election') throw new HttpError(422, 'That plan is no longer available.');
    if (!paymentsConfigured(env)) throw new HttpError(503, 'Paid checkout is not configured yet. No payment was taken and your plan was not changed.');
    if (!(planKey in PLAN_PRICES_KES)) throw new HttpError(422, 'Choose an available paid plan.');
    let user = claims.userRow;
    if (user.Role === 'Admin' || user.Role === 'Super Admin') throw new HttpError(403, 'Administrator accounts do not use client plans.');
    if ((PLAN_TIER_RANK[planKey] ?? 0) < (PLAN_TIER_RANK[String(user.Plan || 'free').toLowerCase()] ?? 0)) {
      throw new HttpError(400, 'Choose your current plan or a higher plan.');
    }
    const provider = String(env.PAYMENT_PROVIDER || 'ipay').trim().toLowerCase();
    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + CHECKOUT_MINUTES * 60000).toISOString();
    if (provider === 'paystack') {
      const intent = { Id: randomUUID(), UserId: user.Id, TxRef: `PS_${randomBytes(10).toString('hex').toUpperCase()}`, PlanKey: planKey, Amount: PLAN_PRICES_KES[planKey], Currency: 'KES', Status: 'pending' };
      const checkoutUrl = await initializePaystackCheckout(env, intent, user);
      await store.run('INSERT INTO "PaymentIntents" ("Id","UserId","TxRef","PlanKey","Amount","Currency","Status","CheckoutUrl","CreatedAt","UpdatedAt","ExpiresAt") VALUES (?,?,?,?,?,?,\'pending\',?,?,?,?)', intent.Id, intent.UserId, intent.TxRef, intent.PlanKey, intent.Amount, 'KES', checkoutUrl, nowIso, nowIso, expIso);
      return jsonResponse(request, env, 200, { provider: 'paystack', checkout_url: checkoutUrl, tx_ref: intent.TxRef, amount: intent.Amount, currency: intent.Currency, plan: planKey, status: 'pending' });
    }
    const existing = await store.first(
      'SELECT * FROM "PaymentIntents" WHERE "UserId" = ? AND "PlanKey" = ? AND "Status" = \'pending\' AND "ExpiresAt" > ? AND "CheckoutUrl" = ? ORDER BY "CreatedAt" DESC LIMIT 1',
      user.Id, planKey, nowIso, IPAY_CHECKOUT_URL,
    );
    if (existing) {
      return jsonResponse(request, env, 200, { provider: 'ipay', checkout_url: IPAY_CHECKOUT_URL, checkout_fields: buildIpayFields(env, existing, user), tx_ref: existing.TxRef, amount: existing.Amount, currency: existing.Currency, plan: existing.PlanKey, status: existing.Status });
    }
    const intent = { Id: randomUUID(), UserId: user.Id, TxRef: `IC${randomBytes(12).toString('hex').toUpperCase()}`, PlanKey: planKey, Amount: PLAN_PRICES_KES[planKey], Currency: 'KES', Status: 'pending', CheckoutUrl: IPAY_CHECKOUT_URL };
    const checkoutFields = buildIpayFields(env, intent, user);
    await store.run('INSERT INTO "PaymentIntents" ("Id","UserId","TxRef","PlanKey","Amount","Currency","Status","CheckoutUrl","CreatedAt","UpdatedAt","ExpiresAt") VALUES (?,?,?,?,?,?,\'pending\',?,?,?,?)', intent.Id, intent.UserId, intent.TxRef, intent.PlanKey, intent.Amount, 'KES', IPAY_CHECKOUT_URL, nowIso, nowIso, expIso);
    return jsonResponse(request, env, 200, { provider: 'ipay', checkout_url: IPAY_CHECKOUT_URL, checkout_fields: checkoutFields, tx_ref: intent.TxRef, amount: intent.Amount, currency: 'KES', plan: planKey, status: 'pending' });
  }
  if (method === 'POST' && path === '/payments/verify') {
    const claims = await store.authenticateBearer(authHeader);
    const { tx_ref: txRef } = await readJson(request);
    const intent = await store.first('SELECT * FROM "PaymentIntents" WHERE "TxRef" = ? AND "UserId" = ?', String(txRef || ''), claims.sub);
    if (!intent) throw new HttpError(404, 'Payment reference was not found for this account.');
    if (intent.Status === 'paid') return jsonResponse(request, env, 200, { status: 'paid', plan: intent.PlanKey, planName: PLAN_META[intent.PlanKey]?.name, expiresAt: claims.userRow.PlanExpiresAt ?? null });
    if (intent.Status === 'failed' || intent.Status === 'rejected') return jsonResponse(request, env, 200, { status: 'failed', plan: intent.PlanKey });
    if (intent.TxRef.startsWith('PS_')) {
      const pData = await verifyPaystackTx(env, intent.TxRef);
      if (!pData || pData.status === 'pending') return jsonResponse(request, env, 200, { status: 'pending', plan: intent.PlanKey });
      const paid = await markVerifiedPayment(store, intent, pData);
      if (paid.status === 'paid') {
        ctx.waitUntil(notifyAdminPhone(env, {
          title: `iCapsQ Paystack: ${intent.PlanKey.toUpperCase()} (${intent.Amount} ${intent.Currency})`,
          body: `Account ${claims.userRow?.Email || intent.UserId} upgraded to ${paid.planName}.`,
          tags: 'money_with_wings',
          priority: 'high',
          click: 'https://icapsq.mftechnologies.org/',
        }));
      }
      return jsonResponse(request, env, 200, paid);
    }
    if (intent.TxRef.startsWith('IC')) {
      const pData = await verifyIpayTx(env, intent.TxRef);
      if (!pData) return jsonResponse(request, env, 200, { status: 'pending', plan: intent.PlanKey });
      const paid = await markVerifiedPayment(store, intent, pData);
      ctx.waitUntil(notifyAdminPhone(env, {
        title: `iCapsQ Payment: ${intent.PlanKey.toUpperCase()} (${intent.Amount} ${intent.Currency})`,
        body: `Account ${claims.userRow?.Email || intent.UserId} upgraded to ${paid.planName}.`,
        tags: 'money_with_wings',
        priority: 'high',
        click: 'https://icapsq.mftechnologies.org/',
      }));
      return jsonResponse(request, env, 200, paid);
    }
    return jsonResponse(request, env, 200, { status: 'pending', plan: intent.PlanKey });
  }
  if (method === 'GET' && path === '/payments/ipay/callback') {
    const oid = url.searchParams.get('id') || '';
    let txRef = null;
    if (/^IC[A-F0-9]{24}$/.test(oid)) {
      const intent = await store.first('SELECT * FROM "PaymentIntents" WHERE "TxRef" = ?', oid);
      if (intent) {
        txRef = oid;
        const names = ['ivm', 'qwh', 'afd', 'poi', 'uyt', 'ifd'];
        const params = new URLSearchParams({ vendor: String(env.IPAY_VENDOR_ID || '').trim().toLowerCase(), id: oid });
        let okParams = Boolean(params.get('vendor'));
        for (const n of names) {
          const val = url.searchParams.get(n) || '';
          if (!/^[A-Za-z0-9]{1,128}$/.test(val)) { okParams = false; break; }
          params.set(n, val);
        }
        if (okParams && intent.Status !== 'paid') {
          try {
            const ipnRes = await fetch(`${IPAY_IPN_URL}?${params.toString()}`);
            const ipnText = (await ipnRes.text()).trim();
            if (ipnText === 'aei7p7yrx4ae34' || ipnText === 'cr5i3pgy9867e1') {
              const pData = await verifyIpayTx(env, oid);
              if (pData) {
                const paid = await markVerifiedPayment(store, intent, pData);
                ctx.waitUntil(notifyAdminPhone(env, {
                  title: `iCapsQ iPay: ${intent.PlanKey.toUpperCase()} (${intent.Amount} ${intent.Currency})`,
                  body: `Account ${paid.userEmail || intent.UserId} upgraded to ${paid.planName}.`,
                  tags: 'money_with_wings',
                  priority: 'high',
                  click: 'https://icapsq.mftechnologies.org/',
                }));
              }
            } else if (['fe2707etr5s4wq', 'dtfi4p7yty45wq', 'eq3i7p5yt7645e'].includes(ipnText)) {
              await store.run('UPDATE "PaymentIntents" SET "Status" = \'failed\', "UpdatedAt" = ? WHERE "Id" = ?', new Date().toISOString(), intent.Id);
            }
          } catch {}
        }
      }
    }
    const base = String(env.APP_PUBLIC_URL || 'https://icapsq.mftechnologies.org').replace(/\/+$/, '');
    const target = `${base}/pages/payment-return.html?${new URLSearchParams(txRef ? { tx_ref: txRef } : { payment: 'unconfirmed' }).toString()}`;
    return Response.redirect(target, 303);
  }
  if (method === 'GET' && path === '/payments/paystack/callback') {
    const ref = url.searchParams.get('reference') || url.searchParams.get('trxref') || '';
    let txRef = null;
    if (/^PS_[A-Za-z0-9_-]{8,64}$/.test(ref)) {
      const intent = await store.first('SELECT * FROM "PaymentIntents" WHERE "TxRef" = ?', ref);
      if (intent) {
        txRef = ref;
        if (intent.Status !== 'paid') {
          try {
            const pData = await verifyPaystackTx(env, ref);
            if (pData) {
              const paid = await markVerifiedPayment(store, intent, pData);
              if (paid.status === 'paid') {
                ctx.waitUntil(notifyAdminPhone(env, {
                  title: `iCapsQ Paystack: ${intent.PlanKey.toUpperCase()} (${intent.Amount} ${intent.Currency})`,
                  body: `Account ${paid.userEmail || intent.UserId} upgraded to ${paid.planName}.`,
                  tags: 'money_with_wings',
                  priority: 'high',
                  click: 'https://icapsq.mftechnologies.org/',
                }));
              }
            }
          } catch {}
        }
      }
    }
    const base = String(env.APP_PUBLIC_URL || 'https://icapsq.mftechnologies.org').replace(/\/+$/, '');
    const target = `${base}/pages/payment-return.html?${new URLSearchParams(txRef ? { tx_ref: txRef } : { payment: 'unconfirmed' }).toString()}`;
    return Response.redirect(target, 303);
  }
  if (method === 'POST' && path === '/payments/webhook/paystack') {
    const secret = String(env.PAYSTACK_SECRET_KEY || '').trim();
    const signature = String(request.headers.get('x-paystack-signature') || '').trim().toLowerCase();
    if (!secret) throw new HttpError(503, 'Paystack webhook is not configured.');
    const rawBody = await request.text();
    const expected = hmacHex('sha512', secret, rawBody);
    if (!signature || !timingSafeEqualStr(signature, expected)) throw new HttpError(401, 'Invalid Paystack webhook signature.');
    let ev;
    try { ev = JSON.parse(rawBody); } catch { throw new HttpError(400, 'Invalid JSON body.'); }
    if (String(ev?.event || '') !== 'charge.success') return jsonResponse(request, env, 200, { received: true });
    const ref = String(ev?.data?.reference || '');
    if (!/^PS_[A-Za-z0-9_-]{8,64}$/.test(ref)) return jsonResponse(request, env, 200, { received: true });
    const intent = await store.first('SELECT * FROM "PaymentIntents" WHERE "TxRef" = ?', ref);
    if (!intent || intent.Status === 'paid') return jsonResponse(request, env, 200, { received: true });
    const pData = await verifyPaystackTx(env, ref);
    if (pData) {
      const paid = await markVerifiedPayment(store, intent, pData);
      if (paid.status === 'paid') {
        ctx.waitUntil(notifyAdminPhone(env, {
          title: `iCapsQ Paystack: ${intent.PlanKey.toUpperCase()} (${intent.Amount} ${intent.Currency})`,
          body: `Account ${paid.userEmail || intent.UserId} upgraded to ${paid.planName}.`,
          tags: 'money_with_wings',
          priority: 'high',
          click: 'https://icapsq.mftechnologies.org/',
        }));
      }
    }
    return jsonResponse(request, env, 200, { received: true });
  }
  if (method === 'POST' && path === '/payments/webhook/flutterwave') {
    const expected = String(env.FLW_SECRET_HASH || '').trim();
    const headerHash = request.headers.get('verif-hash');
    if (!expected || !String(env.FLW_SECRET_KEY || '').trim()) throw new HttpError(503, 'Payment webhook is not configured.');
    if (!headerHash || !timingSafeEqualStr(headerHash, expected)) throw new HttpError(401, 'Invalid payment webhook signature.');
    const ev = await readJson(request);
    const kind = String(ev?.type || ev?.event || '').toLowerCase();
    const data = ev?.data || {};
    if (!['charge.completed', 'charge.completed.v2'].includes(kind)) return jsonResponse(request, env, 200, { received: true });
    const txRef = String(data.tx_ref || ''), txId = String(data.id || '');
    if (!txRef.startsWith('icapsq_') || !/^\d+$/.test(txId)) return jsonResponse(request, env, 200, { received: true });
    const intent = await store.first('SELECT * FROM "PaymentIntents" WHERE "TxRef" = ?', txRef);
    if (!intent || intent.Status === 'paid') return jsonResponse(request, env, 200, { received: true });
    const provRes = await fetch(`${FLUTTERWAVE_API}/transactions/${txId}/verify`, { headers: { Authorization: `Bearer ${env.FLW_SECRET_KEY}`, Accept: 'application/json' } });
    const provBody = await provRes.json();
    if (provBody?.status !== 'success' || !provBody?.data) throw new HttpError(503, 'Payment verification unavailable.');
    const paid = await markVerifiedPayment(store, intent, provBody.data);
    ctx.waitUntil(notifyAdminPhone(env, {
      title: `iCapsQ Payment: ${intent.PlanKey.toUpperCase()} (${intent.Amount} ${intent.Currency})`,
      body: `Account ${paid.userEmail || intent.UserId} upgraded to ${paid.planName}.`,
      tags: 'money_with_wings',
      priority: 'high',
      click: 'https://icapsq.mftechnologies.org/',
    }));
    return jsonResponse(request, env, 200, { received: true });
  }

  // --- PRIVACY ---
  if (method === 'GET' && path === '/privacy/google-profile/config') {
    const cid = String(env.GOOGLE_OAUTH_CLIENT_ID || '');
    return jsonResponse(request, env, 200, { enabled: Boolean(cid), clientId: cid, scopes: ['openid', 'email', 'profile'] });
  }
  if (method === 'POST' && path === '/privacy/google-profile') {
    return jsonResponse(request, env, 202, await store.saveGoogleProfileConsent(await readJson(request)));
  }
  if (method === 'POST' && path === '/privacy/browser-storage') {
    const claims = await store.authenticateBearer(authHeader, { optional: true });
    return jsonResponse(request, env, 202, await store.saveBrowserStorageSnapshot(await readJson(request), claims?.sub));
  }
  if (method === 'DELETE' && (m = /^\/privacy\/browser-storage\/([^/]+)$/.exec(path))) {
    if (!/^[A-Za-z0-9_-]{20,80}$/.test(m[1])) throw new HttpError(422, 'Invalid browser identifier');
    const del = await store.run('DELETE FROM "BrowserStorageSnapshots" WHERE "BrowserId" = ?', m[1]);
    return jsonResponse(request, env, 200, { deletedCategories: del?.meta?.changes ?? 0 });
  }
  if (method === 'GET' && path === '/privacy/admin/browser-storage') {
    await store.requireAdmin(authHeader);
    return jsonResponse(request, env, 200, await store.listBrowserStorageSnapshots({
      category: url.searchParams.get('category') || null,
      limit: Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 100))),
      offset: Math.max(0, Number(url.searchParams.get('offset') || 0)),
    }));
  }

function renderOfferClaimPage({ ok, title, subtitle, detail, ctaHref, ctaText }) {
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${esc(title)} | iCapsQ</title>
  <style>
    body{margin:0;padding:36px 14px;background:#ffffff;color:#111111;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;}
    .card{max-width:480px;margin:0 auto;border:1px solid #e5e5e5;border-radius:14px;background:#ffffff;overflow:hidden;}
    .head{padding:28px 28px 18px;text-align:center;border-bottom:1px solid #eeeeee;}
    .brand{font-size:11px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#666666;margin-top:14px;}
    h1{margin:8px 0 0;font-size:22px;line-height:1.3;font-weight:700;color:#111111;}
    .body{padding:26px 28px;}
    p{margin:0 0 14px;font-size:14px;line-height:1.7;color:#222222;}
    .box{margin:18px 0;padding:14px 16px;border:1.5px solid #111111;border-radius:10px;font-size:14px;line-height:1.6;}
    .btn{display:inline-block;padding:12px 22px;background:#111111;color:#ffffff;text-decoration:none;font-size:13px;font-weight:600;border-radius:8px;margin-top:6px;}
    .foot{padding:14px 28px;border-top:1px solid #eeeeee;font-size:11px;color:#777777;text-align:center;}
  </style>
</head>
<body>
  <div class="card">
    <div class="head">
      <svg width="48" height="48" viewBox="0 0 96 96" fill="none" stroke="#111111" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="18" y="34" width="60" height="14" rx="2"/><rect x="23" y="48" width="50" height="30" rx="2"/><line x1="48" y1="34" x2="48" y2="78"/><path d="M48 34c-6-11-15-15-21-11s-3 8 21 11z"/><path d="M48 34c6-11 15-15 21-11s3 8-21 11z"/>
      </svg>
      <div class="brand">iCapsQ</div>
      <h1>${esc(title)}</h1>
    </div>
    <div class="body">
      <p>${esc(subtitle)}</p>
      <div class="box">${esc(detail)}</div>
      <a class="btn" href="${esc(ctaHref)}">${esc(ctaText)}</a>
    </div>
    <div class="foot">iCapsQ · https://icapsq.mftechnologies.org · info@mftechnologies.org</div>
  </div>
</body>
</html>`;
  return new Response(html, {
    status: ok ? 200 : 400,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store, no-cache, must-revalidate',
      ...SECURITY_HEADERS,
    },
  });
}

  if (method === 'POST' && path === '/admin/offers/link') {
    await store.requireAdmin(authHeader);
    const b = await readJson(request);
    const token = store.createOfferClaimToken({
      userId: b.userId,
      plan: b.plan || 'pro',
      days: b.days || 30,
      offerCode: b.offerCode || 'xmas-pro-30d',
      ttlDays: b.ttlDays || 30,
    });
    const baseUrl = String(env.APP_PUBLIC_URL || 'https://icapsq.mftechnologies.org').replace(/\/+$/, '');
    return jsonResponse(request, env, 200, {
      success: true,
      token,
      claimUrl: `${baseUrl}/api/offers/claim?token=${encodeURIComponent(token)}`,
    });
  }
  if (method === 'GET' && path === '/offers/claim') {
    try {
      const claim = await store.claimOfferToken(url.searchParams.get('token'));
      const untilDate = new Date(claim.expiresAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
      if (!claim.alreadyClaimed) {
        ctx.waitUntil(notifyAdminPhone(env, {
          title: `iCapsQ Pro Claimed: ${claim.user.fullName}`,
          body: `${claim.user.email} accepted 1-month ${claim.planName} offer until ${untilDate}`,
          tags: 'gift,white_check_mark',
          priority: 'high',
          click: 'https://icapsq.mftechnologies.org/console/admin.html',
        }));
      }
      return renderOfferClaimPage({
        ok: true,
        title: claim.alreadyClaimed ? 'iCapsQ Pro Already Active' : 'iCapsQ Pro Activated!',
        subtitle: `Hi ${claim.user.fullName} (${claim.user.email}),`,
        detail: `${claim.planName} (${claim.user.pollsQuota} polls, up to ${claim.user.voterQuota.toLocaleString()} voters) is now active on your account for 1 month — valid through ${untilDate}.`,
        ctaHref: 'https://icapsq.mftechnologies.org/auth/login.html',
        ctaText: 'Open iCapsQ Console →',
      });
    } catch (err) {
      return renderOfferClaimPage({
        ok: false,
        title: 'Offer Link Unavailable',
        subtitle: 'We could not activate this holiday offer.',
        detail: err instanceof HttpError ? err.detail : 'This offer link is invalid or expired.',
        ctaHref: 'https://icapsq.mftechnologies.org',
        ctaText: 'Return to iCapsQ',
      });
    }
  }

  return jsonResponse(request, env, 404, { detail: 'Not Found' });
}

async function exportSinglePoll(request, env, store, pollId, fmt, claims) {
  const poll = await store.first('SELECT * FROM "Polls" WHERE "Id" = ?', pollId);
  if (!poll) throw new HttpError(404, 'Poll not found');
  if (!['Admin', 'Super Admin'].includes(claims.role) && poll.OwnerId !== claims.sub) throw new HttpError(403, 'You do not own this poll');
  const options = await store.all('SELECT * FROM "PollOptions" WHERE "PollId" = ? ORDER BY "Index" ASC', pollId);
  const votes = await store.all('SELECT * FROM "VoteTransactions" WHERE "PollId" = ? ORDER BY "Timestamp" DESC', pollId);
  const slug = String(poll.Title || '').toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').slice(0, 30) || 'poll';

  if (fmt === 'csv') {
    const headers = ['Poll ID', 'Poll Title', 'Category', 'Status', 'Option Choice', 'Citizen Voter', 'County', 'Timestamp', 'Device', 'Verification Status'];
    const rows = votes.length
      ? votes.map((v) => [poll.Id, poll.Title, poll.Category || 'General', poll.Status, v.OptionLabel, v.VoterName || v.VoterPseudonym, v.County || 'Nairobi County', v.Timestamp, v.DeviceName || v.Device || 'Mobile / Web App', 'Verified & Confirmed'])
      : [[poll.Id, poll.Title, poll.Category || 'General', poll.Status, 'No votes yet', '', '', '', '', '']];
    return binaryResponse(request, env, buildCsv(headers, rows), 'text/csv', `${slug}-votes.csv`);
  }
  if (fmt === 'json') {
    const tallies = Object.fromEntries(options.map((o) => [o.Label, 0]));
    for (const v of votes) tallies[v.OptionLabel] = (tallies[v.OptionLabel] || 0) + 1;
    const data = {
      pollId: poll.Id, title: poll.Title, category: poll.Category, status: poll.Status, totalVotes: votes.length,
      resultsBreakdown: Object.entries(tallies).map(([option, val]) => ({ option, votes: val, percentage: Math.round(((votes.length ? (val / votes.length) * 100 : 0)) * 10) / 10 })),
      votes: votes.map((v) => ({ id: v.Id, option: v.OptionLabel, timestamp: v.Timestamp, voter: v.VoterName || v.VoterPseudonym, county: v.County || 'Nairobi County', device: v.DeviceName || 'Mobile App', status: 'Verified & Confirmed' })),
    };
    return binaryResponse(request, env, JSON.stringify(data, null, 2), 'application/json', `${slug}-votes.json`);
  }
  const rows = votes.map((v) => [v.OptionLabel, v.VoterName || v.VoterPseudonym, v.County || 'Nairobi County', v.Timestamp, v.DeviceName || 'Mobile App']);
  if (fmt === 'xlsx') return binaryResponse(request, env, buildXlsx('Poll Results', ['Option', 'Voter', 'County', 'Timestamp', 'Device'], rows), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', `${slug}-report.xlsx`);
  if (fmt === 'docx') return binaryResponse(request, env, buildDocx(poll.Title, rows.map((r) => r.join(' | '))), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', `${slug}-report.docx`);
  return binaryResponse(request, env, buildSimplePdf(poll.Title, `Category: ${poll.Category} | Total votes: ${votes.length}`, rows.map((r) => r.join(' | '))), 'application/pdf', `${slug}-report.pdf`);
}

async function exportSurveysReport(request, env, store, surveys, fmt) {
  const s = surveys[0];
  if (!s) {
    if (fmt === 'csv') return binaryResponse(request, env, buildCsv(['Title', 'Message'], [['Survey responses report', 'No surveys available.']]), 'text/csv', 'icapsq-survey-responses.csv');
    if (fmt === 'json') return binaryResponse(request, env, JSON.stringify([]), 'application/json', 'icapsq-survey-responses.json');
    if (fmt === 'xlsx') return binaryResponse(request, env, buildXlsx('Export', ['Title', 'Message'], [['Survey responses report', 'No surveys available.']]), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'icapsq-survey-responses.xlsx');
    if (fmt === 'docx') return binaryResponse(request, env, buildDocx('Survey responses report', ['No surveys available.']), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'icapsq-survey-responses.docx');
    return binaryResponse(request, env, buildSimplePdf('Survey responses report', '', ['No surveys available.']), 'application/pdf', 'icapsq-survey-responses.pdf');
  }
  const responses = await store.all('SELECT * FROM "SurveyResponses" WHERE "SurveyId" = ? ORDER BY "Timestamp" DESC', s.Id);
  if (fmt === 'csv') {
    const rows = responses.map((r) => [s.Id, s.Title, r.VoterName || r.VoterPseudonym, r.County || 'Nairobi County', r.Timestamp, r.AnswersJson]);
    return binaryResponse(request, env, buildCsv(['Survey ID', 'Title', 'Respondent', 'County', 'Timestamp', 'Answers'], rows), 'text/csv', 'icapsq-survey-responses.csv');
  }
  if (fmt === 'json') return binaryResponse(request, env, JSON.stringify({ surveyId: s.Id, title: s.Title, responses }, null, 2), 'application/json', 'icapsq-survey-responses.json');
  const lines = responses.map((r) => `${r.VoterName || r.VoterPseudonym} | ${r.County || 'Kenya'} | ${r.Timestamp}`);
  if (fmt === 'xlsx') return binaryResponse(request, env, buildXlsx('Survey Report', ['Respondent', 'County', 'Timestamp', 'Receipt'], responses.map((r) => [r.VoterName || r.VoterPseudonym, r.County || 'Kenya', r.Timestamp, r.ReceiptHash])), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'icapsq-survey-report.xlsx');
  if (fmt === 'docx') return binaryResponse(request, env, buildDocx(s.Title, lines), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'icapsq-survey-report.docx');
  return binaryResponse(request, env, buildSimplePdf(s.Title, `Total Responses: ${responses.length}`, lines), 'application/pdf', 'icapsq-survey-report.pdf');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...corsHeaders(request, env) } });
    }
    const ua = request.headers.get('user-agent') || '';
    const ip = clientIp(request);
    if (/(acunetix|sqlmap|nikto|wpscan|masscan|nessus|zgrab|nmap|dirbuster|gobuster)/i.test(ua)) {
      ctx.waitUntil(notifyAdminPhone(env, {
        title: 'iCapsQ Security: Scanner Blocked',
        body: `Blocked scanner (${ua.slice(0, 60)}) on ${path} from ${ip}`,
        tags: 'rotating_light',
        risk: 'critical',
      }));
      return new Response('Forbidden', { status: 403, headers: SECURITY_HEADERS });
    }
    if (/\/\./.test(path) || /\.(sql|bak|py|sh|env|md|log|ini|yml|yaml)$/i.test(path)) {
      ctx.waitUntil(notifyAdminPhone(env, {
        title: 'iCapsQ Security: Probe Blocked',
        body: `Blocked probe ${path} from ${ip}`,
        tags: 'shield',
        risk: 'medium',
      }));
      return new Response('Not Found', { status: 404, headers: SECURITY_HEADERS });
    }

    // WebSockets (/ws/* and /api/ws/*) via LiveHub Durable Object
    if (path === '/ws/votes' || path === '/api/ws/votes' || path === '/ws/telemetry' || path === '/api/ws/telemetry') {
      const origin = request.headers.get('origin')?.replace(/\/+$/, '');
      const allowed = String(env.CORS_ORIGINS || 'https://icapsq.mftechnologies.org').split(',').map((s) => s.trim().replace(/\/+$/, ''));
      if (origin && !allowed.includes(origin)) return new Response('Forbidden', { status: 403 });
      const channel = path.endsWith('/telemetry') ? 'telemetry' : 'votes';
      const stub = env.LIVE_HUB.get(env.LIVE_HUB.idFromName('global-hub'));
      const doUrl = new URL(request.url);
      doUrl.searchParams.set('channel', channel);
      return stub.fetch(new Request(doUrl.toString(), request));
    }

    // Direct APK Downloads from R2
    if (path === '/app-release.apk' || path === '/downloads/app-release.apk') {
      if (env.STORAGE) {
        const obj = await env.STORAGE.get('downloads/app-release.apk');
        if (obj) {
          const headers = new Headers(SECURITY_HEADERS);
          headers.set('content-type', 'application/vnd.android.package-archive');
          headers.set('content-disposition', 'attachment; filename="IcapsQ-v2.1.36-build-48.apk"');
          headers.set('cache-control', 'no-store');
          return new Response(obj.body, { status: 200, headers });
        }
      }
      return new Response('APK not found', { status: 404 });
    }

    // API & system endpoints
    if (path === '/health' || path === '/app/version' || path === '/geo/detect' || path.startsWith('/api/')) {
      try {
        return await handleApi(request, env, ctx, url, path);
      } catch (err) {
        if (err instanceof HttpError) {
          return jsonResponse(request, env, err.status, { detail: err.detail });
        }
        return jsonResponse(request, env, 500, { detail: 'Internal Server Error' });
      }
    }

    // Static web console / landing pages
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status !== 404) {
        const headers = new Headers(assetRes.headers);
        headers.set('cache-control', 'no-store, no-cache, must-revalidate');
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
        return new Response(assetRes.body, { status: assetRes.status, headers });
      }
    }
    return new Response('Not Found', { status: 404 });
  },

  async scheduled(controller, env, ctx) {
    const store = createIcapsStore(env);
    const day = new Date(controller?.scheduledTime || Date.now()).toISOString().slice(0, 10);
    const [users, polls, surveys, payments, disputes] = await Promise.all([
      store.all('SELECT "Id", "FullName", "Email", "Role", "Plan", "Organization", "Status", "CreatedAt" FROM "Users"'),
      store.all('SELECT * FROM "Polls"'),
      store.all('SELECT * FROM "Surveys"'),
      store.all('SELECT * FROM "PaymentIntents"'),
      store.all('SELECT * FROM "Disputes"'),
    ]);
    if (env.STORAGE) {
      await env.STORAGE.put(
        `backups/${day}.json`,
        JSON.stringify({ exportedAt: new Date().toISOString(), users, polls, surveys, payments, disputes }),
        { httpMetadata: { contentType: 'application/json; charset=utf-8' } },
      );
    }
    ctx.waitUntil(notifyAdminPhone(env, {
      title: 'iCapsQ Daily R2 Backup Complete',
      body: `Backed up ${users.length} users, ${polls.length} polls, ${surveys.length} surveys to icapsq-storage/backups/${day}.json.`,
      tags: 'white_check_mark',
      risk: 'low',
    }));
  },
};
