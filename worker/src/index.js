import { createD1Db } from './db.js';
import {
  comparePassword,
  getBearerToken,
  hashPassword,
  normalizePhone,
  publicUser,
  signToken,
  verifyToken
} from './auth.js';
import { assetUrl, getFormFiles, putImage } from './storage.js';

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', ...headers }
});

const corsHeaders = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'Content-Type, Authorization, X-Password-Code'
};

const withCors = (response) => {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders)) headers.set(key, value);
  return new Response(response.body, { status: response.status, headers });
};

const toPositiveInt = (value, fallback, max) => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
};

const getCodeFromRequest = async (request) => {
  const headerCode = request.headers.get('x-password-code');
  if (headerCode) return headerCode.trim();
  try {
    const body = await request.json();
    return String(body?.code || body?.password_code || '').trim();
  } catch {
    return '';
  }
};

const readJson = async (request) => {
  try {
    const body = await request.json();
    return body && typeof body === 'object' ? body : {};
  } catch {
    return null;
  }
};

const authPayload = async (request, env) => verifyToken(getBearerToken(request), env.JWT_SECRET);

const sellerClaims = async (request, env, roles = []) => {
  const claims = await authPayload(request, env);
  if (!claims || claims.role === 'buyer' || (roles.length && !roles.includes(claims.role))) return null;
  return claims;
};

const accountClaims = async (request, env) => {
  const claims = await authPayload(request, env);
  return claims && ['buyer', 'publisher', 'bookstore', 'commission_store', 'agent', 'admin'].includes(claims.role) ? claims : null;
};

const claimId = (claims) => Number(claims?.id);

const buyerClaims = async (request, env) => {
  const claims = await authPayload(request, env);
  return claims?.role === 'buyer' ? claims : null;
};

const commissionRate = (role, amount) => {
  if (role === 'publisher') {
    if (amount <= 10000) return 0.06;
    if (amount <= 20000) return 0.05;
    if (amount <= 50000) return 0.04;
    return 0.03;
  }
  if (role === 'bookstore') return 0.02;
  if (role === 'resell') return 0.08;
  return 0;
};

const ORDER_STATUSES = ['new', 'approved', 'shipping', 'delivered', 'cancelled', 'disputed'];
const ORDER_TRANSITIONS = {
  new: ['approved', 'cancelled'],
  approved: ['shipping', 'cancelled'],
  shipping: ['delivered', 'disputed'],
  delivered: ['cancelled', 'disputed'],
  disputed: ['cancelled'],
  cancelled: []
};

const currentPeriod = () => {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const start = new Date(Date.UTC(year, month, 1));
  const end = new Date(Date.UTC(year, month + 1, 0));
  const due = new Date(start);
  due.setUTCDate(due.getUTCDate() + 25);
  const isoDate = (value) => value.toISOString().slice(0, 10);
  return { periodStart: isoDate(start), periodEnd: isoDate(end), dueDate: isoDate(due) };
};

const addCodCommission = async (db, sellerId, amount) => {
  if (!Number.isFinite(amount) || amount <= 0) return;
  const period = currentPeriod();
  await db.execute({
    sql: `INSERT INTO monthly_cod_commissions (seller_id, period_start, period_end, commission_amount, due_date)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(seller_id, period_start) DO UPDATE SET
            commission_amount = monthly_cod_commissions.commission_amount + excluded.commission_amount,
            updated_at = datetime('now')`,
    args: [sellerId, period.periodStart, period.periodEnd, amount, period.dueDate]
  });
};

const orderActorType = (claims) => claims?.role === 'buyer' ? 'buyer' : 'seller';

const positiveAmount = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? Math.round(amount * 100) / 100 : null;
};

const numberField = (form, name, fallback = 0) => {
  const raw = form.get(name);
  if (raw === null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : Number.NaN;
};

const intField = (form, name, fallback = 0) => {
  const value = numberField(form, name, fallback);
  return Number.isInteger(value) ? value : Number.NaN;
};

async function handle(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const db = createD1Db(env.DB);

  if (request.method === 'GET' && path === '/api/health') {
    const check = await db.execute('SELECT 1 AS ok');
    const migration = await db.execute({
      sql: 'SELECT version, description, applied_at FROM schema_migrations ORDER BY version DESC LIMIT 1'
    });
    return json({
      ok: check.rows[0]?.ok === 1,
      service: 'sarpayzone-worker',
      database: 'd1',
      latest_migration: migration.rows[0] || null
    });
  }

  if (request.method === 'GET' && path === '/api/push/config') {
    const publicKey = String(env.VAPID_PUBLIC_KEY || '').trim();
    if (!publicKey) return json({ error: 'Browser notifications are not configured' }, 503);
    return json({ public_key: publicKey });
  }

  if (request.method === 'POST' && path === '/api/push/subscribe') {
    const claims = await accountClaims(request, env);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const body = await readJson(request);
    const endpoint = String(body?.endpoint || '').trim();
    const p256dh = String(body?.keys?.p256dh || '').trim();
    const auth = String(body?.keys?.auth || '').trim();
    if (!endpoint.startsWith('https://') || !p256dh || !auth) return json({ error: 'Invalid push subscription' }, 400);
    const isBuyer = claims.role === 'buyer';
    await db.execute({
      sql: `INSERT INTO push_subscriptions (user_id, seller_id, endpoint, keys_p256dh, keys_auth)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, seller_id = excluded.seller_id,
              keys_p256dh = excluded.keys_p256dh, keys_auth = excluded.keys_auth`,
      args: [isBuyer ? claimId(claims) : null, isBuyer ? null : claimId(claims), endpoint, p256dh, auth]
    });
    return json({ success: true });
  }

  const assetMatch = path.match(/^\/api\/assets\/(.+)$/);
  if (request.method === 'GET' && assetMatch) {
    if (!env.ASSETS || typeof env.ASSETS.get !== 'function') return json({ error: 'R2 storage is not configured' }, 503);
    const key = assetMatch[1].split('/').map(decodeURIComponent).join('/');
    const object = await env.ASSETS.get(key);
    if (!object) return json({ error: 'Asset not found' }, 404);
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('etag', object.httpEtag);
    headers.set('cache-control', headers.get('cache-control') || 'public, max-age=31536000, immutable');
    return new Response(object.body, { headers });
  }

  const privateAssetMatch = path.match(/^\/api\/private-assets\/(.+)$/);
  if (request.method === 'GET' && privateAssetMatch) {
    const claims = await accountClaims(request, env);
    if (!claims || !env.ASSETS) return json({ error: 'Unauthorized' }, 401);
    const key = privateAssetMatch[1].split('/').map(decodeURIComponent).join('/');
    const attached = await db.execute({ sql: 'SELECT buyer_id, seller_id FROM orders WHERE buyer_delivery_proof = ? OR buyer_delivery_proof = ?', args: [key, `/api/private-assets/${key}`] });
    const authorized = attached.rows.some((row) => claims.role === 'admin' || (claims.role === 'buyer' && Number(row.buyer_id) === claimId(claims)) || (['publisher', 'bookstore', 'commission_store'].includes(claims.role) && Number(row.seller_id) === claimId(claims)));
    if (!authorized) return json({ error: 'Private asset access denied' }, 403);
    const object = await env.ASSETS.get(key);
    if (!object) return json({ error: 'Private asset not found' }, 404);
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('cache-control', 'private, no-store');
    headers.set('x-content-type-options', 'nosniff');
    return new Response(object.body, { headers });
  }

  if (request.method === 'POST' && path === '/api/auth/buyer/register') {
    const body = await readJson(request);
    if (!body) return json({ error: 'Invalid JSON body' }, 400);
    const phone = normalizePhone(body.phone);
    const name = String(body.name || '').trim();
    const password = String(body.password || '');
    if (!name || !/^09\d{7,13}$/.test(phone) || password.length < 8 || password.length > 128) {
      return json({ error: 'Invalid input. Password min 8 chars.' }, 400);
    }
    const existing = await db.execute({ sql: 'SELECT user_id FROM users WHERE phone = ?', args: [phone] });
    if (existing.rows.length) return json({ error: 'Phone already registered' }, 400);
    const count = await db.execute('SELECT COUNT(*) AS c FROM users');
    const publicId = `CU#${String(Number(count.rows[0]?.c || 0) + 1).padStart(4, '0')}`;
    const passwordHash = await hashPassword(password);
    await db.execute({
      sql: 'INSERT INTO users (public_id, name, phone, password_hash, city) VALUES (?, ?, ?, ?, ?)',
      args: [publicId, name, phone, passwordHash, String(body.city || '').trim() || null]
    });
    return json({ success: true, message: 'Registration successful' });
  }

  if (request.method === 'POST' && path === '/api/auth/buyer/login') {
    const body = await readJson(request);
    const phone = normalizePhone(body?.phone);
    const password = String(body?.password || '');
    if (!/^09\d{7,13}$/.test(phone) || !password || password.length > 128) return json({ error: 'Invalid credentials' }, 400);
    const result = await db.execute({ sql: "SELECT * FROM users WHERE phone = ? AND account_status = 'active'", args: [phone] });
    const user = result.rows[0];
    if (!user || !(await comparePassword(password, user.password_hash))) return json({ error: 'Invalid credentials' }, 401);
    const token = await signToken({ id: user.user_id, role: 'buyer', public_id: user.public_id }, env.JWT_SECRET);
    return json({ token, user: publicUser(user) });
  }

  if (request.method === 'POST' && path === '/api/auth/seller/login') {
    const body = await readJson(request);
    const phone = normalizePhone(body?.phone);
    const role = String(body?.role || '');
    const password = String(body?.password || '');
    const sellerRoles = ['publisher', 'bookstore', 'commission_store', 'agent', 'admin'];
    if (!sellerRoles.includes(role) || !/^09\d{7,13}$/.test(phone) || !password || password.length > 128) return json({ error: 'Invalid credentials' }, 400);
    const result = await db.execute({ sql: 'SELECT * FROM sellers WHERE phone = ? AND role = ?', args: [phone, role] });
    const seller = result.rows[0];
    if (!seller || !(await comparePassword(password, seller.password_hash))) return json({ error: 'Invalid credentials' }, 401);
    const token = await signToken({ id: seller.seller_id, role: seller.role, public_id: seller.public_id }, env.JWT_SECRET);
    return json({ token, user: publicUser(seller) });
  }

  if (request.method === 'GET' && path === '/api/auth/me') {
    const claims = await authPayload(request, env);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    if (claims.role === 'buyer') {
      const result = await db.execute({ sql: "SELECT * FROM users WHERE user_id = ? AND account_status = 'active'", args: [claims.id] });
      if (!result.rows.length) return json({ error: 'Unauthorized' }, 401);
      return json({ user: { ...publicUser(result.rows[0]), userType: 'buyer', role: 'buyer' } });
    }
    const result = await db.execute({ sql: 'SELECT * FROM sellers WHERE seller_id = ? AND role = ?', args: [claims.id, claims.role] });
    if (!result.rows.length) return json({ error: 'Unauthorized' }, 401);
    return json({ user: { ...publicUser(result.rows[0]), userType: 'seller', role: result.rows[0].role, seller_id: result.rows[0].seller_id } });
  }

  if (request.method === 'POST' && path === '/api/auth/buyer/check-code') {
    const submitted = await getCodeFromRequest(request);
    const result = await db.execute({
      sql: "SELECT config_value FROM system_config WHERE config_key = 'current_password_code' LIMIT 1"
    });
    const expected = String(result.rows[0]?.config_value || '');
    if (!submitted || !expected || submitted !== expected) return json({ valid: false }, 401);
    return json({ valid: true, store_id: null });
  }

  if (request.method === 'GET' && path === '/api/wallet') {
    const claims = await accountClaims(request, env);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const isBuyer = claims.role === 'buyer';
    const table = isBuyer ? 'users' : 'sellers';
    const idColumn = isBuyer ? 'user_id' : 'seller_id';
    const ownerType = isBuyer ? 'user' : 'seller';
    const account = await db.execute({ sql: `SELECT wallet_balance${isBuyer ? ', resell_balance' : ''} FROM ${table} WHERE ${idColumn} = ?`, args: [claimId(claims)] });
    if (!account.rows.length) return json({ error: 'Account not found' }, 404);
    const transactions = await db.execute({ sql: 'SELECT * FROM transactions WHERE wallet_owner_id = ? AND wallet_owner_type = ? ORDER BY created_at DESC, transaction_id DESC LIMIT 100', args: [claimId(claims), ownerType] });
    return json({ balance: Number(account.rows[0].wallet_balance || 0), resell_balance: isBuyer ? Number(account.rows[0].resell_balance || 0) : undefined, transactions: transactions.rows });
  }

  if (request.method === 'GET' && path === '/api/wallet/transactions') {
    const claims = await buyerClaims(request, env);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const result = await db.execute({ sql: "SELECT transaction_id, type, amount, fee, balance_after, reference_id, created_at FROM transactions WHERE wallet_owner_type = 'user' AND wallet_owner_id = ? ORDER BY created_at DESC, transaction_id DESC LIMIT 1000", args: [claimId(claims)] });
    return json(result.rows);
  }

  const recipientMatch = path.match(/^\/api\/wallet\/p2p\/recipient\/([^/]+)$/);
  if (request.method === 'GET' && recipientMatch) {
    const claims = await buyerClaims(request, env);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const result = await db.execute({ sql: "SELECT user_id, public_id, name, phone, account_status FROM users WHERE public_id = ? AND user_id <> ?", args: [decodeURIComponent(recipientMatch[1]), claimId(claims)] });
    if (!result.rows.length || result.rows[0].account_status !== 'active') return json({ error: 'Active recipient not found' }, 404);
    const row = result.rows[0];
    return json({ recipient: { user_id: row.user_id, public_id: row.public_id, name: row.name, phone: row.phone } });
  }

  if (request.method === 'POST' && path === '/api/wallet/p2p') {
    const claims = await accountClaims(request, env);
    if (!claims || !['buyer', 'publisher', 'bookstore', 'commission_store', 'agent'].includes(claims.role)) return json({ error: 'Unauthorized' }, 401);
    const body = await readJson(request);
    const amount = positiveAmount(body?.amount);
    const recipientPublicId = String(body?.recipient_public_id || '').trim();
    if (!amount || amount > 150000 || !recipientPublicId) return json({ error: 'Recipient and amount up to 150,000 MMK are required' }, 400);
    const fee = Math.round(amount * 0.03 * 100) / 100;
    const totalDeduction = amount + fee;
    const senderType = claims.role === 'buyer' ? 'user' : 'seller';
    const senderTable = senderType === 'user' ? 'users' : 'sellers';
    const senderColumn = senderType === 'user' ? 'user_id' : 'seller_id';
    const sender = await db.execute({ sql: `SELECT wallet_balance FROM ${senderTable} WHERE ${senderColumn} = ?`, args: [claimId(claims)] });
    if (!sender.rows.length || Number(sender.rows[0].wallet_balance || 0) < totalDeduction) return json({ error: 'Insufficient balance' }, 400);
    const recipient = await db.execute({ sql: "SELECT user_id FROM users WHERE public_id = ? AND account_status = 'active'", args: [recipientPublicId] });
    if (!recipient.rows.length || Number(recipient.rows[0].user_id) === claimId(claims)) return json({ error: 'Active recipient not found' }, 404);
    const referenceId = `P2P#${Date.now()}${String(claimId(claims)).padStart(4, '0')}`;
    const deducted = await db.execute({ sql: `UPDATE ${senderTable} SET wallet_balance = wallet_balance - ? WHERE ${senderColumn} = ? AND wallet_balance >= ?`, args: [totalDeduction, claimId(claims), totalDeduction] });
    if (!deducted.rowsAffected) return json({ error: 'Insufficient balance' }, 409);
    await db.execute({ sql: 'UPDATE users SET wallet_balance = wallet_balance + ? WHERE user_id = ?', args: [amount, recipient.rows[0].user_id] });
    await db.execute({ sql: `INSERT INTO transactions (wallet_owner_type, wallet_owner_id, type, amount, fee, balance_after, reference_id) VALUES (?, ?, 'p2p', ?, ?, (SELECT wallet_balance FROM ${senderTable} WHERE ${senderColumn} = ?), ?)`, args: [senderType, claimId(claims), -amount, fee, claimId(claims), referenceId] });
    await db.execute({ sql: "INSERT INTO transactions (wallet_owner_type, wallet_owner_id, type, amount, fee, balance_after, reference_id) VALUES ('user', ?, 'p2p', ?, 0, (SELECT wallet_balance FROM users WHERE user_id = ?), ?)", args: [recipient.rows[0].user_id, amount, recipient.rows[0].user_id, referenceId] });
    return json({ success: true, fee, total_deducted: totalDeduction, reference_id: referenceId });
  }

  if (request.method === 'POST' && path === '/api/wallet/withdraw') {
    const claims = await accountClaims(request, env);
    if (!claims || !['buyer', 'publisher', 'bookstore', 'commission_store', 'agent'].includes(claims.role)) return json({ error: 'Unauthorized' }, 401);
    const body = await readJson(request);
    const amount = positiveAmount(body?.amount);
    const method = String(body?.payment_method || '').toLowerCase();
    const accountName = String(body?.account_name || '').trim();
    const accountPhone = String(body?.account_phone || '').replace(/[\s-]/g, '');
    const sourceBalance = claims.role === 'buyer' && String(body?.type || 'general') === 'resell' ? 'resell_balance' : 'wallet_balance';
    if (!amount || !['kpay', 'wavepay', 'ayapay'].includes(method) || !accountName || !/^09\d{7,13}$/.test(accountPhone)) return json({ error: 'Valid amount, wallet method, account name, and phone are required' }, 400);
    const ownerType = claims.role === 'buyer' ? 'user' : 'seller';
    const table = ownerType === 'user' ? 'users' : 'sellers';
    const idColumn = ownerType === 'user' ? 'user_id' : 'seller_id';
    const fee = sourceBalance === 'resell_balance' ? 0 : Math.round(amount * 0.03 * 100) / 100;
    const netAmount = amount - fee;
    const account = await db.execute({ sql: `SELECT ${sourceBalance} FROM ${table} WHERE ${idColumn} = ?`, args: [claimId(claims)] });
    if (!account.rows.length || Number(account.rows[0][sourceBalance] || 0) < amount) return json({ error: 'Insufficient balance' }, 400);
    const debited = await db.execute({ sql: `UPDATE ${table} SET ${sourceBalance} = ${sourceBalance} - ? WHERE ${idColumn} = ? AND ${sourceBalance} >= ?`, args: [amount, claimId(claims), amount] });
    if (!debited.rowsAffected) return json({ error: 'Insufficient balance' }, 409);
    const inserted = await db.execute({ sql: `INSERT INTO withdrawal_requests (owner_type, owner_id, source_balance, amount, fee, net_amount, payment_method, account_name, account_phone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, args: [ownerType, claimId(claims), sourceBalance, amount, fee, netAmount, method, accountName, accountPhone] });
    await db.execute({ sql: `INSERT INTO transactions (wallet_owner_type, wallet_owner_id, type, amount, fee, balance_after, reference_id) VALUES (?, ?, 'withdrawal', ?, ?, (SELECT ${sourceBalance} FROM ${table} WHERE ${idColumn} = ?), ?)`, args: [ownerType, claimId(claims), -amount, fee, claimId(claims), `WD#${inserted.lastInsertRowid}`] });
    return json({ success: true, status: 'pending', withdrawal_id: inserted.lastInsertRowid, net_amount: netAmount, fee });
  }

  if (request.method === 'GET' && path === '/api/wallet/withdrawals') {
    const claims = await accountClaims(request, env);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const ownerType = claims.role === 'buyer' ? 'user' : 'seller';
    const result = await db.execute({ sql: 'SELECT withdrawal_id, amount, fee, net_amount, payment_method, account_name, account_phone, status, requested_at, paid_at, admin_reference FROM withdrawal_requests WHERE owner_type = ? AND owner_id = ? ORDER BY requested_at DESC, withdrawal_id DESC LIMIT 100', args: [ownerType, claimId(claims)] });
    return json(result.rows);
  }

  if (request.method === 'POST' && path === '/api/orders') {
    const claims = await buyerClaims(request, env);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const body = await readJson(request);
    const productId = Number(body?.product_id);
    const variationId = body?.variation_id === undefined || body?.variation_id === null || body?.variation_id === '' ? null : Number(body.variation_id);
    const quantity = Math.max(1, Math.floor(Number(body?.quantity || 1)));
    const paymentMethod = String(body?.payment_method || '');
    const address = String(body?.shipping_address || '').trim();
    if (!Number.isSafeInteger(productId) || !['wallet', 'cod'].includes(paymentMethod) || address.length < 8) return json({ error: 'Product, payment method, and detailed shipping address are required' }, 400);
    const result = await db.execute({ sql: `SELECT p.*, s.role, s.store_name, s.seller_id AS store_seller_id, s.is_open, s.accepting_orders FROM products p JOIN sellers s ON p.seller_id = s.seller_id WHERE p.book_id = ? AND p.is_active = 1`, args: [productId] });
    if (!result.rows.length) return json({ error: 'Product not found' }, 404);
    const product = result.rows[0];
    if (!Number(product.is_open) || !Number(product.accepting_orders)) return json({ error: 'This store is closed or not accepting orders' }, 409);
    let price = Number(product.discounted_price ?? product.original_price);
    let stock = Number(product.stock_quantity || 0);
    if (variationId !== null) {
      const variation = await db.execute({ sql: 'SELECT price, stock_quantity FROM product_variations WHERE variation_id = ? AND product_id = ?', args: [variationId, productId] });
      if (!variation.rows.length) return json({ error: 'Variation not found' }, 404);
      price = Number(variation.rows[0].price); stock = Number(variation.rows[0].stock_quantity || 0);
    }
    const saleType = product.sale_type || 'prepaid';
    if (stock < quantity) return json({ error: 'Insufficient stock' }, 400);
    if (saleType === 'prepaid' && paymentMethod !== 'wallet') return json({ error: 'Prepaid products require Wallet payment' }, 400);
    if (saleType === 'cod' && paymentMethod !== 'cod') return json({ error: 'COD products require Cash on delivery' }, 400);
    const subtotal = price * quantity;
    const shippingFee = Number(product.free_shipping) ? 0 : Number(product.estimated_shipping_fee || 0);
    const depositPerUnit = saleType === 'preorder' ? Number(product.preorder_deposit_amount || 0) : saleType === 'cod' ? Number(product.cod_deposit_amount || 0) : price;
    const amountPaid = (depositPerUnit * quantity) + (paymentMethod === 'wallet' ? shippingFee : 0);
    if (!Number.isFinite(amountPaid) || amountPaid > subtotal + shippingFee) return json({ error: 'Invalid order amount' }, 400);
    const buyer = await db.execute({ sql: 'SELECT wallet_balance FROM users WHERE user_id = ?', args: [claimId(claims)] });
    if (amountPaid > 0 && Number(buyer.rows[0]?.wallet_balance || 0) < amountPaid) return json({ error: 'Insufficient wallet balance' }, 400);
    const stockTable = variationId === null ? 'products' : 'product_variations';
    const stockColumn = variationId === null ? 'book_id' : 'variation_id';
    const stockUpdate = await db.execute({ sql: `UPDATE ${stockTable} SET stock_quantity = stock_quantity - ? WHERE ${stockColumn} = ? AND stock_quantity >= ?`, args: [quantity, variationId === null ? productId : variationId, quantity] });
    if (!stockUpdate.rowsAffected) return json({ error: 'Stock changed. Please try again.' }, 409);
    const orderCount = await db.execute('SELECT COUNT(*) AS c FROM orders');
    const orderNumber = `SPZ-${Date.now()}-${String(Number(orderCount.rows[0]?.c || 0) + 1).padStart(4, '0')}`;
    const commission = subtotal * commissionRate(product.role, subtotal);
    const inserted = await db.execute({ sql: `INSERT INTO orders (order_number, buyer_id, seller_id, product_id, variation_id, quantity, total_amount, shipping_fee, shipping_estimate, amount_paid, commission_amount, payment_method, payment_status, shipping_address, shipping_state, shipping_district, shipping_township) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, args: [orderNumber, claimId(claims), product.store_seller_id, productId, variationId, quantity, subtotal, shippingFee, shippingFee, amountPaid, commission, paymentMethod, paymentMethod === 'wallet' ? 'paid' : 'pending', address, String(body.shipping_state || '').trim() || null, String(body.shipping_district || '').trim() || null, String(body.shipping_township || '').trim() || null] });
    const orderId = Number(inserted.lastInsertRowid);
    if (amountPaid > 0) {
      await db.execute({ sql: 'UPDATE users SET wallet_balance = wallet_balance - ? WHERE user_id = ?', args: [amountPaid, claimId(claims)] });
      await db.execute({ sql: "INSERT INTO transactions (wallet_owner_type, wallet_owner_id, type, amount, fee, balance_after, reference_id) VALUES ('user', ?, 'purchase', ?, 0, (SELECT wallet_balance FROM users WHERE user_id = ?), ?)", args: [claimId(claims), -amountPaid, claimId(claims), orderNumber] });
    }
    if (paymentMethod === 'cod') await addCodCommission(db, product.store_seller_id, commission);
    return json({ success: true, order_id: orderId, order_number: orderNumber, total: subtotal, shipping_fee: shippingFee, amount_paid: amountPaid, remaining_due_on_delivery: Math.max(0, subtotal + shippingFee - amountPaid), payment_method, sale_type: saleType });
  }

  if (request.method === 'POST' && path === '/api/orders/bulk') {
    const claims = await buyerClaims(request, env);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const body = await readJson(request);
    const items = Array.isArray(body?.items) ? body.items : [];
    const paymentMethod = String(body?.payment_method || 'wallet');
    const address = String(body?.shipping_address || '').trim();
    if (!items.length) return json({ error: 'Cart is empty' }, 400);
    if (!['wallet', 'cod'].includes(paymentMethod)) return json({ error: 'Payment must use wallet or COD' }, 400);
    if (address.length < 8) return json({ error: 'လက်ခံမည့်အသေးစိတ်လိပ်စာနှင့် ဆက်သွယ်ရန်ဖုန်းနံပါတ်ကို ထည့်ပါ' }, 400);

    const prepared = [];
    const shippingBySeller = new Map();
    let saleType = null;
    let merchandiseTotal = 0;
    let amountDueNowTotal = 0;
    for (const item of items) {
      const productId = Number(item?.product_id);
      const variationId = item?.variation_id === undefined || item?.variation_id === null || item?.variation_id === '' ? null : Number(item.variation_id);
      const quantity = Math.max(1, Math.floor(Number(item?.quantity || 1)));
      if (!Number.isSafeInteger(productId) || !Number.isSafeInteger(quantity) || quantity < 1) return json({ error: 'Invalid cart item' }, 400);
      const result = await db.execute({ sql: `SELECT p.*, s.role, s.store_name, s.seller_id AS store_seller_id, s.is_open, s.accepting_orders FROM products p JOIN sellers s ON p.seller_id = s.seller_id WHERE p.book_id = ? AND p.is_active = 1 AND p.approved = 1`, args: [productId] });
      if (!result.rows.length) return json({ error: `Product ${productId} not found` }, 404);
      const product = result.rows[0];
      const currentSaleType = product.sale_type || 'prepaid';
      if (saleType && saleType !== currentSaleType) return json({ error: 'Cart checkout must contain products with the same sale type' }, 400);
      saleType = currentSaleType;
      if (!Number(product.is_open) || !Number(product.accepting_orders)) return json({ error: `${product.store_name || 'This store'} is closed or not accepting orders` }, 409);
      if (currentSaleType === 'preorder' && product.preorder_start_at && new Date(product.preorder_start_at) > new Date()) return json({ error: `${product.title} preorder has not started yet` }, 400);
      if (currentSaleType === 'preorder' && product.preorder_end_at && new Date(product.preorder_end_at) <= new Date()) return json({ error: `${product.title} preorder period has ended` }, 400);
      if (currentSaleType === 'prepaid' && paymentMethod !== 'wallet') return json({ error: 'Prepaid products require Wallet payment' }, 400);
      if (currentSaleType === 'preorder' && paymentMethod !== 'wallet') return json({ error: 'Preorder products require Wallet payment' }, 400);
      if (currentSaleType === 'cod' && paymentMethod !== 'cod') return json({ error: 'COD products require Cash on delivery' }, 400);
      let unitPrice = Number(product.discounted_price ?? product.original_price);
      let stockTable = 'products';
      let stockColumn = 'book_id';
      let stockId = productId;
      if (variationId !== null) {
        const variation = await db.execute({ sql: 'SELECT price, stock_quantity FROM product_variations WHERE variation_id = ? AND product_id = ?', args: [variationId, productId] });
        if (!variation.rows.length) return json({ error: `${product.title} variation not found` }, 404);
        unitPrice = Number(variation.rows[0].price);
        stockTable = 'product_variations'; stockColumn = 'variation_id'; stockId = variationId;
      } else if (Number(product.stock_quantity || 0) < quantity) return json({ error: `${product.title} has insufficient stock` }, 400);
      if (!Number.isFinite(unitPrice) || unitPrice < 0) return json({ error: `${product.title} has an invalid price` }, 400);
      const subtotal = unitPrice * quantity;
      const depositPerUnit = currentSaleType === 'preorder' ? Number(product.preorder_deposit_amount || 0) : currentSaleType === 'cod' ? Number(product.cod_deposit_amount || 0) : unitPrice;
      if (!Number.isFinite(depositPerUnit) || depositPerUnit < 0 || depositPerUnit > unitPrice) return json({ error: `${product.title} has an invalid advance payment` }, 400);
      const sellerShipping = Number(product.free_shipping) ? 0 : Number(product.estimated_shipping_fee || 0);
      if (!Number.isFinite(sellerShipping) || sellerShipping < 0) return json({ error: `${product.title} has an invalid shipping fee` }, 400);
      if (!shippingBySeller.has(product.store_seller_id)) shippingBySeller.set(product.store_seller_id, sellerShipping);
      prepared.push({ product, productId, variationId, quantity, stockTable, stockColumn, stockId, subtotal, amountDueNow: depositPerUnit * quantity, sellerShipping });
      merchandiseTotal += subtotal;
      amountDueNowTotal += depositPerUnit * quantity;
    }

    const buyer = await db.execute({ sql: 'SELECT wallet_balance FROM users WHERE user_id = ?', args: [claimId(claims)] });
    if (!buyer.rows.length) return json({ error: 'Buyer account not found' }, 404);
    const shippingEstimateTotal = [...shippingBySeller.values()].reduce((sum, value) => sum + value, 0);
    if (paymentMethod === 'wallet') amountDueNowTotal += shippingEstimateTotal;
    if (amountDueNowTotal > 0 && Number(buyer.rows[0].wallet_balance || 0) < amountDueNowTotal) return json({ error: 'Insufficient wallet balance' }, 400);
    const orderIds = [];
    const stockReservations = [];
    try {
      for (const entry of prepared) {
        const reserved = await db.execute({ sql: `UPDATE ${entry.stockTable} SET stock_quantity = stock_quantity - ? WHERE ${entry.stockColumn} = ? AND stock_quantity >= ?`, args: [entry.quantity, entry.stockId, entry.quantity] });
        if (!reserved.rowsAffected) throw new Error(`${entry.product.title} stock changed. Please try again.`);
        stockReservations.push(entry);
      }
      const chargedSellers = new Set();
      for (const entry of prepared) {
        const orderCount = await db.execute('SELECT COUNT(*) AS c FROM orders');
        const orderNumber = `SPZ-${Date.now()}-${String(Number(orderCount.rows[0]?.c || 0) + orderIds.length + 1).padStart(4, '0')}`;
        const firstForSeller = !chargedSellers.has(entry.product.store_seller_id);
        const shippingEstimate = firstForSeller ? shippingBySeller.get(entry.product.store_seller_id) : 0;
        chargedSellers.add(entry.product.store_seller_id);
        const amountPaidForOrder = entry.amountDueNow + (paymentMethod === 'wallet' && firstForSeller ? shippingEstimate : 0);
        const inserted = await db.execute({ sql: `INSERT INTO orders (order_number, buyer_id, seller_id, product_id, variation_id, quantity, total_amount, shipping_fee, shipping_estimate, amount_paid, commission_amount, payment_method, payment_status, shipping_address, shipping_state, shipping_district, shipping_township, p2p_friend_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, args: [orderNumber, claimId(claims), entry.product.store_seller_id, entry.productId, entry.variationId, entry.quantity, entry.subtotal, paymentMethod === 'wallet' && firstForSeller ? shippingEstimate : 0, shippingEstimate, amountPaidForOrder, entry.subtotal * commissionRate(entry.product.role, entry.subtotal), paymentMethod, paymentMethod === 'wallet' ? 'paid' : 'pending', address, String(body.shipping_state || '').trim() || null, String(body.shipping_district || '').trim() || null, String(body.shipping_township || '').trim() || null, body.p2p_friend_id || null] });
        orderIds.push(Number(inserted.lastInsertRowid));
      }
    } catch (error) {
      for (const entry of stockReservations) await db.execute({ sql: `UPDATE ${entry.stockTable} SET stock_quantity = stock_quantity + ? WHERE ${entry.stockColumn} = ?`, args: [entry.quantity, entry.stockId] });
      for (const orderId of orderIds) await db.execute({ sql: 'DELETE FROM orders WHERE order_id = ?', args: [orderId] });
      return json({ error: error.message || 'Cart checkout failed' }, 409);
    }
  if (amountDueNowTotal > 0) {
      const debited = await db.execute({ sql: 'UPDATE users SET wallet_balance = wallet_balance - ? WHERE user_id = ? AND wallet_balance >= ?', args: [amountDueNowTotal, claimId(claims), amountDueNowTotal] });
      if (!debited.rowsAffected) {
        for (const entry of stockReservations) await db.execute({ sql: `UPDATE ${entry.stockTable} SET stock_quantity = stock_quantity + ? WHERE ${entry.stockColumn} = ?`, args: [entry.quantity, entry.stockId] });
        for (const orderId of orderIds) await db.execute({ sql: 'DELETE FROM orders WHERE order_id = ?', args: [orderId] });
        return json({ error: 'Insufficient wallet balance' }, 409);
      }
      await db.execute({ sql: "INSERT INTO transactions (wallet_owner_type, wallet_owner_id, type, amount, fee, balance_after, reference_id) VALUES ('user', ?, 'purchase', ?, 0, (SELECT wallet_balance FROM users WHERE user_id = ?), ?)", args: [claimId(claims), -amountDueNowTotal, claimId(claims), orderIds.join(',')] });
    }
    if (paymentMethod === 'cod') {
      for (const entry of prepared) await addCodCommission(db, entry.product.store_seller_id, entry.subtotal * commissionRate(entry.product.role, entry.subtotal));
    }
    const orderGrandTotal = merchandiseTotal + shippingEstimateTotal;
    return json({ success: true, order_ids: orderIds, merchandise_total: merchandiseTotal, shipping_total: shippingEstimateTotal, shipping_estimate_total: shippingEstimateTotal, total: orderGrandTotal, amount_paid: amountDueNowTotal, remaining_due_on_delivery: Math.max(0, orderGrandTotal - amountDueNowTotal), payment_method: paymentMethod, sale_type: saleType });
  }

  const orderStatusMatch = path.match(/^\/api\/orders\/(\d+)\/status$/);
  if (request.method === 'POST' && orderStatusMatch) {
    const claims = await sellerClaims(request, env, ['publisher', 'bookstore', 'commission_store']);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const orderId = Number(orderStatusMatch[1]);
    const body = await readJson(request);
    const nextStatus = String(body?.status || '').trim();
    if (!ORDER_STATUSES.includes(nextStatus)) return json({ error: 'Invalid order status' }, 400);
    const current = await db.execute({ sql: 'SELECT * FROM orders WHERE order_id = ? AND seller_id = ?', args: [orderId, claimId(claims)] });
    if (!current.rows.length) return json({ error: 'Order not found' }, 404);
    const order = current.rows[0];
    if (!ORDER_TRANSITIONS[order.order_status]?.includes(nextStatus)) return json({ error: `Cannot change order from ${order.order_status} to ${nextStatus}` }, 409);
    const now = new Date().toISOString();
    const fields = ['order_status = ?', 'updated_at = datetime(\'now\')'];
    const args = [nextStatus];
    if (nextStatus === 'approved') { fields.push('accepted_at = ?'); args.push(now); }
    if (nextStatus === 'shipping') { fields.push('shipped_at = ?', 'tracking_number = ?'); args.push(now, String(body?.tracking_number || '').trim() || null); }
    if (nextStatus === 'delivered') { fields.push('delivered_at = ?'); args.push(now); }
    if (nextStatus === 'cancelled') {
      fields.push('cancelled_at = ?', 'cancellation_reason = ?');
      args.push(now, String(body?.reason || '').trim() || 'Seller cancelled the order');
      const stockTable = order.variation_id ? 'product_variations' : 'products';
      const stockColumn = order.variation_id ? 'variation_id' : 'book_id';
      const stockId = order.variation_id || order.product_id;
      await db.execute({ sql: `UPDATE ${stockTable} SET stock_quantity = stock_quantity + ? WHERE ${stockColumn} = ?`, args: [order.quantity, stockId] });
      if (order.payment_status === 'paid' && Number(order.amount_paid) > 0) {
        await db.execute({ sql: 'UPDATE users SET wallet_balance = wallet_balance + ? WHERE user_id = ?', args: [order.amount_paid, order.buyer_id] });
        await db.execute({ sql: "INSERT INTO transactions (wallet_owner_type, wallet_owner_id, type, amount, fee, balance_after, reference_id) VALUES ('user', ?, 'refund', ?, 0, (SELECT wallet_balance FROM users WHERE user_id = ?), ?)", args: [order.buyer_id, order.amount_paid, order.buyer_id, order.order_number] });
        fields.push("payment_status = 'refunded'");
      }
    }
    args.push(orderId);
    await db.execute({ sql: `UPDATE orders SET ${fields.join(', ')} WHERE order_id = ?`, args });
    return json({ success: true, order_id: orderId, order_status: nextStatus });
  }

  const deliveryMatch = path.match(/^\/api\/orders\/(\d+)\/confirm-delivery$/);
  if (request.method === 'POST' && deliveryMatch) {
    const claims = await buyerClaims(request, env);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const orderId = Number(deliveryMatch[1]);
    const current = await db.execute({ sql: 'SELECT order_status, order_number FROM orders WHERE order_id = ? AND buyer_id = ?', args: [orderId, claimId(claims)] });
    if (!current.rows.length) return json({ error: 'Order not found' }, 404);
    if (current.rows[0].order_status !== 'delivered') return json({ error: 'Only delivered orders can be confirmed' }, 409);
    let proof = null;
    const contentType = request.headers.get('content-type') || '';
    if (contentType.includes('multipart/form-data')) {
      const form = await request.formData();
      const file = form.get('proof');
      if (file && typeof file.arrayBuffer === 'function') {
        const uploaded = await putImage(env, file, `private/order-proofs/${current.rows[0].order_number}`, 'delivery-proof');
        proof = uploaded.key;
      }
    } else {
      const body = await readJson(request);
      proof = String(body?.proof || '').trim() || null;
    }
    await db.execute({ sql: "UPDATE orders SET buyer_delivery_confirmed_at = datetime('now'), buyer_delivery_proof = ?, updated_at = datetime('now') WHERE order_id = ? AND buyer_id = ?", args: [proof, orderId, claimId(claims)] });
    return json({ success: true, order_id: orderId, confirmed: true, proof_key: proof });
  }

  if (request.method === 'GET' && path === '/api/admin/withdrawals') {
    const claims = await sellerClaims(request, env, ['admin']);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const status = url.searchParams.get('status');
    const args = []; let sql = 'SELECT * FROM withdrawal_requests';
    if (status && ['pending', 'approved', 'paid', 'rejected'].includes(status)) { sql += ' WHERE status = ?'; args.push(status); }
    sql += ' ORDER BY requested_at DESC, withdrawal_id DESC LIMIT 200';
    const result = await db.execute({ sql, args });
    return json(result.rows);
  }

  const withdrawalReviewMatch = path.match(/^\/api\/admin\/withdrawals\/(\d+)\/review$/);
  if (request.method === 'POST' && withdrawalReviewMatch) {
    const claims = await sellerClaims(request, env, ['admin']);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const withdrawalId = Number(withdrawalReviewMatch[1]);
    const body = await readJson(request);
    const nextStatus = String(body?.status || '').trim();
    if (!['approved', 'paid', 'rejected'].includes(nextStatus)) return json({ error: 'Review status must be approved, paid, or rejected' }, 400);
    const result = await db.execute({ sql: 'SELECT * FROM withdrawal_requests WHERE withdrawal_id = ?', args: [withdrawalId] });
    if (!result.rows.length) return json({ error: 'Withdrawal not found' }, 404);
    const withdrawal = result.rows[0];
    if (nextStatus === 'approved' && withdrawal.status !== 'pending') return json({ error: 'Only pending withdrawals can be approved' }, 409);
    if (nextStatus === 'paid' && withdrawal.status !== 'approved') return json({ error: 'Only approved withdrawals can be marked paid' }, 409);
    if (nextStatus === 'rejected' && !['pending', 'approved'].includes(withdrawal.status)) return json({ error: 'This withdrawal cannot be rejected now' }, 409);
    if (nextStatus === 'rejected') {
      const table = withdrawal.owner_type === 'user' ? 'users' : 'sellers';
      const idColumn = withdrawal.owner_type === 'user' ? 'user_id' : 'seller_id';
      await db.execute({ sql: `UPDATE ${table} SET ${withdrawal.source_balance} = ${withdrawal.source_balance} + ? WHERE ${idColumn} = ?`, args: [withdrawal.amount, withdrawal.owner_id] });
      await db.execute({ sql: `INSERT INTO transactions (wallet_owner_type, wallet_owner_id, type, amount, fee, balance_after, reference_id) VALUES (?, ?, 'refund', ?, 0, (SELECT ${withdrawal.source_balance} FROM ${table} WHERE ${idColumn} = ?), ?)`, args: [withdrawal.owner_type, withdrawal.owner_id, withdrawal.amount, withdrawal.owner_id, `WD#${withdrawalId}`] });
    }
    const paidSql = nextStatus === 'paid' ? ", paid_at = datetime('now')" : '';
    await db.execute({ sql: `UPDATE withdrawal_requests SET status = ?, admin_note = ?, admin_reference = ?, reviewed_at = datetime('now')${paidSql}${nextStatus === 'rejected' ? ", rejected_at = datetime('now')" : ''} WHERE withdrawal_id = ?`, args: [nextStatus, String(body?.admin_note || '').trim() || null, String(body?.admin_reference || '').trim() || null, withdrawalId] });
    return json({ success: true, withdrawal_id: withdrawalId, status: nextStatus });
  }

  if (request.method === 'GET' && path === '/api/seller/commission/current') {
    const claims = await sellerClaims(request, env, ['publisher', 'bookstore', 'commission_store']);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const result = await db.execute({ sql: 'SELECT * FROM monthly_cod_commissions WHERE seller_id = ? ORDER BY period_start DESC LIMIT 12', args: [claimId(claims)] });
    return json(result.rows);
  }

  if (request.method === 'POST' && path === '/api/seller/commission/pay') {
    const claims = await sellerClaims(request, env, ['publisher', 'bookstore', 'commission_store']);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const body = await readJson(request);
    const monthlyId = Number(body?.monthly_id);
    const amount = positiveAmount(body?.amount);
    const provider = String(body?.wallet_provider || '').toLowerCase();
    const reference = String(body?.reference || '').trim();
    if (!Number.isSafeInteger(monthlyId) || !amount || !['kpay', 'wavepay', 'ayapay'].includes(provider) || !reference) return json({ error: 'Monthly commission, amount, wallet provider, and reference are required' }, 400);
    const monthly = await db.execute({ sql: 'SELECT * FROM monthly_cod_commissions WHERE monthly_id = ? AND seller_id = ?', args: [monthlyId, claimId(claims)] });
    if (!monthly.rows.length) return json({ error: 'Commission period not found' }, 404);
    const row = monthly.rows[0];
    if (!['unpaid', 'rejected'].includes(row.status) || amount < Number(row.commission_amount)) return json({ error: 'Invalid commission amount or status' }, 409);
    const inserted = await db.execute({ sql: "INSERT INTO monthly_cod_payment_submissions (seller_id, monthly_id, amount, payment_method, wallet_provider, reference, note) VALUES (?, ?, ?, 'external_wallet', ?, ?, ?)", args: [claimId(claims), monthlyId, amount, provider, reference, String(body?.note || '').trim() || null] });
    await db.execute({ sql: "UPDATE monthly_cod_commissions SET status = 'submitted', payment_method = 'external_wallet', payment_submission_id = ?, updated_at = datetime('now') WHERE monthly_id = ?", args: [inserted.lastInsertRowid, monthlyId] });
    return json({ success: true, submission_id: inserted.lastInsertRowid, status: 'submitted' });
  }

  if (request.method === 'GET' && path === '/api/admin/commission-submissions') {
    const claims = await sellerClaims(request, env, ['admin']);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const result = await db.execute({ sql: 'SELECT s.*, u.store_name FROM monthly_cod_payment_submissions s JOIN sellers u ON u.seller_id = s.seller_id WHERE s.status = \'pending\' ORDER BY s.submitted_at ASC LIMIT 200' });
    return json(result.rows);
  }

  const commissionReviewMatch = path.match(/^\/api\/admin\/commission-submissions\/(\d+)\/review$/);
  if (request.method === 'POST' && commissionReviewMatch) {
    const claims = await sellerClaims(request, env, ['admin']);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const submissionId = Number(commissionReviewMatch[1]);
    const body = await readJson(request);
    const nextStatus = String(body?.status || '').trim();
    if (!['approved', 'rejected'].includes(nextStatus)) return json({ error: 'Status must be approved or rejected' }, 400);
    const submission = await db.execute({ sql: 'SELECT * FROM monthly_cod_payment_submissions WHERE submission_id = ? AND status = \'pending\'', args: [submissionId] });
    if (!submission.rows.length) return json({ error: 'Pending submission not found' }, 404);
    const row = submission.rows[0];
    await db.execute({ sql: `UPDATE monthly_cod_payment_submissions SET status = ?, admin_note = ?, verified_at = datetime('now') WHERE submission_id = ?`, args: [nextStatus, String(body?.admin_note || '').trim() || null, submissionId] });
    await db.execute({ sql: `UPDATE monthly_cod_commissions SET status = ?, updated_at = datetime('now')${nextStatus === 'approved' ? ", paid_at = datetime('now')" : ''} WHERE monthly_id = ?`, args: [nextStatus === 'approved' ? 'paid' : 'rejected', row.monthly_id] });
    return json({ success: true, submission_id: submissionId, status: nextStatus });
  }

  const receiptMatch = path.match(/^\/api\/orders\/(?:buyer\/)?(\d+)\/receipt$/);
  if (request.method === 'GET' && receiptMatch) {
    const claims = await accountClaims(request, env);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const orderId = Number(receiptMatch[1]);
    const result = await db.execute({ sql: `SELECT o.*, p.title, p.author_name, p.images, s.store_name FROM orders o LEFT JOIN products p ON p.book_id = o.product_id LEFT JOIN sellers s ON s.seller_id = o.seller_id WHERE o.order_id = ?`, args: [orderId] });
    if (!result.rows.length) return json({ error: 'Order not found' }, 404);
    const order = result.rows[0];
    const allowed = claims.role === 'admin' || (claims.role === 'buyer' && Number(order.buyer_id) === claimId(claims)) || (['publisher', 'bookstore', 'commission_store'].includes(claims.role) && Number(order.seller_id) === claimId(claims));
    if (!allowed) return json({ error: 'Forbidden' }, 403);
    return json({ receipt: order, verification_code: `SPZ-${order.order_number}` });
  }

  if (request.method === 'GET' && (path === '/api/orders' || path === '/api/orders/buyer' || path === '/api/orders/seller')) {
    const claims = await accountClaims(request, env);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    if (claims.role === 'buyer') {
      const result = await db.execute({ sql: `SELECT o.*, p.title, p.images, s.store_name FROM orders o LEFT JOIN products p ON p.book_id = o.product_id LEFT JOIN sellers s ON s.seller_id = o.seller_id WHERE o.buyer_id = ? ORDER BY o.created_at DESC, o.order_id DESC LIMIT 100`, args: [claimId(claims)] });
      return json(result.rows);
    }
    if (!['publisher', 'bookstore', 'commission_store'].includes(claims.role)) return json({ error: 'Forbidden' }, 403);
    const result = await db.execute({ sql: `SELECT o.*, p.title, p.images, u.name AS buyer_name, u.phone AS buyer_phone FROM orders o LEFT JOIN products p ON p.book_id = o.product_id LEFT JOIN users u ON u.user_id = o.buyer_id WHERE o.seller_id = ? ORDER BY o.created_at DESC, o.order_id DESC LIMIT 100`, args: [claimId(claims)] });
    return json(result.rows);
  }

  if (request.method === 'GET' && path === '/api/orders/seller/analytics') {
    const claims = await sellerClaims(request, env, ['publisher', 'bookstore', 'commission_store']);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const sellerId = claimId(claims);
    const paidWhere = `o.seller_id = ? AND o.payment_status = 'paid' AND o.order_status != 'cancelled'`;
    const [daily, weekly, kpis, topProducts, inventory] = await Promise.all([
      db.execute({ sql: `SELECT date(o.created_at) AS label, SUM(o.total_amount) AS sales FROM orders o WHERE ${paidWhere} AND date(o.created_at) >= date('now','-29 day') GROUP BY date(o.created_at) ORDER BY label`, args: [sellerId] }),
      db.execute({ sql: `SELECT strftime('%Y-%W', o.created_at) AS label, SUM(o.total_amount) AS sales FROM orders o WHERE ${paidWhere} AND date(o.created_at) >= date('now','-90 day') GROUP BY strftime('%Y-%W', o.created_at) ORDER BY label`, args: [sellerId] }),
      db.execute({ sql: `SELECT CASE WHEN date(o.created_at) >= date('now','start of month') THEN 'month' WHEN date(o.created_at) >= date('now','-6 day') THEN 'week' ELSE 'today' END AS period, COUNT(*) AS orders, COALESCE(SUM(o.total_amount),0) AS revenue, COALESCE(AVG(o.total_amount),0) AS aov FROM orders o WHERE ${paidWhere} AND date(o.created_at) >= date('now','start of month','-1 month') GROUP BY period`, args: [sellerId] }),
      db.execute({ sql: `SELECT p.title, SUM(o.quantity) AS quantity FROM orders o LEFT JOIN products p ON p.book_id = o.product_id WHERE ${paidWhere} GROUP BY o.product_id ORDER BY quantity DESC LIMIT 5`, args: [sellerId] }),
      db.execute({ sql: 'SELECT title, stock_quantity FROM products WHERE seller_id = ? AND is_active = 1 AND stock_quantity <= 5 ORDER BY stock_quantity, title', args: [sellerId] })
    ]);
    const periodKpis = { month: {}, week: {}, today: {} };
    for (const row of kpis.rows) periodKpis[row.period] = { orders: Number(row.orders || 0), revenue: Number(row.revenue || 0), aov: Number(row.aov || 0), conversion_rate: 0, visitors: 0 };
    return json({ daily: daily.rows.map((row) => ({ ...row, sales: Number(row.sales || 0) })), weekly: weekly.rows.map((row) => ({ ...row, sales: Number(row.sales || 0) })), kpis: periodKpis, top_products: topProducts.rows.map((row) => ({ ...row, quantity: Number(row.quantity || 0) })), inventory: { low_stock: inventory.rows.filter((row) => Number(row.stock_quantity) > 0), out_of_stock: inventory.rows.filter((row) => Number(row.stock_quantity) === 0) } });
  }

  if (request.method === 'GET' && path === '/api/orders/seller/sales-report') {
    const claims = await sellerClaims(request, env, ['publisher', 'bookstore', 'commission_store']);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    const from = url.searchParams.get('date_from') || '0000-01-01';
    const to = url.searchParams.get('date_to') || '9999-12-31';
    const result = await db.execute({ sql: `SELECT date(o.created_at) AS sale_date, o.order_number, p.title, p.author_name, u.name AS buyer_name, o.quantity, o.total_amount FROM orders o LEFT JOIN products p ON p.book_id = o.product_id LEFT JOIN users u ON u.user_id = o.buyer_id WHERE o.seller_id = ? AND o.payment_status = 'paid' AND o.order_status != 'cancelled' AND date(o.created_at) BETWEEN ? AND ? ORDER BY o.created_at DESC`, args: [claimId(claims), from, to] });
    return json({ date_from: from, date_to: to, rows: result.rows, total: result.rows.reduce((sum, row) => sum + Number(row.total_amount || 0), 0) });
  }

  if (request.method === 'POST' && path === '/api/products') {
    const claims = await sellerClaims(request, env, ['publisher', 'bookstore', 'commission_store']);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    if (!env.ASSETS) return json({ error: 'R2 storage is not configured' }, 503);
    const form = await request.formData();
    const title = String(form.get('title') || '').trim();
    const authorName = String(form.get('author_name') || '').trim() || null;
    const categoryId = form.get('category_id') ? Number(form.get('category_id')) : null;
    const saleType = String(form.get('sale_type') || 'prepaid');
    const originalPrice = numberField(form, 'original_price', Number.NaN);
    const discountedPrice = form.get('discounted_price') === null || form.get('discounted_price') === '' ? originalPrice : numberField(form, 'discounted_price', Number.NaN);
    const stockQuantity = intField(form, 'stock_quantity', 0);
    const preorderDeposit = numberField(form, 'preorder_deposit_amount', 0);
    const codDeposit = numberField(form, 'cod_deposit_amount', 0);
    const freeShipping = Number(form.get('free_shipping') || 0) ? 1 : 0;
    if (!title || !['preorder', 'prepaid', 'cod'].includes(saleType) || !Number.isFinite(originalPrice) || originalPrice < 0 || !Number.isFinite(discountedPrice) || discountedPrice < 0 || !Number.isInteger(stockQuantity) || stockQuantity < 0 || preorderDeposit < 0 || codDeposit < 0) {
      return json({ error: 'Sale type, prices, and stock must be valid.' }, 400);
    }
    const preorderStart = String(form.get('preorder_start_at') || '') || null;
    const preorderEnd = String(form.get('preorder_end_at') || '') || null;
    if (saleType === 'preorder' && (!preorderStart || !preorderEnd || new Date(preorderEnd) <= new Date(preorderStart))) return json({ error: 'Preorder dates must be valid.' }, 400);
    const shipping = await db.execute({ sql: "SELECT is_no_shipping, prepay_shipping_fee FROM shipping_rates WHERE seller_id = ? AND state = 'ALL' AND city = 'ALL' AND township = 'ALL' LIMIT 1", args: [claims.id] });
    const shippingFee = Number(shipping.rows[0]?.is_no_shipping) ? 0 : Number(shipping.rows[0]?.prepay_shipping_fee ?? 5000);
    const publicId = `SPFbk#${Date.now().toString(36).toUpperCase()}${crypto.randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase()}`;
    const imageUploads = [];
    for (const file of getFormFiles(form, 'images')) imageUploads.push((await putImage(env, file, `products/${publicId}`, 'image')).url);
    const insert = await db.execute({
      sql: `INSERT INTO products (public_id, seller_id, product_type, sale_type, title, author_name, category_id,
            original_price, discounted_price, description, stock_quantity, preorder_start_at, preorder_end_at,
            preorder_deposit_amount, cod_deposit_amount, estimated_delivery_time, free_shipping,
            estimated_shipping_fee, images, approved)
            VALUES (?, ?, 'store_book', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      args: [publicId, claims.id, saleType, title, authorName, Number.isInteger(categoryId) ? categoryId : null, originalPrice, discountedPrice, String(form.get('description') || '').trim() || null, stockQuantity, preorderStart, preorderEnd, preorderDeposit, codDeposit, String(form.get('estimated_delivery_time') || '').trim() || null, freeShipping, shippingFee, JSON.stringify(imageUploads)]
    });
    const bookId = Number(insert.lastInsertRowid);
    if (!Number.isSafeInteger(bookId)) throw new Error('Product ID could not be generated safely');
    let variations = [];
    const rawVariations = form.get('variations');
    if (rawVariations) {
      try { variations = JSON.parse(String(rawVariations)); } catch { return json({ error: 'Invalid variations JSON' }, 400); }
      if (!Array.isArray(variations)) return json({ error: 'Variations must be an array' }, 400);
    }
    let imageMap = [];
    const rawImageMap = form.get('variation_image_map');
    if (rawImageMap) {
      try { imageMap = JSON.parse(String(rawImageMap)); } catch { return json({ error: 'Invalid variation image map' }, 400); }
    }
    const variationFiles = getFormFiles(form, 'variation_images');
    let imageOffset = 0;
    for (let index = 0; index < variations.length; index += 1) {
      const variation = variations[index] || {};
      const name = String(variation.name || '').trim();
      const price = Number(variation.price);
      const stock = Number(variation.stock);
      if (!name || !Number.isFinite(price) || price < 0 || !Number.isInteger(stock) || stock < 0) return json({ error: 'Invalid product variation' }, 400);
      const imageCount = Number(imageMap[index] || 0);
      const variationUrls = [];
      for (const file of variationFiles.slice(imageOffset, imageOffset + imageCount)) variationUrls.push((await putImage(env, file, `products/${publicId}/variations`, `variation-${index + 1}`)).url);
      imageOffset += imageCount;
      await db.execute({ sql: 'INSERT INTO product_variations (product_id, variation_name, price, stock_quantity, images) VALUES (?, ?, ?, ?, ?)', args: [bookId, name, price, stock, JSON.stringify(variationUrls)] });
    }
    return json({ success: true, book_id: bookId, public_id: publicId, images: imageUploads });
  }

  if (request.method === 'PATCH' && path === '/api/store/profile') {
    const claims = await sellerClaims(request, env, ['publisher', 'bookstore', 'commission_store']);
    if (!claims) return json({ error: 'Unauthorized' }, 401);
    if (!env.ASSETS) return json({ error: 'R2 storage is not configured' }, 503);
    const form = await request.formData();
    const name = String(form.get('name') || '').trim();
    const email = String(form.get('email') || '').trim();
    const storeName = String(form.get('store_name') || '').trim();
    if (!name || !storeName || name.length > 120 || storeName.length > 160 || email.length > 160) return json({ error: 'Owner name and store name are required' }, 400);
    const current = await db.execute({ sql: 'SELECT logo, banner FROM sellers WHERE seller_id = ?', args: [claims.id] });
    if (!current.rows.length) return json({ error: 'Store not found' }, 404);
    const logoFile = getFormFiles(form, 'logo')[0];
    const bannerFile = getFormFiles(form, 'banner')[0];
    const logo = logoFile ? (await putImage(env, logoFile, `stores/${claims.id}`, 'logo')).url : current.rows[0].logo || null;
    const banner = bannerFile ? (await putImage(env, bannerFile, `stores/${claims.id}`, 'banner')).url : current.rows[0].banner || null;
    await db.execute({ sql: "UPDATE sellers SET name = ?, email = ?, store_name = ?, logo = ?, banner = ?, updated_at = datetime('now') WHERE seller_id = ?", args: [name, email || null, storeName, logo, banner, claims.id] });
    return json({ success: true, logo, banner });
  }

  if (request.method === 'GET' && path === '/api/products/categories/all') {
    const result = await db.execute({ sql: 'SELECT * FROM categories ORDER BY sort_order, category_id' });
    return json(result.rows);
  }

  if (request.method === 'GET' && path === '/api/products/banners') {
    const result = await db.execute({
      sql: `SELECT banner_id, title, subtitle, image_url, target_link
            FROM banners WHERE COALESCE(is_active, 1) = 1
            ORDER BY sort_order, created_at DESC`
    });
    return json(result.rows);
  }

  if (request.method === 'GET' && path === '/api/products') {
    const category = url.searchParams.get('category');
    const search = url.searchParams.get('search');
    const sort = url.searchParams.get('sort') || 'newest';
    const type = url.searchParams.get('type');
    const sellerId = url.searchParams.get('seller_id');
    const page = toPositiveInt(url.searchParams.get('page'), 1, 100000);
    const limit = toPositiveInt(url.searchParams.get('limit'), 20, 100);
    const args = [];
    let sql = `SELECT p.*, s.store_name, s.public_id AS seller_public_id,
                      s.is_open AS store_is_open, s.accepting_orders AS store_accepting_orders,
                      s.reply_time_minutes, s.reply_time_text, s.closed_message,
                      s.auto_reply_message, c.name AS category_name
               FROM products p
               LEFT JOIN sellers s ON p.seller_id = s.seller_id
               LEFT JOIN categories c ON p.category_id = c.category_id
               WHERE p.is_active = 1 AND (p.approved = 1 OR p.product_type = 'store_book')`;
    if (category) { sql += ' AND c.slug = ?'; args.push(category); }
    if (type) { sql += ' AND p.product_type = ?'; args.push(type); }
    if (sellerId) { sql += ' AND p.seller_id = ?'; args.push(sellerId); }
    if (search) { sql += ' AND (p.title LIKE ? OR p.author_name LIKE ?)'; args.push(`%${search}%`, `%${search}%`); }
    if (sort === 'price_low') sql += ' ORDER BY p.discounted_price ASC';
    else if (sort === 'price_high') sql += ' ORDER BY p.discounted_price DESC';
    else if (sort === 'popular') sql += ' ORDER BY p.view_count DESC';
    else sql += ' ORDER BY p.created_at DESC';
    sql += ' LIMIT ? OFFSET ?';
    args.push(limit, (page - 1) * limit);
    const result = await db.execute({ sql, args });
    return json(result.rows);
  }

  const publicShopMatch = path.match(/^\/api\/store\/public\/([^/]+)$/);
  if (request.method === 'GET' && publicShopMatch) {
    const identifier = decodeURIComponent(publicShopMatch[1]);
    const seller = await db.execute({
      sql: `SELECT seller_id, public_id, store_name, logo, banner, role, is_open,
                   accepting_orders, reply_time_text, closed_message, auto_reply_message
            FROM sellers WHERE (seller_id = ? OR public_id = ?) AND is_visible = 1`,
      args: [identifier, identifier]
    });
    if (!seller.rows.length) return json({ error: 'Shop not found' }, 404);
    const shop = seller.rows[0];
    const products = await db.execute({
      sql: `SELECT p.book_id, p.public_id, p.title, p.author_name, p.original_price,
                   p.discounted_price, p.stock_quantity, p.images, p.view_count,
                   p.product_type, c.name AS category_name
            FROM products p LEFT JOIN categories c ON p.category_id = c.category_id
            WHERE p.seller_id = ? AND p.is_active = 1
              AND (p.approved = 1 OR p.product_type = 'store_book')
            ORDER BY p.created_at DESC`,
      args: [shop.seller_id]
    });
    return json({ shop, products: products.rows });
  }

  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(request, env) {
    try {
      return withCors(await handle(request, env));
    } catch (error) {
      console.error('Worker request failed', error);
      return withCors(json({ error: 'Internal server error' }, 500));
    }
  }
};
