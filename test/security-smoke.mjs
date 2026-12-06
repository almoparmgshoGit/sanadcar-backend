// End-to-end security smoke test against a running DEVELOPMENT server. It reads OTP codes from the server
// log, so the dashboard's OTP "development mode" must be ON (codes printed in the console).
// Usage: ADMIN_PHONE=5XXXXXXXX ADMIN_PASSWORD=... node test/security-smoke.mjs <path-to-server-log> [backend-dir]
// Creates test users/shops/invoices — run it against a development database only.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const BASE = process.env.API_URL ?? 'http://localhost:4000/api/v1';
const LOG = process.argv[2];
const require = createRequire((process.argv[3] ?? process.cwd()) + '/package.json');
const sharp = require('sharp');

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✔ ${name}`); }
  else { fail++; console.log(`  ✘ ${name} ${extra}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, { body, token, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload = raw;
  if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(BASE + path, { method, headers: h, body: payload });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
}

const phone = () => '55' + String(Math.floor(Math.random() * 1e7)).padStart(7, '0');
const lastOtp = async (p) => {
  await sleep(300);
  const masked = `${p.slice(0, 2)}*****${p.slice(-2)}`;
  const lines = readFileSync(LOG, 'utf8').split('\n').filter((l) => l.includes(`OTP for ${masked}`));
  return lines.at(-1)?.match(/: (\d{6})/)?.[1];
};

async function registerUser(type, name) {
  const p = phone();
  const password = 'Strong' + Math.floor(Math.random() * 1e6) + 'x';
  const r = await api('POST', '/auth/register', {
    body: { accountType: type, name, phone: p, region: 'الرياض', governorate: 'الرياض', password },
  });
  const code = await lastOtp(p);
  const v = await api('POST', '/auth/register/verify', { body: { phone: p, code, password } });
  return { phone: p, password, reg: r, verify: v, token: v.body.accessToken, refresh: v.body.refreshToken };
}

console.log('\n== Basics & headers');
const h = await api('GET', '/health');
check('health 200', h.status === 200);
check('CSP default-src none', h.headers.get('content-security-policy')?.includes("default-src 'none'"));
check('X-Frame-Options DENY', h.headers.get('x-frame-options') === 'DENY');
check('nosniff', h.headers.get('x-content-type-options') === 'nosniff');
check('HSTS', !!h.headers.get('strict-transport-security'));
check('no X-Powered-By', !h.headers.get('x-powered-by'));
check('Cache-Control no-store', h.headers.get('cache-control') === 'no-store');
check('unknown route 404', (await api('GET', '/nope')).status === 404);
check('TRACE not allowed', (await fetch(BASE + '/health', { method: 'TRACE' }).catch(() => ({ status: 0 }))).status !== 200);

console.log('\n== Registration / enumeration');
const customer = await registerUser('individual', 'سلمى أحمد');
check('register 202', customer.reg.status === 202, JSON.stringify(customer.reg.body));
check('verify returns tokens', !!customer.token && !!customer.refresh, JSON.stringify(customer.verify.body));
const trader = await registerUser('business', 'تاجر الاختبار');
check('trader verified', !!trader.token);
const dup = await api('POST', '/auth/register', {
  body: { accountType: 'individual', name: 'Attacker', phone: customer.phone, region: 'الرياض', governorate: 'الرياض', password: 'Hacker12345x' },
});
check('re-register existing phone: same 202 response', dup.status === 202 && dup.body.status === 'whatsapp_challenge');

console.log('\n== WhatsApp webhook');
const unsigned = await api('POST', '/whatsapp/webhook', { body: { entry: [] }, headers: { 'X-Hub-Signature-256': 'sha256=00' } });
check('unsigned webhook rejected', unsigned.status === 403);
const handshake = await api('GET', '/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123');
check('webhook handshake with a wrong token rejected', handshake.status === 403);
const weak = await api('POST', '/auth/register', {
  body: { accountType: 'individual', name: 'X Y', phone: phone(), region: 'الرياض', governorate: 'الرياض', password: '12345678' },
});
check('weak password rejected', weak.status === 400);
const badRegion = await api('POST', '/auth/register', {
  body: { accountType: 'individual', name: 'X Y', phone: phone(), region: 'الرياض', governorate: 'جدة', password: 'Good12345x' },
});
check('region/governorate allow-list', badRegion.status === 400);

console.log('\n== Login');
const l1 = await api('POST', '/auth/login', { body: { phone: customer.phone, password: 'wrongPass1' } });
const l2 = await api('POST', '/auth/login', { body: { phone: phone(), password: 'wrongPass1' } });
check('wrong password 401', l1.status === 401);
check('same message for unknown user (no enumeration)', l1.body.message === l2.body.message && l2.status === 401);

console.log('\n== Input validation / injection');
const mass = await api('PATCH', '/me', { token: customer.token, body: { role: 'ADMIN' } });
check('mass assignment (role) rejected', mass.status === 400, JSON.stringify(mass.body));
const proto = await api('PATCH', '/me', { token: customer.token, raw: '{"__proto__":{"isAdmin":true}}', headers: { 'Content-Type': 'application/json' } });
check('__proto__ body rejected', proto.status === 400, JSON.stringify(proto.body));
const ctor = await api('PATCH', '/me', { token: customer.token, raw: '{"name":"ab","constructor":{"prototype":{"x":1}}}', headers: { 'Content-Type': 'application/json' } });
check('constructor.prototype body rejected', ctor.status === 400);
const xml = await api('POST', '/auth/login', { raw: '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x>&e;</x>', headers: { 'Content-Type': 'application/xml' } });
check('XML body → 415 (no XXE surface)', xml.status === 415);
const form = await api('POST', '/auth/login', { raw: 'phone=551&password=x', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
check('form body → 415', form.status === 415);
const malformed = await api('POST', '/auth/login', { raw: '{"phone":', headers: { 'Content-Type': 'application/json' } });
check('malformed JSON 400 w/o stack', malformed.status === 400 && !JSON.stringify(malformed.body).includes('at '), JSON.stringify(malformed.body));
const big = await api('POST', '/auth/login', { raw: JSON.stringify({ phone: 'x'.repeat(200_000) }), headers: { 'Content-Type': 'application/json' } });
check('oversized body 413', big.status === 413, String(big.status));
const xss = await api('PATCH', '/me', { token: customer.token, body: { name: '<script>alert(1)</script>' } });
check('HTML/script in text rejected', xss.status === 400);
const crlf = await api('PATCH', '/me', { token: customer.token, body: { name: 'abc\r\nSet-Cookie: x=1' } });
check('CRLF in text rejected', crlf.status === 400);
const sqli = await api('GET', `/shops?q=${encodeURIComponent("' OR 1=1; DROP TABLE \"User\"; --")}`);
check('SQLi string in search is harmless (200, parameterised)', sqli.status === 200 && sqli.body.total === 0, JSON.stringify(sqli.body).slice(0, 200));
const nosql = await api('GET', '/shops?categoryId[$ne]=x');
check('operator injection in query rejected', nosql.status === 400, String(nosql.status));
const hpp = await api('GET', '/shops?categoryId=wash&categoryId=oil');
check('HTTP parameter pollution rejected', hpp.status === 400, String(hpp.status));
const pag = await api('GET', '/shops?limit=100000');
check('pagination limit capped', pag.status === 400);
const trav = await api('GET', '/shops/..%2f..%2f.env/photos/x');
check('path traversal id rejected', trav.status === 400 || trav.status === 404);

console.log('\n== JWT attacks');
const [hdr, pl, sig] = customer.token.split('.');
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const claims = JSON.parse(Buffer.from(pl, 'base64url').toString());
const none = `${b64({ alg: 'none', typ: 'at+jwt' })}.${pl}.`;
check('alg=none rejected', (await api('GET', '/me', { token: none })).status === 401);
const tampered = `${hdr}.${b64({ ...claims, sub: randomUUID() })}.${sig}`;
check('tampered payload rejected', (await api('GET', '/me', { token: tampered })).status === 401);
const kid = `${b64({ alg: 'HS256', typ: 'at+jwt', kid: '../../dev/null', jku: 'http://evil/jwks' })}.${pl}.${sig}`;
check('kid/jku injection rejected', (await api('GET', '/me', { token: kid })).status === 401);
const wrongTyp = `${b64({ alg: 'HS256', typ: 'JWT' })}.${pl}.${sig}`;
check('wrong typ rejected', (await api('GET', '/me', { token: wrongTyp })).status === 401);
check('no token → 401', (await api('GET', '/me')).status === 401);
check('token in query string ignored', (await api('GET', `/me?access_token=${customer.token}`)).status === 400 || (await api('GET', `/me?access_token=${customer.token}`)).status === 401);
const me = await api('GET', '/me', { token: customer.token });
check('valid token works, no passwordHash exposed', me.status === 200 && !('passwordHash' in me.body), JSON.stringify(me.body));

console.log('\n== Access control (BFLA / vertical)');
check('customer → trader invoices route 403', (await api('GET', '/trader/invoices', { token: customer.token })).status === 403);
check('customer → admin route 403', (await api('GET', '/admin/shops', { token: customer.token })).status === 403);
check('trader → admin route 403', (await api('GET', '/admin/shops', { token: trader.token })).status === 403);

console.log('\n== Trader shop workflow');
const shopBody = {
  name: 'ورشة الاختبار', categoryId: 'maintenance', crNumber: String(Math.floor(1e9 + Math.random() * 8.9e9)), phone: trader.phone,
  about: 'ورشة للاختبار', latitude: 24.81, longitude: 46.62, address: 'حي الملقا، الرياض',
  days: ['SAT', 'SUN', 'MON', 'TUE', 'WED', 'THU'], opensAt: 480, closesAt: 1380,
  services: [{ name: 'تغيير زيت', price: 12000, priceFrom: true, duration: '30 دقيقة' }],
};
const selfApprove = await api('PUT', '/trader/shop', { token: trader.token, body: { ...shopBody, status: 'APPROVED', verified: true } });
check('self-approval via mass assignment rejected', selfApprove.status === 400);
const shop = await api('PUT', '/trader/shop', { token: trader.token, body: shopBody });
check('shop created as DRAFT', shop.status === 200 && shop.body.status === 'DRAFT', JSON.stringify(shop.body).slice(0, 300));
check('public: draft shop hidden', (await api('GET', `/shops/${shop.body.id}`)).status === 404);
const noPhotoSubmit = await api('POST', '/trader/shop/submit', { token: trader.token });
check('submit without photos rejected', noPhotoSubmit.status === 400);

const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#5B63C9' } }).png().toBuffer();
const upload = async (buf, type, filename) => {
  const fd = new FormData();
  fd.append('photo', new Blob([buf], { type }), filename);
  const res = await fetch(`${BASE}/trader/shop/photos`, { method: 'POST', headers: { Authorization: `Bearer ${trader.token}` }, body: fd });
  return { status: res.status, body: await res.json() };
};
const up = await upload(png, 'image/png', 'a.png');
check('valid PNG upload', up.status === 201, JSON.stringify(up.body));
const svg = await upload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'image/png', 'x.png');
check('SVG disguised as PNG rejected', svg.status === 400, JSON.stringify(svg.body));
const php = await upload(Buffer.concat([Buffer.from('GIF89a'), Buffer.from('<?php system($_GET[c]); ?>')]), 'image/jpeg', '../../shell.php.jpg');
check('polyglot/GIF + traversal filename rejected', php.status === 400);
const huge = await upload(Buffer.alloc(6 * 1024 * 1024, 1), 'image/jpeg', 'big.jpg');
check('>5MB upload rejected', huge.status === 413 || huge.status === 400, String(huge.status));

const photoUrl = up.body.url;
check('owner can view pending photo', (await fetch(`http://localhost:4000${photoUrl}`, { headers: { Authorization: `Bearer ${trader.token}` } })).status === 200);
check('others cannot view pending photo', (await fetch(`http://localhost:4000${photoUrl}`, { headers: { Authorization: `Bearer ${customer.token}` } })).status === 404);

const submitted = await api('POST', '/trader/shop/submit', { token: trader.token });
check('submitted → PENDING', submitted.body.status === 'PENDING', JSON.stringify(submitted.body).slice(0, 200));
check('double submit rejected', (await api('POST', '/trader/shop/submit', { token: trader.token })).status === 409);
check('edit while pending rejected', (await api('PUT', '/trader/shop', { token: trader.token, body: shopBody })).status === 409);

console.log('\n== Admin review');
const adminLogin = await api('POST', '/auth/login', { body: { phone: process.env.ADMIN_PHONE, password: process.env.ADMIN_PASSWORD } });
check('admin login', adminLogin.status === 200);
const admin = adminLogin.body.accessToken;
const approve = await api('POST', `/admin/shops/${shop.body.id}/review`, { token: admin, body: { decision: 'approve' } });
check('admin approves', approve.status === 200 && approve.body.status === 'APPROVED', JSON.stringify(approve.body).slice(0, 200));
check('double review rejected', (await api('POST', `/admin/shops/${shop.body.id}/review`, { token: admin, body: { decision: 'reject', note: 'abc' } })).status === 409);
const pub = await api('GET', `/shops/${shop.body.id}`);
check('public shop visible, no owner/CR leak', pub.status === 200 && !('crNumber' in pub.body) && !('ownerId' in pub.body) && !('status' in pub.body), JSON.stringify(pub.body).slice(0, 300));
const near = await api('GET', '/shops?lat=24.81&lng=46.62&radiusKm=5&categoryId=maintenance');
check('nearby search finds shop', near.status === 200 && near.body.items.some((s) => s.id === shop.body.id));
check('public photo now visible', (await fetch(`http://localhost:4000${photoUrl}`)).status === 200);

console.log('\n== Invoices (IDOR / price manipulation)');
const invBad = await api('POST', '/trader/invoices', { token: trader.token, body: { customerPhone: customer.phone, car: 'كامري', dueDate: '2026-11-20', items: [{ name: 'زيت', unitPrice: 18000, quantity: -2 }] } });
check('negative quantity rejected', invBad.status === 400);
const invTotal = await api('POST', '/trader/invoices', { token: trader.token, body: { customerPhone: customer.phone, car: 'كامري', dueDate: '2026-11-20', total: 1, items: [{ name: 'زيت', unitPrice: 18000 }] } });
check('client-supplied total rejected', invTotal.status === 400);
const inv = await api('POST', '/trader/invoices', { token: trader.token, body: { customerPhone: customer.phone, car: 'تويوتا كامري 2021', dueDate: '2026-11-20', items: [{ name: 'تغيير زيت', unitPrice: 18000 }, { name: 'فلتر', unitPrice: 4750, quantity: 2 }] } });
check('invoice created, server totals (27500 + 4125 VAT)', inv.status === 201 && inv.body.subtotal === 27500 && inv.body.vat === 4125 && inv.body.total === 31625, JSON.stringify(inv.body).slice(0, 300));
const inv2 = await api('POST', '/trader/invoices', { token: trader.token, body: { customerPhone: customer.phone, car: 'كامري', dueDate: '2026-11-25', items: [{ name: 'غسيل', unitPrice: 5000 }] } });
check('customer sees invoice', (await api('GET', `/invoices/${inv.body.id}`, { token: customer.token })).status === 200);
console.log('  (waiting 61s for the register rate-limit window)'); await sleep(61000);
const other = await registerUser('individual', 'مستخدم آخر');
check('other user gets 404 for invoice (IDOR)', (await api('GET', `/invoices/${inv.body.id}`, { token: other.token })).status === 404);
check('other user cannot pay it', (await api('POST', '/payments', { token: other.token, headers: { 'Idempotency-Key': randomUUID() }, body: { invoiceIds: [inv.body.id], method: 'mada' } })).status === 409);

console.log('\n== Payments (race / idempotency)');
check('payment requires Idempotency-Key', (await api('POST', '/payments', { token: customer.token, body: { invoiceIds: [inv.body.id], method: 'mada' } })).status === 400);
check('client amount rejected', (await api('POST', '/payments', { token: customer.token, headers: { 'Idempotency-Key': randomUUID() }, body: { invoiceIds: [inv.body.id], method: 'mada', amount: 1 } })).status === 400);
const failed = await api('POST', '/payments', { token: customer.token, headers: { 'Idempotency-Key': randomUUID() }, body: { invoiceIds: [inv2.body.id], method: 'card' } });
check('failed payment releases invoice', failed.body.status === 'failed' && (await api('GET', `/invoices/${inv2.body.id}`, { token: customer.token })).body.status === 'unpaid');
const key = randomUUID();
const [p1, p2, p3] = await Promise.all([
  api('POST', '/payments', { token: customer.token, headers: { 'Idempotency-Key': key }, body: { invoiceIds: [inv.body.id], method: 'mada' } }),
  api('POST', '/payments', { token: customer.token, headers: { 'Idempotency-Key': randomUUID() }, body: { invoiceIds: [inv.body.id], method: 'mada' } }),
  api('POST', '/payments', { token: customer.token, headers: { 'Idempotency-Key': randomUUID() }, body: { invoiceIds: [inv.body.id], method: 'applepay' } }),
]);
const succeeded = [p1, p2, p3].filter((p) => p.body.status === 'succeeded');
check('3 concurrent payments → exactly 1 succeeds', succeeded.length === 1, JSON.stringify([p1, p2, p3].map((p) => [p.status, p.body.status ?? p.body.message])));
check('amount taken from DB', succeeded[0]?.body.amount === 31625);
if (p1.body.status === 'succeeded') {
  const replay = await api('POST', '/payments', { token: customer.token, headers: { 'Idempotency-Key': key }, body: { invoiceIds: [inv.body.id], method: 'mada' } });
  check('idempotent replay returns same payment', replay.body.id === p1.body.id);
}
check('invoice now paid', (await api('GET', `/invoices/${inv.body.id}`, { token: customer.token })).body.status === 'paid');
check('paid invoice cannot be cancelled', (await api('POST', `/trader/invoices/${inv.body.id}/cancel`, { token: trader.token })).status === 409);

console.log('\n== Reviews');
check('review without paid invoice rejected', (await api('POST', `/shops/${shop.body.id}/reviews`, { token: other.token, body: { rating: 1 } })).status === 400);
const rv = await api('POST', `/shops/${shop.body.id}/reviews`, { token: customer.token, body: { rating: 5, text: 'خدمة ممتازة' } });
check('review created', rv.status === 201, JSON.stringify(rv.body));
check('duplicate review rejected', (await api('POST', `/shops/${shop.body.id}/reviews`, { token: customer.token, body: { invoiceId: inv.body.id, rating: 1 } })).status === 409);
check('rating out of range rejected', (await api('POST', `/shops/${shop.body.id}/reviews`, { token: customer.token, body: { rating: 50 } })).status === 400);
const reviews = await api('GET', `/shops/${shop.body.id}/reviews`);
check('reviewer name masked', reviews.body.items[0]?.author === 'سلمى أ.', JSON.stringify(reviews.body));

console.log('\n== Notifications');
const notes = await api('GET', '/notifications', { token: customer.token });
check('customer got notifications', notes.body.total >= 3, JSON.stringify(notes.body).slice(0, 200));
check("can't mark others' notification (silent no-op)", (await api('POST', `/notifications/${notes.body.items[0].id}/read`, { token: other.token })).status === 204 &&
  (await api('GET', '/notifications/unread-count', { token: customer.token })).body.count >= 3);

console.log('\n== Refresh rotation & revocation');
const r1 = await api('POST', '/auth/refresh', { body: { refreshToken: customer.refresh } });
check('refresh works', r1.status === 200 && r1.body.refreshToken !== customer.refresh);
const reuse = await api('POST', '/auth/refresh', { body: { refreshToken: customer.refresh } });
check('old refresh token reuse → 401', reuse.status === 401);
check('reuse revoked whole session (new refresh dead)', (await api('POST', '/auth/refresh', { body: { refreshToken: r1.body.refreshToken } })).status === 401);
check('reuse revoked access token too', (await api('GET', '/me', { token: r1.body.accessToken })).status === 401);
const out = await api('POST', '/auth/logout', { token: other.token });
check('logout 204', out.status === 204);
check('access token dead after logout', (await api('GET', '/me', { token: other.token })).status === 401);
check('refresh dead after logout', (await api('POST', '/auth/refresh', { body: { refreshToken: other.refresh } })).status === 401);

console.log('\n== Password reset');
const fp = await api('POST', '/auth/password/forgot', { body: { phone: trader.phone } });
const fpUnknown = await api('POST', '/auth/password/forgot', { body: { phone: phone() } });
check('forgot: same response for unknown phone', fp.status === 202 && fpUnknown.status === 202 && JSON.stringify(fp.body) === JSON.stringify(fpUnknown.body));
const wrongCode = await api('POST', '/auth/password/verify', { body: { phone: trader.phone, code: '000000' } });
check('wrong OTP rejected', wrongCode.status === 400);
const code = await lastOtp(trader.phone);
const vr = await api('POST', '/auth/password/verify', { body: { phone: trader.phone, code } });
check('OTP verify → reset token', vr.status === 200 && vr.body.resetToken?.startsWith('at_'), JSON.stringify(vr.body));
check('OTP single use', (await api('POST', '/auth/password/verify', { body: { phone: trader.phone, code } })).status === 400);
const rs = await api('POST', '/auth/password/reset', { body: { resetToken: vr.body.resetToken, newPassword: 'NewStrong123x' } });
check('password reset 204', rs.status === 204);
check('reset token single use', (await api('POST', '/auth/password/reset', { body: { resetToken: vr.body.resetToken, newPassword: 'Other123456x' } })).status === 400);
check('reset revoked old sessions', (await api('GET', '/me', { token: trader.token })).status === 401);

console.log('\n== Brute force lockout');
for (let i = 0; i < 5; i++) await api('POST', '/auth/login', { body: { phone: customer.phone, password: 'bad-pass-' + i } });
const lockedOut = await api('POST', '/auth/login', { body: { phone: customer.phone, password: customer.password } });
check('correct password refused while locked (generic 401)', lockedOut.status === 401 || lockedOut.status === 429, String(lockedOut.status));

console.log('\n== Rate limiting');
let limited = false;
for (let i = 0; i < 6; i++) {
  const r = await api('POST', '/auth/password/forgot', { body: { phone: phone() } });
  if (r.status === 429) limited = true;
}
check('forgot-password throttled (429)', limited);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
