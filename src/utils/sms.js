// ══════════════════════════════════════════════════════════════
// utils/sms.js — every SMS the system sends goes through here.
//
// Settings live in the DB (Administration → SMS Settings, table
// system_settings) so each client sets its own provider, keys and sender
// without touching the server; the old .env variables still work as a
// fallback (SMS_PROVIDER, BEEM_API_KEY, …).
//
// Providers: beem (Beem Africa) · africastalking · nextsms · twilio
// Categories (each can be switched on/off):
//   otp            login verification codes
//   password_reset password reset link
//   approvals      a document is waiting for YOUR step (requisition, LPO,
//                  payment, invoice, site fund, approval levels)
//   letters        letters to sign / forwarded / signed / follow-ups
//   events         calendar events and reminders
//   payments       a technician is told he has been paid
//   other          any other notification
// Every attempt is written to sms_logs. sendSms() never throws.
// ══════════════════════════════════════════════════════════════
const crypto = require('crypto');
const { sequelize } = require('../config/database');
const settings = require('../services/systemSettings');

const CATEGORIES = {
  otp: { label: 'Login verification codes (OTP)', default: true },
  password_reset: { label: 'Password reset link', default: true },
  approvals: { label: 'Documents waiting for your action (requisitions, LPOs, payments, invoices, site fund, approvals)', default: true },
  letters: { label: 'Letters — to sign, forwarded, signed, follow-ups', default: true },
  payments: { label: 'Technicians: "you have been paid" confirmation', default: true },
  events: { label: 'Calendar events and reminders', default: false },
  other: { label: 'Other notifications', default: false },
};

/** notification type → SMS category */
function categoryForNotification(type = '') {
  if (/^workflow|site_fund|approval/.test(type)) return 'approvals';
  if (/^letter/.test(type)) return 'letters';
  if (/^event|deadline|reminder/.test(type)) return 'events';
  return 'other';
}

async function config() {
  const s = await settings.getAll().catch(() => ({}));
  const pick = (k, env) => (s[k] !== undefined && s[k] !== null && s[k] !== '' ? s[k] : process.env[env] || '');
  return {
    provider: (pick('sms_provider', 'SMS_PROVIDER') || '').toLowerCase(),
    sender: pick('sms_sender_id', 'SMS_SENDER_ID'),
    countryCode: (pick('sms_country_code', 'SMS_DEFAULT_COUNTRY_CODE') || '255').replace(/\D/g, ''),
    beemKey: pick('sms_beem_api_key', 'BEEM_API_KEY'),
    beemSecret: pick('sms_beem_secret', 'BEEM_SECRET_KEY'),
    atUsername: pick('sms_at_username', 'AT_USERNAME'),
    atApiKey: pick('sms_at_api_key', 'AT_API_KEY'),
    nextUser: pick('sms_nextsms_username', 'NEXTSMS_USERNAME'),
    nextPass: pick('sms_nextsms_password', 'NEXTSMS_PASSWORD'),
    twilioSid: pick('sms_twilio_sid', 'TWILIO_ACCOUNT_SID'),
    twilioToken: pick('sms_twilio_token', 'TWILIO_AUTH_TOKEN'),
    twilioFrom: pick('sms_twilio_from', 'TWILIO_FROM'),
    otpLogin: (s.sms_otp_login ?? process.env.OTP_LOGIN_ENABLED ?? 'false') === 'true',
    categories: Object.fromEntries(Object.entries(CATEGORIES).map(([k, c]) => [k, s[`sms_cat_${k}`] === undefined || s[`sms_cat_${k}`] === null ? c.default : s[`sms_cat_${k}`] === 'true'])),
  };
}

/** "0712 345 678" → "255712345678"; "+255712345678" → "255712345678" */
function normalisePhone(raw, cc = '255') {
  if (!raw) return null;
  let p = String(raw).trim().replace(/[\s\-()]/g, '');
  if (p.startsWith('+')) p = p.slice(1);
  if (p.startsWith('00')) p = p.slice(2);
  if (p.startsWith('0')) p = cc + p.slice(1);
  p = p.replace(/\D/g, '');
  return p.length >= 9 ? p : null;
}

const read = async (res) => { const t = await res.text(); return { ok: res.ok, status: res.status, text: t }; };

const PROVIDERS = {
  async beem(c, phone, message) {
    if (!c.beemKey || !c.beemSecret) return { ok: false, error: 'Beem API key / secret not set' };
    const r = await read(await fetch('https://apisms.beem.africa/v1/send', {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${c.beemKey}:${c.beemSecret}`).toString('base64')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_addr: c.sender || 'INFO', encoding: 0, message, recipients: [{ recipient_id: 1, dest_addr: phone }] }),
    }));
    return r.ok ? { ok: true, raw: r.text } : { ok: false, error: `Beem HTTP ${r.status}: ${r.text.slice(0, 300)}` };
  },
  async africastalking(c, phone, message) {
    if (!c.atUsername || !c.atApiKey) return { ok: false, error: "Africa's Talking username / API key not set" };
    const host = c.atUsername === 'sandbox' ? 'https://api.sandbox.africastalking.com' : 'https://api.africastalking.com';
    const body = new URLSearchParams({ username: c.atUsername, to: `+${phone}`, message });
    if (c.sender) body.set('from', c.sender);
    const r = await read(await fetch(`${host}/version1/messaging`, {
      method: 'POST', headers: { apiKey: c.atApiKey, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body,
    }));
    if (!r.ok) return { ok: false, error: `Africa's Talking HTTP ${r.status}: ${r.text.slice(0, 300)}` };
    try {
      const rec = JSON.parse(r.text)?.SMSMessageData?.Recipients?.[0];
      if (rec && !/success/i.test(rec.status)) return { ok: false, error: `Africa's Talking: ${rec.status}` };
    } catch { /* keep ok */ }
    return { ok: true, raw: r.text };
  },
  async nextsms(c, phone, message) {
    if (!c.nextUser || !c.nextPass) return { ok: false, error: 'NextSMS username / password not set' };
    const r = await read(await fetch('https://messaging-service.co.tz/api/sms/v1/text/single', {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${c.nextUser}:${c.nextPass}`).toString('base64')}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ from: c.sender || 'N-SMS', to: phone, text: message }),
    }));
    return r.ok ? { ok: true, raw: r.text } : { ok: false, error: `NextSMS HTTP ${r.status}: ${r.text.slice(0, 300)}` };
  },
  async twilio(c, phone, message) {
    if (!c.twilioSid || !c.twilioToken) return { ok: false, error: 'Twilio SID / token not set' };
    const r = await read(await fetch(`https://api.twilio.com/2010-04-01/Accounts/${c.twilioSid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${c.twilioSid}:${c.twilioToken}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: `+${phone}`, From: c.twilioFrom || c.sender, Body: message }),
    }));
    return r.ok ? { ok: true, raw: r.text } : { ok: false, error: `Twilio HTTP ${r.status}: ${r.text.slice(0, 300)}` };
  },
};

let logReady = null;
function ensureLogTable() {
  logReady ||= sequelize.query(`
    CREATE TABLE IF NOT EXISTS sms_logs (
      id CHAR(36) NOT NULL PRIMARY KEY,
      phone VARCHAR(30) NULL,
      message TEXT NULL,
      category VARCHAR(40) NULL,
      status VARCHAR(20) NOT NULL,
      provider VARCHAR(30) NULL,
      error TEXT NULL,
      userId CHAR(36) NULL,
      createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX sms_logs_created (createdAt)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`).catch((e) => { logReady = null; throw e; });
  return logReady;
}

async function log(entry) {
  try {
    await ensureLogTable();
    await sequelize.query(
      'INSERT INTO sms_logs (id, phone, message, category, status, provider, error, userId) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      { replacements: [crypto.randomUUID(), entry.phone || null, entry.message || null, entry.category || null, entry.status, entry.provider || null, entry.error || null, entry.userId || null] },
    );
  } catch (err) { console.error('sms.js: log failed —', err.message); }
}

/** is SMS of this category switched on (and a provider configured)? */
async function smsEnabled(category) {
  const c = await config();
  return !!c.provider && c.categories[category] !== false;
}

/**
 * Send one SMS. Returns { ok, provider?, error?, skipped? } and never throws.
 * @param {string} to       any local / international phone format
 * @param {string} message
 * @param {{category?: string, userId?: string, force?: boolean}} [opts]
 *        force: ignore the category switch (the admin's "Send test SMS")
 */
async function sendSms(to, message, opts = {}) {
  const category = opts.category || 'other';
  try {
    const c = await config();
    const phone = normalisePhone(to, c.countryCode);
    if (!phone) return { ok: false, skipped: true, error: `No usable phone number ("${to || ''}")` };
    if (!c.provider) { console.warn('sms.js: no SMS provider configured — skipping SMS to', phone); return { ok: false, skipped: true, error: 'SMS provider not configured' }; }
    if (!opts.force && c.categories[category] === false) return { ok: false, skipped: true, error: `SMS for "${category}" is switched off` };
    const send = PROVIDERS[c.provider];
    const text = String(message || '').replace(/\s+/g, ' ').trim().slice(0, 459); // 3 SMS parts max
    const result = send ? await send(c, phone, text) : { ok: false, error: `Unknown SMS provider "${c.provider}"` };
    await log({ phone, message: text, category, status: result.ok ? 'sent' : 'failed', provider: c.provider, error: result.error, userId: opts.userId });
    if (!result.ok) console.error('sms.js: send failed —', result.error);
    return { ...result, provider: c.provider };
  } catch (err) {
    console.error('sms.js: send threw —', err.message);
    await log({ phone: String(to || ''), message, category, status: 'failed', error: err.message, userId: opts.userId });
    return { ok: false, error: err.message };
  }
}

module.exports = { sendSms, smsEnabled, normalisePhone, config, CATEGORIES, categoryForNotification, ensureLogTable };
