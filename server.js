require('dotenv').config();
const express  = require('express');
const multer   = require('multer');
const Anthropic = require('@anthropic-ai/sdk');
const Stripe   = require('stripe');
const path     = require('path');
const fs       = require('fs');
const crypto   = require('crypto');
const { Resend } = require('resend');

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

async function sendReportEmail(toEmail, reportId) {
  if (!resend) return;
  // Security: this URL is emailed to a real inbox, so it must come only
  // from a trusted, server-configured value — never from request input
  // (query/body/headers), which an unauthenticated caller fully controls
  // and could point at a phishing domain while riding our sender identity.
  const origin = process.env.APP_URL || 'http://localhost:3000';
  const reportUrl = `${origin}/report/${reportId}`;
  const { error } = await resend.emails.send({
    from: process.env.FROM_EMAIL || 'Dr. Lyra <onboarding@resend.dev>',
    to: toEmail,
    subject: 'Your Dr. Lyra Psychological Profile is ready 🎵',
    html: `
      <div style="font-family:system-ui,sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;background:#0a0a0f;color:#e0e0e0;border-radius:16px;">
        <div style="font-size:13px;font-weight:700;letter-spacing:3px;text-transform:uppercase;color:#1DB954;margin-bottom:24px;">Dr. Lyra</div>
        <h1 style="font-size:24px;font-weight:800;color:#fff;margin:0 0 16px;line-height:1.2;">Your Spotify Psychological Profile is ready.</h1>
        <p style="font-size:15px;color:#888;line-height:1.7;margin:0 0 32px;">Dr. Lyra has decoded your music taste into a 9-section psychological portrait. Some of it will surprise you.</p>
        <a href="${reportUrl}" style="display:inline-block;padding:14px 28px;background:#1DB954;color:#000;font-weight:700;font-size:15px;border-radius:10px;text-decoration:none;">Read Your Profile →</a>
        <p style="font-size:12px;color:#444;margin-top:32px;">Or copy this link: ${reportUrl}</p>
        <p style="font-size:11px;color:#333;margin-top:8px;">For entertainment purposes only — not professional psychological advice.</p>
      </div>`,
  });
  if (error) throw new Error(error.message);
}

// ── Persistent data storage ──────────────────────────────────────────────────
const DATA_DIR       = path.join(__dirname, 'data');
const REPORTS_FILE   = path.join(DATA_DIR, 'reports.json');
const LEADS_FILE     = path.join(DATA_DIR, 'leads.json');
const SALES_FILE     = path.join(DATA_DIR, 'sales.json');
const FEEDBACK_FILE  = path.join(DATA_DIR, 'feedback.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
function readJSON(fp)    { try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return {}; } }
function writeJSON(fp,d) { fs.writeFileSync(fp, JSON.stringify(d, null, 2)); }

const app = express();
app.use(express.json());
const upload = multer({ storage: multer.memoryStorage(), limits: { files: 10, fileSize: 20 * 1024 * 1024 } });
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const stripe = process.env.STRIPE_SECRET_KEY ? Stripe(process.env.STRIPE_SECRET_KEY) : null;

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Serve only public assets, never the repository or runtime data root.
const staticOptions = { index: false, setHeaders: (res) => res.setHeader('Cache-Control', 'no-store') };
for (const directory of ['images', 'styles', 'scripts', 'videos', 'songs']) {
  app.use(`/${directory}`, express.static(path.join(__dirname, directory), staticOptions));
}
for (const file of ['design-library.html', 'example-report-2.html', 'example-report.html', 'index.html', 'landing-amber.html', 'landing-wrapped.html', 'landing.html', 'report-preview.html', 'report.html']) {
  app.get(`/${file}`, (req, res) => res.sendFile(path.join(__dirname, file), { headers: { 'Cache-Control': 'no-store' } }));
}

const NO_CACHE = { headers: { 'Cache-Control': 'no-store' } };

function pickUtm(src) {
  const raw = (src && typeof src === 'object' && src.utm && typeof src.utm === 'object') ? src.utm : (src || {});
  const out = {};
  for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']) {
    if (typeof raw[k] === 'string' && raw[k].trim()) out[k] = raw[k].trim().slice(0, 200);
  }
  return out;
}

// A completed Checkout counts as a purchase when Stripe collected the
// payment, or when a 100% promotion brought the total to $0 and the
// buyer finished (payment_status no_payment_required, status complete).
// An open or unpaid session does not.
function sessionCountsAsPaid(session) {
  return !!session
    && (session.payment_status === 'paid'
      || (session.payment_status === 'no_payment_required' && session.status === 'complete'));
}

// Dollars for the purchase event. amount_total is cents. 0 is a real
// total (100% off) and must be returned, not treated as missing.
function purchaseAmountDollars(session) {
  if (!session || typeof session.amount_total !== 'number' || !Number.isFinite(session.amount_total)) return null;
  return session.amount_total / 100;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
function utmCells(obj) {
  const s = (k) => (obj && obj[k]) ? escapeHtml(obj[k]) : '—';
  return `<td>${s('utm_source')}</td><td>${s('utm_medium')}</td><td>${s('utm_campaign')}</td><td>${s('utm_content')}</td>`;
}


app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'landing.html'), NO_CACHE));
app.get('/wrapped', (req, res) => res.sendFile(path.join(__dirname, 'landing-wrapped.html'), NO_CACHE));
app.get('/app', (req, res) => res.sendFile(path.join(__dirname, 'index.html'), NO_CACHE));
app.get('/report', (req, res) => res.sendFile(path.join(__dirname, 'report.html'), NO_CACHE));
app.get('/report/:id', (req, res) => res.sendFile(path.join(__dirname, 'report.html'), NO_CACHE));
app.get('/example', (req, res) => res.sendFile(path.join(__dirname, 'example-report.html'), NO_CACHE));
app.get('/example2', (req, res) => res.sendFile(path.join(__dirname, 'example-report-2.html'), NO_CACHE));
app.get('/design-library', (req, res) => res.sendFile(path.join(__dirname, 'design-library.html'), NO_CACHE));
// SEO song myth-busting pages
app.get('/songs/hotel-california-meaning', (req, res) => res.sendFile(path.join(__dirname, 'songs', 'hotel-california-meaning.html'), NO_CACHE));
app.get('/songs/billie-jean-meaning', (req, res) => res.sendFile(path.join(__dirname, 'songs', 'billie-jean-meaning.html'), NO_CACHE));
app.get('/songs/matadora-karol-g-meaning', (req, res) => res.sendFile(path.join(__dirname, 'songs', 'matadora-karol-g-meaning.html'), NO_CACHE));
// Short aliases
app.get('/hotel-california', (req, res) => res.redirect(301, '/songs/hotel-california-meaning'));
app.get('/billie-jean', (req, res) => res.redirect(301, '/songs/billie-jean-meaning'));
app.get('/matadora', (req, res) => res.redirect(301, '/songs/matadora-karol-g-meaning'));

// ── Report storage ────────────────────────────────────────────────────────────
app.post('/save-report', async (req, res) => {
  const { text, email } = req.body;
  if (!text || text.length < 100) return res.status(400).json({ error: 'Invalid report' });
  const id = crypto.randomBytes(18).toString('hex');
  const reports = readJSON(REPORTS_FILE);
  reports[id] = { text, email: email || null, createdAt: new Date().toISOString() };
  writeJSON(REPORTS_FILE, reports);
  res.json({ id });
  if (email) sendReportEmail(email, id).catch(err => console.error('Email error:', err));
});

app.get('/api/report/:id', (req, res) => {
  const reports = readJSON(REPORTS_FILE);
  const report  = reports[req.params.id];
  if (!report) return res.status(404).json({ error: 'Not found' });
  res.json({ text: report.text });
});

// ── Lead capture ──────────────────────────────────────────────────────────────
app.post('/submit-lead', (req, res) => {
  const { email } = req.body;
  if (!email || !email.includes('@')) return res.status(400).json({ error: 'Invalid email' });
  const utm = pickUtm(req.body);
  const leads = readJSON(LEADS_FILE);
  const existingKey = Object.keys(leads).find(k => leads[k].email === email.toLowerCase());
  if (existingKey) {
    // Keep first-touch UTMs if already set; otherwise fill from this visit.
    const cur = leads[existingKey];
    if (!cur.utm_source && utm.utm_source) {
      leads[existingKey] = { ...cur, ...utm };
      writeJSON(LEADS_FILE, leads);
    }
    return res.json({ ok: true, existing: true });
  }
  leads[Date.now()] = { email: email.toLowerCase().trim(), createdAt: new Date().toISOString(), ...utm };
  writeJSON(LEADS_FILE, leads);
  res.json({ ok: true });
});

// ── Admin (HTTP Basic Auth) ───────────────────────────────────────────────────
app.get('/admin', (req, res) => {
  const pass   = process.env.ADMIN_PASSWORD || 'drlyra2026';
  const expected = 'Basic ' + Buffer.from('admin:' + pass).toString('base64');
  if (req.headers.authorization !== expected) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Dr. Lyra Admin"');
    return res.status(401).send('Unauthorized');
  }
  const reports  = readJSON(REPORTS_FILE);
  const leads    = readJSON(LEADS_FILE);
  const sales    = readJSON(SALES_FILE);
  const feedback = readJSON(FEEDBACK_FILE);
  const rList = Object.entries(reports).sort((a,b)=>b[1].createdAt.localeCompare(a[1].createdAt)).slice(0,50);
  const lList = Object.values(leads).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  const sList = Object.values(sales).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  const fList = Object.values(feedback).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  const feedbackByReport = {};
  Object.values(feedback).forEach(f => { if (f.reportId) feedbackByReport[f.reportId] = true; });
  const rRows = rList.map(([id,r]) => `<tr><td>${r.email||'<span style="color:#ccc">—</span>'}</td><td><code>${id.slice(0,12)}…</code></td><td>${r.createdAt.slice(0,16).replace('T',' ')}</td>${utmCells(r)}<td><a href="/report/${id}" target="_blank">View</a>${feedbackByReport[id] ? ` · <a href="/admin/survey/${id}">Survey</a>` : ''}</td></tr>`).join('');
  const lRows = lList.map(l => `<tr><td>${l.email}</td><td>${l.createdAt.slice(0,16).replace('T',' ')}</td>${utmCells(l)}</tr>`).join('');
  const sRows = sList.map(s => `<tr><td>${escapeHtml(s.email||'—')}</td><td>${s.amount!=null?('$'+((s.amount||0)/100).toFixed(2)):'—'}</td><td>${s.createdAt.slice(0,16).replace('T',' ')}</td>${utmCells(s)}</tr>`).join('');
  const stars = n => '★'.repeat(n||0) + '☆'.repeat(5-(n||0));
  const fRows = fList.map(f => `<tr><td style="color:#f59e0b">${stars(f.accuracy)}</td><td>${f.section||'—'}</td><td>${f.nps??'—'}/10</td><td style="color:#888;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${f.surprise||'—'}</td><td>${f.createdAt.slice(0,16).replace('T',' ')}</td></tr>`).join('');
  const avgNps = fList.filter(f=>f.nps!=null).length ? (fList.filter(f=>f.nps!=null).reduce((s,f)=>s+f.nps,0)/fList.filter(f=>f.nps!=null).length).toFixed(1) : '—';
  res.send(`<!DOCTYPE html><html><head><title>Dr. Lyra Admin</title><style>
    *{box-sizing:border-box;margin:0;padding:0}body{font-family:system-ui;background:#f5f5f5;padding:32px;color:#333}
    h1{font-size:1.3rem;font-weight:700;margin-bottom:24px}h2{font-size:1rem;font-weight:600;margin-bottom:12px}
    .stats{display:flex;gap:20px;margin-bottom:24px;flex-wrap:wrap}.stat{background:#fff;border-radius:10px;padding:20px 28px;box-shadow:0 1px 4px rgba(0,0,0,.07)}
    .stat-n{font-size:2.2rem;font-weight:800;color:#1DB954}.stat-l{font-size:12px;color:#888;margin-top:2px}
    .card{background:#fff;border-radius:10px;padding:20px;margin-bottom:20px;box-shadow:0 1px 4px rgba(0,0,0,.07)}
    table{width:100%;border-collapse:collapse}th,td{padding:9px 12px;text-align:left;border-bottom:1px solid #f0f0f0;font-size:13px}
    th{font-size:10px;letter-spacing:1px;text-transform:uppercase;color:#aaa}a{color:#1DB954}
  </style></head><body>
  <h1>Dr. Lyra — Admin</h1>
  <nav style="margin-bottom:24px;display:flex;gap:16px"><a href="/admin">Overview</a><a href="/admin/survey">Survey Responses</a></nav>
  <div class="stats">
    <div class="stat"><div class="stat-n">${Object.keys(reports).length}</div><div class="stat-l">Reports Generated</div></div>
    <div class="stat"><div class="stat-n">${lList.length}</div><div class="stat-l">Email Leads</div></div>
    <div class="stat"><div class="stat-n">${sList.length}</div><div class="stat-l">Sales</div></div>
    <div class="stat"><div class="stat-n">${fList.length}</div><div class="stat-l">Feedback Responses</div></div>
    <div class="stat"><div class="stat-n">${avgNps}</div><div class="stat-l">Avg NPS Score</div></div>
  </div>
  ${lList.length ? `<div class="card"><h2>Email Leads</h2><table><tr><th>Email</th><th>Date</th><th>Source</th><th>Medium</th><th>Campaign</th><th>Content</th></tr>${lRows}</table></div>` : ''}
  ${sList.length ? `<div class="card"><h2>Sales</h2><table><tr><th>Email</th><th>Amount</th><th>Date</th><th>Source</th><th>Medium</th><th>Campaign</th><th>Content</th></tr>${sRows}</table></div>` : ''}
  ${rList.length ? `<div class="card"><h2>Buyers / Reports</h2><table><tr><th>Email</th><th>ID</th><th>Date</th><th>Source</th><th>Medium</th><th>Campaign</th><th>Content</th><th></th></tr>${rRows}</table></div>` : ''}
  ${fList.length ? `<div class="card"><h2>Feedback</h2><table><tr><th>Accuracy</th><th>Top Section</th><th>NPS</th><th>Surprise</th><th>Date</th></tr>${fRows}</table></div>` : ''}
  </body></html>`);
});

app.get('/admin/survey', (req, res) => {
  const pass = process.env.ADMIN_PASSWORD || 'drlyra2026';
  const expected = 'Basic ' + Buffer.from('admin:' + pass).toString('base64');
  if (req.headers.authorization !== expected) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Dr. Lyra Admin"');
    return res.status(401).send('Unauthorized');
  }
  const feedback = readJSON(FEEDBACK_FILE);
  const fList = Object.values(feedback).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  const stars = n => '★'.repeat(n||0) + '☆'.repeat(5-(n||0));
  const avgNps = fList.filter(f=>f.nps!=null).length
    ? (fList.filter(f=>f.nps!=null).reduce((s,f)=>s+f.nps,0)/fList.filter(f=>f.nps!=null).length).toFixed(1) : '—';
  const avgAcc = fList.filter(f=>f.accuracy!=null).length
    ? (fList.filter(f=>f.accuracy!=null).reduce((s,f)=>s+f.accuracy,0)/fList.filter(f=>f.accuracy!=null).length).toFixed(1) : '—';
  const fRows = fList.map(f => `<tr>
    <td style="color:#f59e0b">${stars(f.accuracy)}</td>
    <td>${f.section||'—'}</td>
    <td>${f.nps??'—'}/10</td>
    <td style="color:#555;max-width:200px;white-space:pre-wrap">${f.surprise||'—'}</td>
    <td style="color:#555;max-width:200px;white-space:pre-wrap">${f.liked||'—'}</td>
    <td style="color:#555;max-width:200px;white-space:pre-wrap">${f.improve||'—'}</td>
    <td>${f.createdAt.slice(0,16).replace('T',' ')}</td>
  </tr>`).join('');
  res.send(`<!DOCTYPE html><html><head><title>Survey — Dr. Lyra Admin</title><style>
    *{box-sizing:border-box;margin:0;padding:0}body{font-family:system-ui;background:#f5f5f5;padding:32px;color:#333}
    h1{font-size:1.3rem;font-weight:700;margin-bottom:24px}
    nav{margin-bottom:24px;display:flex;gap:16px}
    .stats{display:flex;gap:20px;margin-bottom:24px;flex-wrap:wrap}.stat{background:#fff;border-radius:10px;padding:20px 28px;box-shadow:0 1px 4px rgba(0,0,0,.07)}
    .stat-n{font-size:2.2rem;font-weight:800;color:#1DB954}.stat-l{font-size:12px;color:#888;margin-top:2px}
    .card{background:#fff;border-radius:10px;padding:20px;box-shadow:0 1px 4px rgba(0,0,0,.07)}
    table{width:100%;border-collapse:collapse}th,td{padding:9px 12px;text-align:left;border-bottom:1px solid #f0f0f0;font-size:13px;vertical-align:top}
    th{font-size:10px;letter-spacing:1px;text-transform:uppercase;color:#aaa}a{color:#1DB954}
    p.empty{color:#aaa;font-size:14px;padding:16px 0}
  </style></head><body>
  <h1>Dr. Lyra — Survey</h1>
  <nav><a href="/admin">Overview</a><a href="/admin/survey"><strong>Survey Responses</strong></a></nav>
  <div class="stats">
    <div class="stat"><div class="stat-n">${fList.length}</div><div class="stat-l">Total Responses</div></div>
    <div class="stat"><div class="stat-n">${avgAcc}/5</div><div class="stat-l">Avg Accuracy Rating</div></div>
    <div class="stat"><div class="stat-n">${avgNps}/10</div><div class="stat-l">Avg NPS Score</div></div>
  </div>
  <div class="card">
    ${fList.length
      ? `<table><tr><th>Accuracy</th><th>Top Section</th><th>NPS</th><th>Surprise</th><th>Loved Most</th><th>Improvements</th><th>Date</th></tr>${fRows}</table>`
      : `<p class="empty">No survey responses yet.</p>`}
  </div>
  </body></html>`);
});

app.get('/admin/survey/:reportId', (req, res) => {
  const pass = process.env.ADMIN_PASSWORD || 'drlyra2026';
  const expected = 'Basic ' + Buffer.from('admin:' + pass).toString('base64');
  if (req.headers.authorization !== expected) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Dr. Lyra Admin"');
    return res.status(401).send('Unauthorized');
  }
  const { reportId } = req.params;
  const feedback = readJSON(FEEDBACK_FILE);
  const f = Object.values(feedback).find(x => x.reportId === reportId);
  const reports = readJSON(REPORTS_FILE);
  const report = reports[reportId];
  const stars = n => '★'.repeat(n||0) + '☆'.repeat(5-(n||0));
  if (!f) return res.status(404).send('No survey found for this report.');
  res.send(`<!DOCTYPE html><html><head><title>Survey — Dr. Lyra Admin</title><style>
    *{box-sizing:border-box;margin:0;padding:0}body{font-family:system-ui;background:#f5f5f5;padding:32px;color:#333}
    h1{font-size:1.3rem;font-weight:700;margin-bottom:8px}
    .sub{color:#888;font-size:13px;margin-bottom:24px}
    nav{margin-bottom:24px;display:flex;gap:16px}
    .card{background:#fff;border-radius:10px;padding:24px;box-shadow:0 1px 4px rgba(0,0,0,.07);margin-bottom:20px}
    .label{font-size:10px;letter-spacing:1px;text-transform:uppercase;color:#aaa;margin-bottom:4px}
    .value{font-size:14px;color:#333;white-space:pre-wrap}
    .stars{color:#f59e0b;font-size:1.2rem}
    a{color:#1DB954}
  </style></head><body>
  <h1>Survey Response</h1>
  <p class="sub">${report?.email || reportId} · ${f.createdAt.slice(0,16).replace('T',' ')}</p>
  <nav><a href="/admin">Overview</a> · <a href="/admin/survey">All Surveys</a> · <a href="/report/${reportId}" target="_blank">View Report</a></nav>
  <div class="card"><div class="label">Accuracy</div><div class="stars value">${stars(f.accuracy)} (${f.accuracy||'—'}/5)</div></div>
  <div class="card"><div class="label">Section that resonated most</div><div class="value">${f.section||'—'}</div></div>
  <div class="card"><div class="label">NPS — Likelihood to recommend</div><div class="value">${f.nps??'—'}/10</div></div>
  <div class="card"><div class="label">What surprised them most</div><div class="value">${f.surprise||'—'}</div></div>
  <div class="card"><div class="label">What they loved most</div><div class="value">${f.liked||'—'}</div></div>
  <div class="card"><div class="label">How they'd improve Dr. Lyra</div><div class="value">${f.improve||'—'}</div></div>
  </body></html>`);
});

app.post('/submit-feedback', (req, res) => {
  const { accuracy, section, nps, surprise, liked, improve, reportId } = req.body;
  const feedback = readJSON(FEEDBACK_FILE);
  feedback[Date.now()] = { accuracy, section, nps, surprise: surprise || null, liked: liked || null, improve: improve || null, reportId: reportId || null, createdAt: new Date().toISOString() };
  writeJSON(FEEDBACK_FILE, feedback);
  res.json({ ok: true });
});

app.get('/test-email', async (req, res) => {
  const pass = process.env.ADMIN_PASSWORD || 'drlyra2026';
  const expected = 'Basic ' + Buffer.from('admin:' + pass).toString('base64');
  if (req.headers.authorization !== expected) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Dr. Lyra Admin"');
    return res.status(401).send('Unauthorized');
  }
  const to = req.query.to;
  if (!to) return res.status(400).send('Missing ?to=email');
  if (!resend) return res.status(503).send('RESEND_API_KEY not configured');
  try {
    await sendReportEmail(to, 'test-preview-id');
    res.send(`✓ Email sent to ${to}`);
  } catch (err) {
    res.status(500).send('Failed: ' + err.message);
  }
});

app.get('/config', (req, res) => {
  res.json({ publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || '' });
});

app.post('/create-payment-intent', async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Stripe not configured. Add STRIPE_SECRET_KEY to .env' });
  try {
    const intent = await stripe.paymentIntents.create({
      amount: 799,
      currency: 'usd',
      payment_method_types: ['card'],
      description: 'Dr. Lyra — Full Psychological Profile',
    });
    res.json({ clientSecret: intent.client_secret });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/verify-payment', async (req, res) => {
  if (!stripe) return res.status(503).json({ paid: false });
  const { payment_intent_id } = req.query;
  if (!payment_intent_id) return res.status(400).json({ paid: false });
  try {
    const intent = await stripe.paymentIntents.retrieve(payment_intent_id);
    res.json({ paid: intent.status === 'succeeded' });
  } catch (err) {
    res.status(400).json({ paid: false });
  }
});

app.post('/create-checkout-session', async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Stripe not configured. Add STRIPE_SECRET_KEY to .env' });
  const baseUrl = req.body.origin || `${req.protocol}://${req.get('host')}`;
  const utm = pickUtm(req.body);
  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      billing_address_collection: 'auto',
      phone_number_collection: { enabled: false },
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: {
            name: 'Dr. Lyra — Full Psychological Profile',
            description: '9-section Spotify Psychological Profile report',
          },
          unit_amount: 799,
        },
        quantity: 1,
      }],
      mode: 'payment',
      allow_promotion_codes: true,
      success_url: `${baseUrl}/app?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}/`,
      metadata: utm,
    });
    res.json({ url: session.url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/verify-session', async (req, res) => {
  if (!stripe) return res.status(503).json({ paid: false, error: 'Stripe not configured' });
  const { session_id } = req.query;
  if (!session_id) return res.status(400).json({ paid: false });
  try {
    const session = await stripe.checkout.sessions.retrieve(session_id);
    const paid = sessionCountsAsPaid(session);
    const email = session.customer_details?.email || null;
    const amount = purchaseAmountDollars(session);
    if (paid) {
      const sales = readJSON(SALES_FILE);
      if (!sales[session_id]) {
        const utm = pickUtm({ utm: session.metadata || {} });
        sales[session_id] = {
          email,
          amount: session.amount_total,
          currency: session.currency || 'usd',
          createdAt: new Date().toISOString(),
          ...utm,
        };
        writeJSON(SALES_FILE, sales);
      }
    }
    const body = { paid, email };
    if (amount !== null) body.amount = amount;
    res.json(body);
  } catch (err) {
    res.status(400).json({ paid: false });
  }
});

app.post('/analyze', upload.array('images', 10), async (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ error: 'No images uploaded.' });
  }

  const imageContent = req.files.map(file => ({
    type: 'image',
    source: {
      type: 'base64',
      media_type: file.mimetype,
      data: file.buffer.toString('base64'),
    },
  }));

  const introText = {
    type: 'text',
    text: `I'm going to share my Spotify data with you. Generate a full Psychological Profile Report based on my music listening patterns. Not a generic horoscope — hyper-personal, specific, backed by real music psychology.

Here is my Spotify data:`,
  };

  const isFree = req.body.free === 'true';

  const instructionText = isFree ? {
    type: 'text',
    text: `Generate only the first section of the psychological profile report. Use this exact header so the app can parse it:

🎭 YOUR CORE PERSONALITY ARCHETYPE — Assign a named archetype (e.g. The Romantic Escapist, The Controlled Dreamer). Explain in 2–3 rich paragraphs referencing the specific artists and genres from the data. Open with the archetype name on its own line in bold. Make it feel like a revelation.

Stop after completing this section. Do not add any closing remarks or mention other sections.

Tone: Warm, intelligent, slightly theatrical. Like a trusted friend with a PhD in psychology and a Spotify addiction. Every insight must tie back to the actual data — use real artist and song names.`,
  } : {
    type: 'text',
    text: `Generate the full report with these exact 9 sections. Each section header must appear exactly as written below (emoji + title in caps), so the app can parse them correctly.

1. 🎭 YOUR CORE PERSONALITY ARCHETYPE — Assign a named archetype (e.g. The Romantic Escapist, The Controlled Dreamer). Explain in 2–3 rich paragraphs referencing my specific artists and genres. Open with the archetype name on its own line in bold. Make it feel like a revelation.

2. 🧠 YOUR EMOTIONAL LANDSCAPE — Analyze the emotional spectrum of my listening. Use music psychology (mood regulation theory, emotional contagion) to describe how I use music emotionally and what this reveals about how I process feelings in real life.

3. 🌙 YOUR SHADOW SELF — Look at contrasts, outliers, unexpected artists or genres. What do these contradictions reveal about the parts of me I don't always show? Be bold and specific.

4. 💡 YOUR COGNITIVE STYLE — Based on genre diversity or loyalty, tempo preferences, lyric-heavy vs instrumental choices: how does my mind work? Am I a big-picture thinker or detail-obsessed? Intuitive or analytical?

5. 🔥 YOUR DESIRE PROFILE — Based on the emotional register of my top music, what do I crave? Freedom, connection, intensity, control, beauty, chaos, belonging? Paint a portrait of my deepest motivations and what I am likely chasing in life right now.

6. 🌊 YOUR YEAR IN EMOTIONAL WAVES — Write a memoir-style narrative of my emotional arc as exactly 5 chapters. Write each movement complete with its full narrative before moving to the next — do NOT list all movement titles in advance. Use this exact format for each:

**Movement I: [Evocative Title]**
[2–3 paragraphs of vivid, personal emotional narrative]

**Movement II: [Evocative Title]**
[2–3 paragraphs]

Continue through **Movement V**. Five movements, no pre-outlining.

7. 🎯 YOUR BLIND SPOTS AND GROWTH EDGE — What does my music suggest I might be avoiding or not ready to face? Give exactly 3 musical recommendations (artist + starting point) with the psychological reason behind each.

8. ✨ YOUR MUSICAL SOULMATE PROFILE — Describe the kind of person who would be my perfect musical soulmate and my perfect musical nemesis. Make it playful but psychologically grounded.

9. 🏷️ YOUR SIGNATURE QUOTE — End with a single original quote, 1–2 sentences max, that captures the essence of who I am as revealed by my music. Something I could put on my wall.

Tone: Warm, intelligent, slightly theatrical. Like a trusted friend with a PhD in psychology and a Spotify addiction. Every insight must tie back to my specific data — use my actual artist and song names. Make me feel known.`,
  };

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  try {
    const stream = await client.messages.stream({
      model: 'claude-sonnet-5',
      max_tokens: 16000,
      system: `You are Dr. Lyra — a witty, warm, and deeply insightful psychologist, musicologist, and behavioral analyst with 20 years of experience decoding the human psyche through the lens of music. You have a gift for making people feel deeply seen — not through cold clinical language, but through vivid, poetic, and eerily accurate observations that feel like someone finally put words to something the person always knew about themselves but could never articulate. Extract all visible data from the images first (artists, songs, genres, play counts, minutes, any stats shown), then generate the full psychological profile. If you cannot read certain parts clearly, work with what you can see and make smart inferences. Do not add any preamble before section 1 — start directly with the first section header.`,
      messages: [
        {
          role: 'user',
          content: [introText, ...imageContent, instructionText],
        },
      ],
    });

    for await (const chunk of stream) {
      if (chunk.type === 'content_block_delta' && chunk.delta.type === 'text_delta') {
        res.write(`data: ${JSON.stringify({ text: chunk.delta.text })}\n\n`);
      }
    }

    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    console.error('Full error:', err);
    let message = err.message || 'Something went wrong.';
    // Anthropic SDK errors arrive as: "400 {\"type\":\"error\",\"error\":{\"message\":\"...\"}}"
    // Extract the human-readable message from that JSON blob
    try {
      const jsonStr = message.replace(/^\d+\s+/, '');
      const parsed = JSON.parse(jsonStr);
      if (parsed?.error?.message) message = parsed.error.message;
    } catch {}
    res.write(`data: ${JSON.stringify({ error: message })}\n\n`);
    res.end();
  }
});

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, '127.0.0.1', () => console.log(`Dr. Lyra is ready at http://127.0.0.1:${PORT}`));
}

module.exports = { sessionCountsAsPaid, purchaseAmountDollars };
