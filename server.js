// ─── Audition Sign-In ────────────────────────────────────────────────────────
// A tiny, zero-dependency Node server. Anyone with the public link can claim an
// open timeslot from any device or network; staff open a key-gated roster from
// anywhere and watch it fill in live. Data persists to a JSON file on disk.
//
// No framework, no database service, nothing to `npm install`. Runs on any Node 18+.
//
//   PUBLIC PAGE   GET  /                     the sign-up form (book a timeslot)
//   SIGN-IN PAGE  GET  /signin               walk-in sign-in form (used at the audition)
//   STAFF PAGE    GET  /staff                the roster (asks for the access key)
//
//   PUBLIC API    GET  /api/public           event info + slot availability (no names)
//                 POST /api/signup           claim a slot
//                 POST /api/checkin          walk-in audition sign-in (no slot)
//                 POST /api/waitlist         join the waiting list (when all times are taken)
//   MIRROR STORE  GET/PUT /api/blob/:name        key-gated backup copy for the materials app
//   STAFF API     GET    /api/staff/roster        full roster w/ names + contacts + sign-ins
//                 POST   /api/staff/slots         add slots (range-generate or list)
//                 PATCH  /api/staff/slots/:id     edit a slot's date/time/duration
//                 DELETE /api/staff/slots/:id     remove a slot
//                 POST   /api/staff/day/move      move a whole day to a new date
//                 PATCH  /api/staff/signups/:id   edit a booked person's details
//                 DELETE /api/staff/signups/:id   cancel a signup (reopens the slot)
//                 PATCH  /api/staff/checkins/:id  edit a walk-in sign-in (any field)
//                 DELETE /api/staff/checkins/:id  remove a walk-in sign-in
//                 POST   /api/staff/settings      edit event title/location/notes
//                 POST   /api/staff/key           rotate the staff access key

const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');

const PORT        = process.env.PORT || 3000;
const DATA_DIR    = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE   = path.join(DATA_DIR, 'auditions.json');
const PUBLIC_DIR  = path.join(__dirname, 'public');
const DEFAULT_KEY = process.env.STAFF_KEY || 'GRZonptDh8QY';
// Key for the mirror store (see /api/blob below). Kept separate from the staff key,
// which anyone can rotate from the staff page. Unset = the mirror store is closed.
const BLOB_KEY    = process.env.BLOB_KEY || '';
// The venue's timezone (Morrilton, AR = US Central). Slot times are stored as the
// venue's wall-clock; "today" must be computed in the venue's zone, not the server's
// (Render runs in UTC — a naive new Date() would flip a day early each evening).
const VENUE_TZ    = process.env.VENUE_TZ || 'America/Chicago';

// ── Season config: shows + roles live in season.json (one place for every page) ──
function loadSeason() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'season.json'), 'utf8'));
    const productions = (Array.isArray(raw.productions) ? raw.productions : []).map((x) => ({
      name: String(x.name || ''), short: String(x.short || x.name || ''), when: String(x.when || ''),
      roles: Array.isArray(x.roles) ? x.roles.map(String) : [],
      casting_now: x.casting_now === true, about: String(x.about || ''), role_info: x.role_info || {},
      // Rehearsal-through-closing window, used by the day-of sign-in conflict calendar.
      rehearse_from: /^\d{4}-\d{2}-\d{2}$/.test(x.rehearse_from || '') ? x.rehearse_from : '',
      rehearse_to: /^\d{4}-\d{2}-\d{2}$/.test(x.rehearse_to || '') ? x.rehearse_to : '',
    })).filter((x) => x.name);
    return { productions, any_role: String(raw.any_role || 'Open to any role') };
  } catch (e) {
    console.error('season.json could not be read:', e.message);
    return { productions: [], any_role: 'Open to any role' };
  }
}
const SEASON = loadSeason();
const SHOW_NAMES = SEASON.productions.map((x) => x.name);

// ── Storage: one JSON file, atomic writes, serialized so writes never interleave ──
// Build back-to-back slots for one day: local wall-clock 'YYYY-MM-DDTHH:MM' strings.
function genSlots(date, startMin, endMin, dur) {
  const out = [];
  for (let cur = startMin; cur + dur <= endMin; cur += dur) {
    const hh = String(Math.floor(cur / 60)).padStart(2, '0');
    const mm = String(cur % 60).padStart(2, '0');
    out.push({ id: crypto.randomUUID(), slot_local: `${date}T${hh}:${mm}`, duration_min: dur });
  }
  return out;
}

// First-run defaults. On a brand-new deploy (empty disk) the app already shows the
// real event — nothing to configure. Everything here is editable from the staff page.
function freshStore() {
  return {
    settings: {
      title: "Shakespeare's Romeo & Juliet: Star-Cross'd",
      subtitle: 'Rialto Community Arts Center',
      location: 'Rialto Community Arts Center · 215 E. Broadway Street, Morrilton, AR',
      notes: 'Auditions are by appointment only. Friday, January 8, 2027, 6:00 PM - 9:00 PM, and Saturday, January 9, 2027, 11:30 AM - 4:00 PM. All roles are open.',
      updates: 'A two-minute monologue is preferred but not required. There will be cold readings from the script.',
      staff_key: DEFAULT_KEY,
    },
    // Fri Jan 8, 2027 6:00–9:00 PM and Sat Jan 9 11:30 AM–4:00 PM · 10-minute slots (45 total)
    slots: genSlots('2027-01-08', 18 * 60, 21 * 60, 10).concat(genSlots('2027-01-09', 11 * 60 + 30, 16 * 60, 10)),
    signups: [], // { id, slot_id, name, email, phone, shows[], role, military, military_detail, notes, created_at }
    // Walk-in audition sign-ins (the /signin form). One record per person who auditions.
    // { id, name, email, phone, role, military, military_detail, ensemble, stage_experience,
    //   training, conflict_none, conflict_weekdays[], conflict_dates[], conflict_notes,
    //   crew_interests[], emergency_name, emergency_phone, mailing_list, notes, created_at }
    checkins: [],
    // Waiting list: people who want to audition when every time is taken.
    // { id, name, email, phone, shows[], answers[], role, military, military_detail, when, notes, created_at }
    waitlist: [],
  };
}
function load() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    d.settings = Object.assign(freshStore().settings, d.settings || {});
    if (!d.settings.staff_key) d.settings.staff_key = DEFAULT_KEY;
    if (!Array.isArray(d.settings.questions)) d.settings.questions = [];
    if (typeof d.settings.updates !== 'string') d.settings.updates = '';
    d.slots = Array.isArray(d.slots) ? d.slots : [];
    d.signups = Array.isArray(d.signups) ? d.signups : [];
    d.checkins = Array.isArray(d.checkins) ? d.checkins : [];
    d.waitlist = Array.isArray(d.waitlist) ? d.waitlist : [];
    return d;
  } catch (e) {
    return freshStore();
  }
}
let store = load();
// STAFF_KEY_RESET (set in Render > Environment) replaces the saved staff key on startup.
// Use it when nobody remembers the current key. Remove it afterwards if you want the
// "Change key" button on the staff page to stick across restarts.
if (process.env.STAFF_KEY_RESET && process.env.STAFF_KEY_RESET.length >= 6) {
  store.settings.staff_key = process.env.STAFF_KEY_RESET;
}
let writeChain = Promise.resolve();
function save() {
  const snapshot = JSON.stringify(store);
  writeChain = writeChain.then(() => new Promise((res) => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, snapshot);
      fs.renameSync(tmp, DATA_FILE); // atomic replace — a crash mid-write can't corrupt the file
    } catch (e) { console.error('save error:', e.message); }
    res();
  }));
  return writeChain;
}

// ── Helpers ──────────────────────────────────────────────────────────────────
const uuid = () => crypto.randomUUID();
function s(v, max) { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }
function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  return (xf ? String(xf).split(',')[0].trim() : '') || req.socket.remoteAddress || 'unknown';
}
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
// Raw request text with a caller-set cap — the mirror store below takes a whole
// JSON document, far larger than any form post.
function readText(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > cap) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function readBody(req, max = 65536) {
  return new Promise((resolve, reject) => {
    let data = '', size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(new Error('too large')); req.destroy(); return; }
      data += c;
    });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const isTaken = (slotId) => store.signups.some((g) => g.slot_id === slotId);
// The current calendar date at the venue, as 'YYYY-MM-DD' (en-CA formats ISO-style).
// A slot is "past" once its date is before this — so today's remaining times still show.
function venueToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: VENUE_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
const isPastSlot = (slot_local) => slot_local.slice(0, 10) < venueToday();

// ── Signup rate limit: 15 / hour / IP ────────────────────────────────────────
const hits = new Map();
function allowSignup(ip) {
  const now = Date.now(), win = 3600000, max = 15;
  const arr = (hits.get(ip) || []).filter((t) => now - t < win);
  if (arr.length >= max) { hits.set(ip, arr); return false; }
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 20000) for (const [k, v] of hits) if (v.every((t) => now - t > win)) hits.delete(k);
  return true;
}

// ── Check-in rate limit: kiosk-friendly. Many people sign in from ONE network at
// the venue, so this is far more generous than the signup limit — it only exists
// to stop a runaway loop, not to gate a busy sign-in table. 300 / hour / IP.
const checkinHits = new Map();
function allowCheckin(ip) {
  const now = Date.now(), win = 3600000, max = 300;
  const arr = (checkinHits.get(ip) || []).filter((t) => now - t < win);
  if (arr.length >= max) { checkinHits.set(ip, arr); return false; }
  arr.push(now); checkinHits.set(ip, arr);
  if (checkinHits.size > 20000) for (const [k, v] of checkinHits) if (v.every((t) => now - t > win)) checkinHits.delete(k);
  return true;
}

// Normalize a submitted list of strings against an allowed set (checkboxes / multi-select).
function pickList(raw, allowed, maxLen) {
  if (!Array.isArray(raw)) return [];
  const set = allowed ? new Set(allowed) : null;
  const out = [];
  for (const v of raw) {
    const t = s(v, maxLen || 120);
    if (!t) continue;
    if (set && !set.has(t)) continue;
    if (!out.includes(t)) out.push(t);
    if (out.length >= 40) break;
  }
  return out;
}
// Custom sign-up questions (built on the staff page under Edit event).
const Q_TYPES = ['short', 'long', 'yesno', 'choice'];
function cleanQuestions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const q of raw.slice(0, 15)) {
    if (!q || typeof q !== 'object') continue;
    const label = s(q.label, 300);
    if (!label) continue;
    const type = Q_TYPES.includes(q.type) ? q.type : 'short';
    const options = type === 'choice' ? pickList(q.options, null, 120).slice(0, 12) : [];
    if (type === 'choice' && options.length < 2) continue;
    const id = /^[a-z0-9-]{4,40}$/i.test(q.id || '') ? q.id : crypto.randomUUID().slice(0, 8);
    out.push({ id, label, type, options, required: !!q.required });
  }
  return out;
}
// Check submitted answers against the current questions. Returns {answers} or {error}.
// Answers are saved with the question text, so editing a question later never loses context.
function readAnswers(raw) {
  const qs = store.settings.questions || [];
  const src = raw && typeof raw === 'object' ? raw : {};
  const answers = [];
  for (const q of qs) {
    let a = s(src[q.id], q.type === 'long' ? 1500 : 300);
    if (q.type === 'yesno' && a && a !== 'Yes' && a !== 'No') a = '';
    if (q.type === 'choice' && a && !q.options.includes(a)) a = '';
    if (q.required && !a) return { error: `Please answer: ${q.label}` };
    if (a) answers.push({ id: q.id, q: q.label, a });
  }
  return { answers };
}
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const ALL_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
// Day-of sign-in availability:
//   weekly: { Monday: ['day','eve'], ... }   'day' = busy before 5 PM every week, 'eve' = busy 5 PM on
//   dates:  { 'YYYY-MM-DD': 'all' | [['17:00','19:30'], ...] }   busy all day, or busy during those times
function cleanAvail(raw) {
  const out = { weekly: {}, dates: {} };
  if (!raw || typeof raw !== 'object') return out;
  const wk = raw.weekly && typeof raw.weekly === 'object' ? raw.weekly : {};
  for (const d of ALL_DAYS) {
    const v = pickList(wk[d], ['day', 'eve'], 4);
    if (v.length) out.weekly[d] = v;
  }
  const dt = raw.dates && typeof raw.dates === 'object' ? raw.dates : {};
  let n = 0;
  for (const k of Object.keys(dt)) {
    if (n >= 400) break;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue;
    const v = dt[k];
    if (v === 'all') { out.dates[k] = 'all'; n++; continue; }
    if (Array.isArray(v)) {
      const rs = v.slice(0, 6).filter((r) => Array.isArray(r) && r.length === 2
        && /^\d{2}:\d{2}$/.test(r[0]) && /^\d{2}:\d{2}$/.test(r[1]) && r[0] < r[1]).map((r) => [r[0], r[1]]);
      if (rs.length) { out.dates[k] = rs; n++; }
    }
  }
  return out;
}
// Past productions: up to 30 rows of { show, role, company, year }.
function cleanHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const r of raw.slice(0, 30)) {
    if (!r || typeof r !== 'object') continue;
    const row = { show: s(r.show, 120), role: s(r.role, 120), company: s(r.company, 120), year: s(r.year, 12) };
    if (row.show || row.role) out.push(row);
  }
  return out;
}

// ── Static page serving ──────────────────────────────────────────────────────
function sendFile(res, file, type) {
  fs.readFile(path.join(PUBLIC_DIR, file), (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

// ── Router ───────────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  // Security headers on everything. CSP is same-origin only + inline (pages are self-contained).
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'self'; form-action 'self'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;

  try {
    // Pages
    if (method === 'GET' && p === '/') return sendFile(res, 'public.html', 'text/html; charset=utf-8');
    if (method === 'GET' && p === '/signin') return sendFile(res, 'signin.html', 'text/html; charset=utf-8');
    if (method === 'GET' && (p === '/staff' || p === '/admin')) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      return sendFile(res, 'staff.html', 'text/html; charset=utf-8');
    }
    if (method === 'GET' && p === '/health') return sendJson(res, 200, { ok: true, keep_warm: warmLast });

    // ── PUBLIC API ──────────────────────────────────────────────────────────
    if (method === 'GET' && p === '/api/public') {
      // Only upcoming times are offered publicly. Past audition dates are hidden so
      // no one can book a date that has already happened. (Staff still see everything.)
      const slots = store.slots.slice()
        .filter((sl) => !isPastSlot(sl.slot_local))
        .sort(byLocal).map((sl) => ({
          id: sl.id, slot_local: sl.slot_local, duration_min: sl.duration_min, taken: isTaken(sl.id),
        }));
      const e = store.settings;
      return sendJson(res, 200, {
        event: { title: e.title, subtitle: e.subtitle, location: e.location, notes: e.notes,
          updates: e.updates || '', questions: e.questions || [] },
        season: SEASON,
        slots,
      });
    }

    if (method === 'POST' && p === '/api/signup') {
      if (!allowSignup(clientIp(req)))
        return sendJson(res, 429, { error: 'Too many sign-ups from this network. Please try again later.' });
      const b = await readBody(req);
      const slot_id = s(b.slot_id, 60), name = s(b.name, 120), email = s(b.email, 160),
            phone = s(b.phone, 40), role = s(b.role, 1500), notes = s(b.notes, 800);
      let military = s(b.military, 10); military = military === 'Yes' ? 'Yes' : military === 'No' ? 'No' : '';
      const military_detail = military === 'Yes' ? s(b.military_detail, 800) : '';
      const shows = pickList(b.shows, SHOW_NAMES, 120);
      if (!name) return sendJson(res, 400, { error: 'Please enter your name.' });
      if (!email && !phone) return sendJson(res, 400, { error: 'Please add an email or phone so staff can reach you.' });
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return sendJson(res, 400, { error: 'That email address looks off — please check it.' });
      if (SHOW_NAMES.length && !shows.length) return sendJson(res, 400, { error: 'Please pick at least one production.' });
      const ans = readAnswers(b.answers);
      if (ans.error) return sendJson(res, 400, { error: ans.error });
      const slot = store.slots.find((x) => x.id === slot_id);
      if (!slot) return sendJson(res, 404, { error: 'That timeslot no longer exists.' });
      if (isPastSlot(slot.slot_local))
        return sendJson(res, 409, { error: 'That audition date has already passed. Please pick an upcoming time.' });
      // Single-threaded Node: this check-then-insert is atomic (no await between them).
      if (isTaken(slot_id)) return sendJson(res, 409, { error: 'Sorry — someone just claimed that slot. Please pick another.' });
      store.signups.push({ id: uuid(), slot_id, name, email: email || null, phone: phone || null,
        shows, answers: ans.answers, role: role || null, military, military_detail: military_detail || null,
        notes: notes || null, created_at: new Date().toISOString() });
      save();
      return sendJson(res, 200, { ok: true, slot_local: slot.slot_local, duration_min: slot.duration_min });
    }

    // Waiting list — for when every time is taken (or none of the open times work).
    if (method === 'POST' && p === '/api/waitlist') {
      if (!allowSignup(clientIp(req)))
        return sendJson(res, 429, { error: 'Too many sign-ups from this network. Please try again later.' });
      const b = await readBody(req);
      const name = s(b.name, 120), email = s(b.email, 160), phone = s(b.phone, 40),
            role = s(b.role, 1500), notes = s(b.notes, 800), when = s(b.when, 300);
      let military = s(b.military, 10); military = military === 'Yes' ? 'Yes' : military === 'No' ? 'No' : '';
      const military_detail = military === 'Yes' ? s(b.military_detail, 800) : '';
      const shows = pickList(b.shows, SHOW_NAMES, 120);
      if (!name) return sendJson(res, 400, { error: 'Please enter your name.' });
      if (!email && !phone) return sendJson(res, 400, { error: 'Please add an email or phone so staff can reach you.' });
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return sendJson(res, 400, { error: 'That email address looks off — please check it.' });
      if (SHOW_NAMES.length && !shows.length) return sendJson(res, 400, { error: 'Please pick at least one production.' });
      const ans = readAnswers(b.answers);
      if (ans.error) return sendJson(res, 400, { error: ans.error });
      const rec = { name, email: email || null, phone: phone || null, shows, answers: ans.answers,
        role: role || null, military, military_detail: military_detail || null, when: when || null, notes: notes || null };
      // Same person signing up twice updates their entry instead of adding a duplicate.
      const key = (x) => (x.email || '').toLowerCase() + '|' + (x.phone || '').replace(/\D/g, '');
      let w = store.waitlist.find((x) => key(x) === key(rec) && x.name.toLowerCase() === name.toLowerCase());
      if (w) Object.assign(w, rec);
      else { w = Object.assign({ id: uuid(), created_at: new Date().toISOString() }, rec); store.waitlist.push(w); }
      save();
      return sendJson(res, 200, { ok: true, position: store.waitlist.indexOf(w) + 1 });
    }

    // Walk-in audition sign-in. No slot — one record per person who shows up to audition.
    if (method === 'POST' && p === '/api/checkin') {
      if (!allowCheckin(clientIp(req)))
        return sendJson(res, 429, { error: 'Too many sign-ins from this network right now. Please wait a moment and try again.' });
      let b;
      try { b = await readBody(req, 4 * 1024 * 1024); } // room for the photo
      catch (e) { return sendJson(res, 413, { error: 'That photo is too large. Please retake it and try again.' }); }
      const name = s(b.name, 120), email = s(b.email, 160), phone = s(b.phone, 40),
            role = s(b.role, 1500), notes = s(b.notes, 800);
      let military = s(b.military, 10); military = military === 'Yes' ? 'Yes' : military === 'No' ? 'No' : '';
      const military_detail = military === 'Yes' ? s(b.military_detail, 800) : '';
      let ensemble = s(b.ensemble, 20);
      ensemble = ['Yes', 'No', 'Only role'].includes(ensemble) ? ensemble : '';
      const stage_experience = s(b.stage_experience, 1500);
      const training = s(b.training, 1500);
      const conflict_none = b.conflict_none === true || b.conflict_none === 'true';
      const conflict_weekdays = conflict_none ? [] : pickList(b.conflict_weekdays, WEEKDAYS, 12);
      const conflict_dates = conflict_none ? [] : pickList(b.conflict_dates, null, 10)
        .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x));
      const conflict_notes = conflict_none ? '' : s(b.conflict_notes, 800);
      const crew_interests = pickList(b.crew_interests, null, 60);
      const emergency_name = s(b.emergency_name, 120);
      const emergency_phone = s(b.emergency_phone, 40);
      const mailing_list = b.mailing_list === true || b.mailing_list === 'true';
      const shows = pickList(b.shows, SHOW_NAMES, 120);
      // Day-of sign-in (resume replacement) fields
      const extra = {
        pronouns: s(b.pronouns, 40) || null,
        minor: b.minor === true || b.minor === 'true',
        guardian_name: s(b.guardian_name, 120) || null,
        guardian_phone: s(b.guardian_phone, 40) || null,
        piece_monologue: s(b.piece_monologue, 300) || null,
        piece_song: s(b.piece_song, 300) || null,
        history: cleanHistory(b.history),
        skills: pickList(b.skills, null, 60),
        vocal_range: s(b.vocal_range, 40) || null,
        skills_other: s(b.skills_other, 800) || null,
        avail: conflict_none ? { weekly: {}, dates: {} } : cleanAvail(b.avail),
        help_if_not_cast: ['Yes', 'Maybe', 'No'].includes(b.help_if_not_cast) ? b.help_if_not_cast : null,
        help_if_cast: ['Yes', 'Maybe', 'No'].includes(b.help_if_cast) ? b.help_if_cast : null,
        help_shows: pickList(b.help_shows, SHOW_NAMES, 120),
        sizes: (() => { const z = b.sizes && typeof b.sizes === 'object' ? b.sizes : {}; const o = {};
          for (const k of ['height', 'shirt', 'pants', 'dress', 'jacket', 'shoe']) { const v = s(z[k], 40); if (v) o[k] = v; }
          return o; })(),
      };

      if (!name) return sendJson(res, 400, { error: 'Please enter your name.' });
      if (!email && !phone) return sendJson(res, 400, { error: 'Please add an email or phone so staff can reach you.' });
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return sendJson(res, 400, { error: 'That email address looks off — please check it.' });

      // Optional photo / selfie: a JPEG data URL, resized in the browser. Stored as its
      // own file on the disk (keeps auditions.json small); staff fetch it by sign-in id.
      const ciId = uuid();
      let has_photo = false;
      if (typeof b.photo === 'string' && b.photo.startsWith('data:image/jpeg;base64,')) {
        const buf = Buffer.from(b.photo.slice(23), 'base64');
        if (buf.length > 100 && buf.length <= 3 * 1024 * 1024 && buf[0] === 0xff && buf[1] === 0xd8) {
          try {
            const dir = path.join(DATA_DIR, 'photos');
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, ciId + '.jpg'), buf);
            has_photo = true;
          } catch (e) { console.error('photo write failed:', e.message); }
        }
      }

      store.checkins.push({
        id: ciId, has_photo, name, email: email || null, phone: phone || null, shows, role: role || null,
        military, military_detail: military_detail || null,
        ensemble: ensemble || null, stage_experience: stage_experience || null, training: training || null,
        conflict_none, conflict_weekdays, conflict_dates, conflict_notes: conflict_notes || null,
        crew_interests, emergency_name: emergency_name || null, emergency_phone: emergency_phone || null,
        mailing_list, notes: notes || null, ...extra, created_at: new Date().toISOString(),
      });
      save();
      return sendJson(res, 200, { ok: true, name });
    }

    // ── MIRROR STORE (one JSON blob per name, key-gated) ────────────────────
    // The set-build materials list runs as its own service on a free plan, whose
    // filesystem is wiped every time it sleeps. This service has a persistent disk,
    // so it holds that list's backup copy: the materials app PUTs its whole store
    // here after every change and GETs it back when it boots with an empty disk.
    // Nothing else reads or writes these files, and no page links to them.
    if (p.startsWith('/api/blob/')) {
      const name = p.slice('/api/blob/'.length).replace(/[^a-z0-9_-]/gi, '').slice(0, 40);
      const provided = req.headers['x-staff-key'] || url.searchParams.get('key') || '';
      if (!BLOB_KEY || !name || provided !== BLOB_KEY)
        return sendJson(res, 401, { error: 'Invalid key.' });
      const file = path.join(DATA_DIR, 'blob-' + name + '.json');

      if (method === 'GET') {
        let text;
        try { text = fs.readFileSync(file, 'utf8'); }
        catch (e) { return sendJson(res, 404, { error: 'Nothing stored under that name yet.' }); }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(text);
      }

      if (method === 'PUT') {
        const text = await readText(req, 16 * 1024 * 1024);
        try { JSON.parse(text); } catch (e) { return sendJson(res, 400, { error: 'That is not valid JSON.' }); }
        try {
          fs.mkdirSync(DATA_DIR, { recursive: true });
          const tmp = file + '.tmp';
          fs.writeFileSync(tmp, text);
          fs.renameSync(tmp, file); // atomic replace, same as the roster's own writes
        } catch (e) {
          console.error('blob write failed:', e.message);
          return sendJson(res, 500, { error: 'Could not store it.' });
        }
        return sendJson(res, 200, { ok: true, bytes: Buffer.byteLength(text) });
      }

      return sendJson(res, 405, { error: 'Use GET or PUT.' });
    }

    // ── MIRROR FILE STORE (binary photos, key-gated) ────────────────────────
    // The Rialto inventory app (free plan, no disk) keeps item photos here so
    // they survive its restarts. One file per name; JPEG/PNG/WebP only, ≤ 4 MB.
    if (p.startsWith('/api/file/')) {
      const name = p.slice('/api/file/'.length).replace(/[^a-z0-9_-]/gi, '').slice(0, 80);
      const provided = req.headers['x-staff-key'] || url.searchParams.get('key') || '';
      if (!BLOB_KEY || !name || provided !== BLOB_KEY)
        return sendJson(res, 401, { error: 'Invalid key.' });
      const dir = path.join(DATA_DIR, 'files');
      const file = path.join(dir, name);
      if (method === 'GET') {
        let buf;
        try { buf = fs.readFileSync(file); } catch (e) { return sendJson(res, 404, { error: 'No such file.' }); }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
        return res.end(buf);
      }
      if (method === 'PUT') {
        const buf = await new Promise((resolve, reject) => {
          const chunks = []; let size = 0;
          req.on('data', (c) => { size += c.length; if (size > 4 * 1024 * 1024) { reject(new Error('too large')); req.destroy(); return; } chunks.push(c); });
          req.on('end', () => resolve(Buffer.concat(chunks)));
          req.on('error', reject);
        });
        const isImg = buf.length > 8 && ((buf[0] === 0xff && buf[1] === 0xd8) || (buf[0] === 0x89 && buf[1] === 0x50) || buf.slice(8, 12).toString() === 'WEBP');
        if (!isImg) return sendJson(res, 400, { error: 'Images only.' });
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(file + '.tmp', buf); fs.renameSync(file + '.tmp', file);
        } catch (e) { console.error('file write failed:', e.message); return sendJson(res, 500, { error: 'Could not store it.' }); }
        return sendJson(res, 200, { ok: true, bytes: buf.length });
      }
      if (method === 'DELETE') { try { fs.unlinkSync(file); } catch (e) { /* already gone */ } return sendJson(res, 200, { ok: true }); }
      return sendJson(res, 405, { error: 'Use GET, PUT or DELETE.' });
    }

    // ── STAFF API (all require the key) ─────────────────────────────────────
    if (p.startsWith('/api/staff')) {
      const provided = req.headers['x-staff-key'] || url.searchParams.get('key') || '';
      if (!provided || provided !== store.settings.staff_key)
        return sendJson(res, 401, { error: 'Invalid staff key.' });

      if (method === 'GET' && p === '/api/staff/roster') {
        const slots = store.slots.slice().sort(byLocal).map((sl) => {
          const g = store.signups.find((x) => x.slot_id === sl.id);
          return { id: sl.id, slot_local: sl.slot_local, duration_min: sl.duration_min,
            signup: g ? { id: g.id, name: g.name, email: g.email, phone: g.phone, shows: g.shows || [], answers: g.answers || [], role: g.role,
              military: g.military || null, military_detail: g.military_detail || null, notes: g.notes, created_at: g.created_at } : null };
        });
        const checkins = store.checkins.slice()
          .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0)) // newest first
          .map((c) => ({
            id: c.id, name: c.name, email: c.email, phone: c.phone, shows: c.shows || [], role: c.role,
            military: c.military || null, military_detail: c.military_detail || null,
            ensemble: c.ensemble || null, stage_experience: c.stage_experience || null, training: c.training || null,
            conflict_none: !!c.conflict_none, conflict_weekdays: c.conflict_weekdays || [],
            conflict_dates: c.conflict_dates || [], conflict_notes: c.conflict_notes || null,
            crew_interests: c.crew_interests || [], emergency_name: c.emergency_name || null,
            emergency_phone: c.emergency_phone || null, mailing_list: !!c.mailing_list,
            notes: c.notes || null, created_at: c.created_at, has_photo: !!c.has_photo,
            pronouns: c.pronouns || null, minor: !!c.minor, guardian_name: c.guardian_name || null,
            guardian_phone: c.guardian_phone || null, piece_monologue: c.piece_monologue || null,
            piece_song: c.piece_song || null, history: c.history || [], skills: c.skills || [],
            vocal_range: c.vocal_range || null, skills_other: c.skills_other || null,
            avail: c.avail || null, help_if_not_cast: c.help_if_not_cast || null,
            help_if_cast: c.help_if_cast || null, help_shows: c.help_shows || [], sizes: c.sizes || {},
          }));
        const e = store.settings;
        return sendJson(res, 200, {
          event: { title: e.title, subtitle: e.subtitle, location: e.location, notes: e.notes,
            updates: e.updates || '', questions: e.questions || [] },
          season: SEASON, slots, checkins, waitlist: store.waitlist.slice(), // oldest first = first in line
          counts: { total: slots.length, booked: slots.filter((x) => x.signup).length, checkins: checkins.length,
            waitlist: store.waitlist.length },
        });
      }

      if (method === 'DELETE' && p.startsWith('/api/staff/waitlist/')) {
        const id = decodeURIComponent(p.slice('/api/staff/waitlist/'.length));
        const before = store.waitlist.length;
        store.waitlist = store.waitlist.filter((w) => w.id !== id);
        save();
        return sendJson(res, 200, { ok: true, deleted: before - store.waitlist.length });
      }

      // Book a waiting-list person into an open time: creates their sign-up, takes them off the list.
      if (method === 'POST' && p === '/api/staff/waitlist/book') {
        const b = await readBody(req);
        const w = store.waitlist.find((x) => x.id === s(b.id, 60));
        if (!w) return sendJson(res, 404, { error: 'That person is no longer on the waiting list.' });
        const slot = store.slots.find((x) => x.id === s(b.slot_id, 60));
        if (!slot) return sendJson(res, 404, { error: 'That time no longer exists.' });
        if (isTaken(slot.id)) return sendJson(res, 409, { error: 'That time was just booked. Pick another.' });
        const notes = [w.when ? 'Waiting list — available: ' + w.when : 'From waiting list', w.notes].filter(Boolean).join(' · ');
        store.signups.push({ id: uuid(), slot_id: slot.id, name: w.name, email: w.email, phone: w.phone,
          shows: w.shows || [], answers: w.answers || [], role: w.role, military: w.military || '',
          military_detail: w.military_detail, notes, created_at: new Date().toISOString() });
        store.waitlist = store.waitlist.filter((x) => x.id !== w.id);
        save();
        return sendJson(res, 200, { ok: true, slot_local: slot.slot_local });
      }

      if (method === 'POST' && p === '/api/staff/slots') {
        const b = await readBody(req);
        const dur = Math.min(240, Math.max(1, parseInt(b.duration_min, 10) || 10));
        let locals = [];
        if (Array.isArray(b.slots)) {
          locals = b.slots.map((x) => s(x, 16)).filter((x) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(x));
        } else if (b.date && b.start && b.end) {
          const date = s(b.date, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendJson(res, 400, { error: 'Bad date format.' });
          const [sh, sm] = String(b.start).split(':').map(Number);
          const [eh, em] = String(b.end).split(':').map(Number);
          if ([sh, sm, eh, em].some((n) => Number.isNaN(n))) return sendJson(res, 400, { error: 'Bad start/end time.' });
          let cur = sh * 60 + sm; const end = eh * 60 + em;
          if (end <= cur) return sendJson(res, 400, { error: 'End time must be after start time.' });
          let guard = 0;
          while (cur + dur <= end && guard++ < 500) {
            locals.push(`${date}T${String(Math.floor(cur / 60)).padStart(2, '0')}:${String(cur % 60).padStart(2, '0')}`);
            cur += dur;
          }
        } else {
          return sendJson(res, 400, { error: 'Provide either a date range or an explicit slots list.' });
        }
        if (!locals.length) return sendJson(res, 400, { error: 'No valid slots to add.' });
        const existing = new Set(store.slots.map((x) => x.slot_local));
        let created = 0;
        for (const loc of locals) {
          if (existing.has(loc)) continue;
          store.slots.push({ id: uuid(), slot_local: loc, duration_min: dur });
          existing.add(loc); created++;
        }
        save();
        return sendJson(res, 200, { ok: true, created, requested: locals.length, skipped: locals.length - created });
      }

      if (method === 'DELETE' && p.startsWith('/api/staff/slots/')) {
        const id = decodeURIComponent(p.slice('/api/staff/slots/'.length));
        const before = store.slots.length;
        store.slots = store.slots.filter((x) => x.id !== id);
        store.signups = store.signups.filter((g) => g.slot_id !== id); // cascade
        save();
        return sendJson(res, 200, { ok: true, deleted: before - store.slots.length });
      }

      // Edit one slot's date/time and/or duration. Keeps any booking attached.
      if (method === 'PATCH' && p.startsWith('/api/staff/slots/')) {
        const id = decodeURIComponent(p.slice('/api/staff/slots/'.length));
        const slot = store.slots.find((x) => x.id === id);
        if (!slot) return sendJson(res, 404, { error: 'That timeslot no longer exists.' });
        const b = await readBody(req);
        if (b.slot_local !== undefined) {
          const loc = s(b.slot_local, 16);
          if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(loc)) return sendJson(res, 400, { error: 'Bad date/time format.' });
          // Moving onto an existing time: if that slot is open, this slot takes its place
          // (the open duplicate is removed). Only a time someone has booked blocks the move.
          const clash = store.slots.find((x) => x.id !== id && x.slot_local === loc);
          if (clash) {
            const who = store.signups.find((g) => g.slot_id === clash.id);
            if (who) return sendJson(res, 409, { error: `That time is already booked by ${who.name}. Move or cancel them first.` });
            store.slots = store.slots.filter((x) => x.id !== clash.id);
          }
          slot.slot_local = loc;
        }
        if (b.duration_min !== undefined)
          slot.duration_min = Math.min(240, Math.max(1, parseInt(b.duration_min, 10) || slot.duration_min));
        save();
        return sendJson(res, 200, { ok: true, slot: { id: slot.id, slot_local: slot.slot_local, duration_min: slot.duration_min } });
      }

      // Move a whole day: shift every slot on `from` to `to`, keeping times, durations, and bookings.
      if (method === 'POST' && p === '/api/staff/day/move') {
        const b = await readBody(req);
        const from = s(b.from, 10), to = s(b.to, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to))
          return sendJson(res, 400, { error: 'Bad date format.' });
        if (from === to) return sendJson(res, 400, { error: 'Pick a different date to move the day to.' });
        const moving = store.slots.filter((x) => x.slot_local.slice(0, 10) === from);
        if (!moving.length) return sendJson(res, 404, { error: 'There are no slots on that day.' });
        const otherTimes = new Set(store.slots.filter((x) => x.slot_local.slice(0, 10) !== from).map((x) => x.slot_local));
        for (const sl of moving) {
          if (otherTimes.has(to + sl.slot_local.slice(10)))
            return sendJson(res, 409, { error: `The target date already has a slot at ${sl.slot_local.slice(11)}. Pick a date with no slots yet, or move that slot first.` });
        }
        for (const sl of moving) sl.slot_local = to + sl.slot_local.slice(10);
        save();
        return sendJson(res, 200, { ok: true, moved: moving.length });
      }

      if (method === 'DELETE' && p.startsWith('/api/staff/signups/')) {
        const id = decodeURIComponent(p.slice('/api/staff/signups/'.length));
        const before = store.signups.length;
        store.signups = store.signups.filter((g) => g.id !== id);
        save();
        return sendJson(res, 200, { ok: true, deleted: before - store.signups.length });
      }

      // Edit a booked person's details (name/contact/role/military/notes).
      if (method === 'PATCH' && p.startsWith('/api/staff/signups/')) {
        const id = decodeURIComponent(p.slice('/api/staff/signups/'.length));
        const g = store.signups.find((x) => x.id === id);
        if (!g) return sendJson(res, 404, { error: 'That sign-up no longer exists.' });
        const b = await readBody(req);
        const pick = (k, max, cur) => (b[k] !== undefined ? s(b[k], max) : (cur || ''));
        const name = pick('name', 120, g.name);
        const email = pick('email', 160, g.email);
        const phone = pick('phone', 40, g.phone);
        const role = pick('role', 1500, g.role);
        const notes = pick('notes', 800, g.notes);
        let military = b.military !== undefined ? s(b.military, 10) : g.military;
        military = military === 'Yes' ? 'Yes' : military === 'No' ? 'No' : '';
        const military_detail = military === 'Yes' ? pick('military_detail', 800, g.military_detail) : '';
        if (!name) return sendJson(res, 400, { error: 'Please enter a name.' });
        if (!email && !phone) return sendJson(res, 400, { error: 'Please add an email or phone.' });
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return sendJson(res, 400, { error: 'That email address looks off — please check it.' });
          if (b.shows !== undefined) g.shows = pickList(b.shows, SHOW_NAMES, 120);
        Object.assign(g, { name, email: email || null, phone: phone || null, role: role || null,
          military, military_detail: military_detail || null, notes: notes || null });
        save();
        return sendJson(res, 200, { ok: true });
      }

      // A walk-in's photo (staff only; the key comes in the query string for <img src>).
      if (method === 'GET' && p.startsWith('/api/staff/photo/')) {
        const id = p.slice('/api/staff/photo/'.length).replace(/[^a-z0-9-]/gi, '');
        let buf;
        try { buf = fs.readFileSync(path.join(DATA_DIR, 'photos', id + '.jpg')); }
        catch (e) { return sendJson(res, 404, { error: 'No photo.' }); }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
        return res.end(buf);
      }

      if (method === 'DELETE' && p.startsWith('/api/staff/checkins/')) {
        const id = decodeURIComponent(p.slice('/api/staff/checkins/'.length));
        try { fs.unlinkSync(path.join(DATA_DIR, 'photos', id.replace(/[^a-z0-9-]/gi, '') + '.jpg')); } catch (e) { /* none */ }
        const before = store.checkins.length;
        store.checkins = store.checkins.filter((c) => c.id !== id);
        save();
        return sendJson(res, 200, { ok: true, deleted: before - store.checkins.length });
      }

      // Edit a walk-in sign-in — any field on the card. Only fields present in the
      // body are changed; the rest keep their current value.
      if (method === 'PATCH' && p.startsWith('/api/staff/checkins/')) {
        const id = decodeURIComponent(p.slice('/api/staff/checkins/'.length));
        const c = store.checkins.find((x) => x.id === id);
        if (!c) return sendJson(res, 404, { error: 'That sign-in no longer exists.' });
        const b = await readBody(req);
        const pick = (k, max, cur) => (b[k] !== undefined ? s(b[k], max) : (cur || ''));
        const name = pick('name', 120, c.name);
        const email = pick('email', 160, c.email);
        const phone = pick('phone', 40, c.phone);
        const role = pick('role', 1500, c.role);
        const notes = pick('notes', 800, c.notes);
        let military = b.military !== undefined ? s(b.military, 10) : c.military;
        military = military === 'Yes' ? 'Yes' : military === 'No' ? 'No' : '';
        const military_detail = military === 'Yes' ? pick('military_detail', 800, c.military_detail) : '';
        let ensemble = b.ensemble !== undefined ? s(b.ensemble, 20) : c.ensemble;
        ensemble = ['Yes', 'No', 'Only role'].includes(ensemble) ? ensemble : '';
        const stage_experience = pick('stage_experience', 1500, c.stage_experience);
        const training = pick('training', 1500, c.training);
        const conflict_none = b.conflict_none !== undefined ? (b.conflict_none === true || b.conflict_none === 'true') : !!c.conflict_none;
        const conflict_weekdays = conflict_none ? []
          : (b.conflict_weekdays !== undefined ? pickList(b.conflict_weekdays, WEEKDAYS, 12) : (c.conflict_weekdays || []));
        const conflict_dates = conflict_none ? []
          : (b.conflict_dates !== undefined ? pickList(b.conflict_dates, null, 10).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)) : (c.conflict_dates || []));
        const conflict_notes = conflict_none ? '' : pick('conflict_notes', 800, c.conflict_notes);
        const crew_interests = b.crew_interests !== undefined ? pickList(b.crew_interests, null, 60) : (c.crew_interests || []);
        const emergency_name = pick('emergency_name', 120, c.emergency_name);
        const emergency_phone = pick('emergency_phone', 40, c.emergency_phone);
        const mailing_list = b.mailing_list !== undefined ? (b.mailing_list === true || b.mailing_list === 'true') : !!c.mailing_list;
        if (!name) return sendJson(res, 400, { error: 'Please enter a name.' });
        if (!email && !phone) return sendJson(res, 400, { error: 'Please add an email or phone.' });
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return sendJson(res, 400, { error: 'That email address looks off — please check it.' });
          Object.assign(c, {
          name, email: email || null, phone: phone || null, role: role || null,
          military, military_detail: military_detail || null,
          ensemble: ensemble || null, stage_experience: stage_experience || null, training: training || null,
          conflict_none, conflict_weekdays, conflict_dates, conflict_notes: conflict_notes || null,
          crew_interests, emergency_name: emergency_name || null, emergency_phone: emergency_phone || null,
          mailing_list, notes: notes || null,
        });
        save();
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && p === '/api/staff/settings') {
        const b = await readBody(req);
        store.settings.title = s(b.title, 160) || 'Auditions';
        store.settings.subtitle = s(b.subtitle, 200);
        store.settings.location = s(b.location, 300);
        store.settings.notes = s(b.notes, 1000);
        if (b.updates !== undefined) store.settings.updates = s(b.updates, 2000);
        if (b.questions !== undefined) store.settings.questions = cleanQuestions(b.questions);
        save();
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && p === '/api/staff/key') {
        const b = await readBody(req);
        const nk = s(b.new_key, 80);
        if (nk.length < 6) return sendJson(res, 400, { error: 'New key must be at least 6 characters.' });
        store.settings.staff_key = nk;
        save();
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { error: 'Unknown staff endpoint.' });
    }

    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found.' });
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  } catch (err) {
    if (err && err.message === 'too large') return sendJson(res, 413, { error: 'Request too large.' });
    console.error('Request error:', err && err.message);
    return sendJson(res, 500, { error: 'Server error. Please try again.' });
  }
});

function byLocal(a, b) { return a.slot_local < b.slot_local ? -1 : a.slot_local > b.slot_local ? 1 : 0; }

// ─── KEEP THE FREE SERVICES AWAKE ───────────────────────────────────────────
// Render parks a free service after about fifteen idle minutes, so the first
// person to open the set build materials link waits roughly half a minute
// staring at a blank browser while it gets up. This service is on a paid plan
// and never sleeps, so it knocks on the free one's door often enough that it
// never dozes off during the hours people actually click that link.
//
// The RSVP and Test Ride / Test Drive service moved to a paid plan and no
// longer sleeps, so knocking on its door bought nothing. The whole window now
// goes to the materials list, which is the only free service left.
//
// It is a window, not around the clock, on purpose: every free service on the
// account draws from one shared pool of 750 instance-hours a month. Awake 17
// hours a day is about 527 of them, which stays inside the pool. (Awake 24/7
// would be about 730 and would leave no room for anything else.)
const WARM_URLS = (process.env.WARM_URLS || 'https://afgm-materials.onrender.com/health')
  .split(',').map((u) => u.trim()).filter(Boolean);
const WARM_TZ    = process.env.WARM_TZ || 'America/Chicago';
const WARM_FROM  = Number(process.env.WARM_FROM || 6);   // first hour of the window
const WARM_UNTIL = Number(process.env.WARM_UNTIL || 23); // first hour outside it
const WARM_EVERY = 10 * 60 * 1000;                       // comfortably inside Render's 15
let warmLast = null;

// Render's clock is UTC; the window is meant in Arkansas time, so ask for the hour there.
function warmHourHere() {
  const s = new Intl.DateTimeFormat('en-US', { timeZone: WARM_TZ, hour: 'numeric', hour12: false })
    .format(new Date());
  return Number(s) % 24;
}

async function keepWarm() {
  const hour = warmHourHere();
  if (!WARM_URLS.length || hour < WARM_FROM || hour >= WARM_UNTIL) {
    warmLast = { at: new Date().toISOString(), hour, skipped: 'outside window' };
    return;
  }
  const pinged = [];
  for (const url of WARM_URLS) {
    const t0 = Date.now();
    try {
      // A sleeping service can take the better part of a minute to boot, so wait it out.
      const stop = AbortSignal.timeout ? AbortSignal.timeout(90000) : undefined;
      const r = await fetch(url, { signal: stop, headers: { 'user-agent': 'afgm-keepwarm' } });
      pinged.push({ url, status: r.status, ms: Date.now() - t0 });
    } catch (err) {
      pinged.push({ url, error: (err && err.message) || 'failed', ms: Date.now() - t0 });
    }
  }
  warmLast = { at: new Date().toISOString(), hour, pinged };
  const slow = pinged.filter((x) => x.error || x.ms > 5000);
  if (slow.length) console.log('keep-warm:', JSON.stringify(slow));
}


server.listen(PORT, () => {
  console.log(`Audition Sign-In running on http://localhost:${PORT}`);
  console.log(`  Public form : http://localhost:${PORT}/`);
  console.log(`  Sign-in form: http://localhost:${PORT}/signin`);
  console.log(`  Staff roster: http://localhost:${PORT}/staff   (key: ${store.settings.staff_key})`);
  console.log(`  Data file   : ${DATA_FILE}`);
  if (WARM_URLS.length) {
    console.log(`  Keeping awake: ${WARM_URLS.join(', ')}  (${WARM_FROM}:00-${WARM_UNTIL}:00 ${WARM_TZ})`);
    keepWarm();
    setInterval(keepWarm, WARM_EVERY);
  }
});
