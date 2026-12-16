let ready = false;
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json; charset=utf-8" } });
const esc = v => String(v ?? "").replace(/[&<>"']/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
const fmtDT = ts => { if (!ts) return ""; const d = new Date(ts * 1000); const p = n => String(n).padStart(2, "0"); return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`; };

function normalizePhone(value) {
  return String(value ?? "").replace(/\D/g, "");
}

function isAdult(dob) {
  if (!dob || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) return false;
  const [y, m, d] = dob.split("-").map(Number);
  const t = new Date();
  let age = t.getFullYear() - y;
  if (t.getMonth() + 1 < m || (t.getMonth() + 1 === m && t.getDate() < d)) age--;
  return age >= 18;
}

async function getSettings(db) {
  const rows = (await db.prepare("SELECT key,value FROM settings").all()).results || [];
  const s = { show_two_hours: "0", auto_cancel: "1", penalty_dzd_per_hour: 200, delivery_url: "https://thenia-delivery-v2.hamzamatene7.workers.dev", referral_enabled: "0" };
  for (const r of rows) s[r.key] = r.value;
  s.show_two_hours = String(s.show_two_hours) === "1";
  s.auto_cancel = String(s.auto_cancel) === "1";
  s.penalty_dzd_per_hour = Number(s.penalty_dzd_per_hour) || 0;
  s.referral_enabled = String(s.referral_enabled) === "1";
  return s;
}

async function setSetting(db, key, value) {
  await db.prepare("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(key, String(value)).run();
}

async function autoCancelPending(db, autoOn) {
  if (!autoOn) return;
  const cutoff = Math.floor(Date.now() / 1000) - 3600;
  await db.prepare(`UPDATE bookings SET status='auto_cancelled' WHERE status='pending' AND created_at<?`).bind(cutoff).run();
}

async function initDb(db) {
  if (ready) return;
  const sqls = [
    `CREATE TABLE IF NOT EXISTS staff (id INTEGER PRIMARY KEY AUTOINCREMENT, first_name TEXT, last_name TEXT, phone TEXT UNIQUE, pin TEXT, active INTEGER DEFAULT 1)`,
    `CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_name TEXT, is_admin INTEGER, exp INTEGER)`,
    `CREATE TABLE IF NOT EXISTS consoles (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT, model TEXT, serial TEXT, price_hour INTEGER DEFAULT 200, price_night INTEGER DEFAULT 1000, price_day INTEGER DEFAULT 1500, status TEXT DEFAULT 'available')`,
    `CREATE TABLE IF NOT EXISTS rentals (id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_code TEXT UNIQUE, console_id INTEGER, customer_name TEXT, first_name TEXT, last_name TEXT, id_image TEXT, birth_date TEXT, phone TEXT, address TEXT, lat REAL, lng REAL, delivery_mode TEXT, accessories TEXT, duration_label TEXT, hours INTEGER, price_dzd INTEGER, staff_name TEXT, start_at INTEGER, due_at INTEGER, returned_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS blacklist (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, customer_name TEXT, reason TEXT, created_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS bookings (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE, console_id INTEGER, customer_name TEXT, first_name TEXT, last_name TEXT, id_image TEXT, phone TEXT, birth_date TEXT, delivery_mode TEXT, address TEXT, lat REAL, lng REAL, duration_label TEXT, price_dzd INTEGER, status TEXT DEFAULT 'pending', created_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS analytics (id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT, item_label TEXT, created_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`,
    `CREATE TABLE IF NOT EXISTS referrals (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_phone TEXT, owner_name TEXT, visitor_ip TEXT, user_agent TEXT, created_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS install_clicks (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, visitor_ip TEXT, created_at INTEGER)`
  ];
  for (const q of sqls) await db.prepare(q).run();

  // Safe additive migrations for databases created by earlier versions.
  const ensureColumn = async (table, column, definition) => {
    const info = await db.prepare(`PRAGMA table_info(${table})`).all();
    if (!(info.results || []).some(col => col.name === column)) {
      await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
    }
  };
  for (const [table, column, definition] of [
    ["rentals", "first_name", "TEXT"],
    ["rentals", "last_name", "TEXT"],
    ["rentals", "id_image", "TEXT"],
    ["bookings", "first_name", "TEXT"],
    ["bookings", "last_name", "TEXT"],
    ["bookings", "id_image", "TEXT"],
    ["blacklist", "phone", "TEXT"],
    ["consoles", "image_url", "TEXT"],
    ["bookings", "auto_cancelled_at", "INTEGER"],
    ["rentals", "trusted_awarded", "INTEGER DEFAULT 0"],
    ["consoles", "manetas_count", "INTEGER DEFAULT 2"],
    ["consoles", "games_list", "TEXT"],
    ["rentals", "manitas_requested", "INTEGER"],
    ["bookings", "manitas_requested", "INTEGER"],
    ["bookings", "from_app", "INTEGER DEFAULT 0"],
    ["rentals", "from_app", "INTEGER DEFAULT 0"],
    ["rentals", "discount_applied", "INTEGER DEFAULT 0"],
    ["bookings", "ref_owner_phone", "TEXT"]
  ]) await ensureColumn(table, column, definition);
  await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS blacklist_phone_unique ON blacklist(phone) WHERE phone IS NOT NULL AND phone <> ''").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS referrals_owner_idx ON referrals(owner_phone, visitor_ip)").run();
  ready = true;
}

async function auth(req, env) {
  const tok = (req.headers.get("authorization") || "").replace("Bearer ", "");
  if (!tok) return null;
  const row = await env.DB.prepare("SELECT * FROM sessions WHERE token=? AND exp>?").bind(tok, Math.floor(Date.now() / 1000)).first();
  return row ? { name: row.user_name, isAdmin: row.is_admin === 1 } : null;
}

// A referral point counts only when the visitor truly arrived from the Facebook
// in-app browser (FBAN/FBAV). Messenger (Orca/Mess) and WhatsApp are rejected,
// and the same device/IP is counted once per owner.
function classifyFbVisitor(req, url) {
  const ua = String(req.headers.get("user-agent") || "");
  const ref = String(url.searchParams.get("fbref") || req.headers.get("referer") || "");
  const lowUa = ua.toLowerCase();
  const lowRef = ref.toLowerCase();
  const isFb = /FBAN|FBAV/i.test(ua) || lowRef.includes("facebook.com");
  const isMessenger = /Orca|Mess/i.test(ua) || lowRef.includes("messenger.com");
  const isWhatsApp = /WhatsApp/i.test(ua) || lowRef.includes("wa.me") || lowRef.includes("whatsapp.com");
  if (isFb && !isMessenger && !isWhatsApp) return "facebook";
  if (isMessenger) return "messenger";
  if (isWhatsApp) return "whatsapp";
  return "other";
}

async function clientIp(req, env) {
  return req.headers.get("cf-connecting-ip") || "unknown";
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname, now = Math.floor(Date.now() / 1000);
    if (p === "/admin") return env.ASSETS.fetch(new Request(new URL("/admin.html", url), req));
    if (!p.startsWith("/api/") && p !== "/receipt") return env.ASSETS.fetch(req);
    await initDb(env.DB);

    if (p === "/api/public/consoles") {
      await env.DB.prepare("INSERT INTO analytics (event,item_label,created_at) VALUES ('visit','home',?)").bind(now).run();
      const settings = await getSettings(env.DB);
      await autoCancelPending(env.DB, settings.auto_cancel);
      const { results } = await env.DB.prepare(`SELECT c.*, (SELECT due_at FROM rentals r WHERE r.console_id=c.id AND r.returned_at IS NULL LIMIT 1) AS due_at FROM consoles c ORDER BY c.id DESC`).all();
      return json({ consoles: results, settings: { show_two_hours: settings.show_two_hours, referral_enabled: settings.referral_enabled } });
    }

    // Registers a referral participant (name + surname + phone) and returns
    // their unique share link. Data lands in the admin panel instantly.
    if (p === "/api/referral/join" && req.method === "POST") {
      const b = await req.json();
      const firstName = String(b.first_name || "").trim();
      const lastName = String(b.last_name || "").trim();
      const phone = normalizePhone(b.phone || "");
      if (!firstName || !lastName || phone.length < 9) return json({ error: "أكمل الاسم واللقب ورقم هاتف صحيح" }, 400);
      await env.DB.prepare("INSERT INTO referrals (owner_phone,owner_name,visitor_ip,user_agent,created_at) VALUES (?,?,?,?,?)")
        .bind(phone, `${firstName} ${lastName}`, await clientIp(req, env), String(req.headers.get("user-agent") || ""), now).run();
      const settings = await getSettings(env.DB);
      return json({ ok: true, referral_url: `${url.origin}/?ref=${encodeURIComponent(phone)}`, referral_enabled: settings.referral_enabled });
    }

    // Counts a visit through a referral link. Only real Facebook arrivals give
    // the link owner a point; messenger/whatsapp are logged but rejected, and
    // the same IP+device is deduplicated per owner.
    if (p === "/api/referral/visit") {
      const ownerPhone = normalizePhone(url.searchParams.get("ref") || "");
      if (!ownerPhone) return json({ counted: false, reason: "no_ref" });
      const source = classifyFbVisitor(req, url);
      const ip = await clientIp(req, env);
      const ua = String(req.headers.get("user-agent") || "");
      await env.DB.prepare("INSERT INTO analytics (event,item_label,created_at) VALUES ('ref_visit',?,?)").bind(JSON.stringify({ owner: ownerPhone, source }), now).run();
      if (source !== "facebook") return json({ counted: false, reason: source });
      const dup = await env.DB.prepare("SELECT id FROM referrals WHERE owner_phone=? AND visitor_ip=? AND user_agent=? LIMIT 1").bind(ownerPhone, ip, ua).first();
      if (dup) return json({ counted: false, reason: "duplicate" });
      await env.DB.prepare("INSERT INTO referrals (owner_phone,visitor_ip,user_agent,created_at) VALUES (?,?,?,?)").bind(ownerPhone, ip, ua, now).run();
      const total = (await env.DB.prepare("SELECT COUNT(*) AS n FROM referrals WHERE owner_phone=? AND visitor_ip IS NOT NULL").bind(ownerPhone).first())?.n || 0;
      const owner = await env.DB.prepare("SELECT owner_name FROM referrals WHERE owner_phone=? AND owner_name IS NOT NULL ORDER BY id ASC LIMIT 1").bind(ownerPhone).first();
      if (total === 10) await env.DB.prepare("INSERT INTO analytics (event,item_label,created_at) VALUES ('referral_win',?,?)").bind(ownerPhone, now).run();
      return json({ counted: true, total, owner_name: owner?.owner_name || "" });
    }

    // Public referral leaderboard + progress for one phone.
    if (p === "/api/referral/stats") {
      const phone = normalizePhone(url.searchParams.get("phone") || "");
      const leaders = (await env.DB.prepare(`SELECT owner_phone, owner_name, COUNT(*) AS n FROM referrals WHERE visitor_ip IS NOT NULL GROUP BY owner_phone ORDER BY n DESC LIMIT 10`).all()).results;
      const mine = phone ? ((await env.DB.prepare("SELECT COUNT(*) AS n FROM referrals WHERE owner_phone=? AND visitor_ip IS NOT NULL").bind(phone).first())?.n || 0) : null;
      return json({ leaders, mine });
    }

    if (p === "/api/public/book" && req.method === "POST") {
      const b = await req.json();
      const firstName = String(b.first_name || "").trim();
      const lastName = String(b.last_name || "").trim();
      const customerName = String(b.customer_name || `${firstName} ${lastName}`).trim();
      const phone = String(b.phone || "").trim();
      if (!firstName || !lastName || !phone || !b.console_id) return json({ error: "أكمل الاسم واللقب والهاتف والجهاز" }, 400);
      if (!b.id_image || !String(b.id_image).startsWith("data:image/")) return json({ error: "صورة بطاقة التعريف إلزامية" }, 400);
      if (!isAdult(b.birth_date)) return json({ error: "🚫 عذراً: الكراء ممنوع لأقل من 18 سنة (قاصر)" }, 403);
      const phoneKey = normalizePhone(phone);
      const bl = await env.DB.prepare("SELECT reason FROM blacklist WHERE phone=?").bind(phoneKey).first();
      if (bl) return json({ error: "🚫 الزبون في القائمة السوداء: " + bl.reason }, 403);

      // Auto 20% discount for winners of the Facebook referral contest.
      const refPoints = (await env.DB.prepare("SELECT COUNT(*) AS n FROM referrals WHERE owner_phone=? AND visitor_ip IS NOT NULL").bind(phoneKey).first())?.n || 0;
      const discount = refPoints >= 10 ? 1 : 0;
      const basePrice = Number(b.price_dzd || 0);
      const finalPrice = discount ? Math.round(basePrice * 0.8) : basePrice;

      const code = "BK-" + Math.floor(1000 + Math.random() * 9000);
      const con = await env.DB.prepare("SELECT label FROM consoles WHERE id=?").bind(b.console_id).first();
      await env.DB.prepare(`INSERT INTO bookings (code,console_id,customer_name,first_name,last_name,id_image,phone,birth_date,delivery_mode,address,lat,lng,duration_label,price_dzd,created_at,manitas_requested,from_app,ref_owner_phone) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(code, b.console_id, customerName, firstName, lastName, b.id_image, phone, b.birth_date, b.delivery_mode || "driver", b.address || "", b.lat || null, b.lng || null, b.duration_label || "", finalPrice, now, Math.max(1, Math.min(8, Number(b.manitas_requested || 2))), b.from_app ? 1 : 0, discount ? phoneKey : null).run();
      await env.DB.prepare("INSERT INTO analytics (event,item_label,created_at) VALUES ('demand',?,?)").bind(con?.label || "PS", now).run();
      return json({ ok: true, code, discount_applied: discount, final_price: finalPrice });
    }

    if (p === "/receipt") {
      const code = url.searchParams.get("code") || "";
      const r = await env.DB.prepare(`SELECT r.*, c.label, c.model, c.serial FROM rentals r JOIN consoles c ON c.id=r.console_id WHERE r.receipt_code=?`).bind(code).first();
      if (!r) return new Response("الوصل غير موجود", { status: 404 });
      const gps = (r.lat && r.lng) ? `<p><b>موقع GPS:</b> ${r.lat}, ${r.lng}</p>` : "";
      const hours = Number(r.hours || 0);
      const price = Number(r.price_dzd || 0);
      const hourPrice = hours > 0 ? Math.round(price / hours) : 0;
      const discountNote = r.discount_applied ? `<p style="background:#14532d;color:#bbf7d0;border-radius:8px;padding:8px;font-weight:bold">🎉 خصم 20% مطبّق تلقائياً (10 مشاركات فيسبوك)</p>` : "";
      const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>وصل ${esc(r.receipt_code)}</title>
      <style>body{font-family:Tahoma,sans-serif;max-width:360px;margin:16px auto;padding:16px;border:2px dashed #111}h2{margin:0 0 8px;text-align:center}h2 small{font-size:12px;color:#444}p{margin:5px 0;font-size:13px}.qr{display:block;margin:10px auto}.pen{background:#fef2f2;border:1.5px solid #dc2626;color:#991b1b;border-radius:8px;padding:8px;font-size:12px;font-weight:bold;margin:8px 0}@media print{button{display:none}}</style></head><body>
      <h2>🎮 matene PlayStation<br><small>الخدمات الذكية في ثنية الحد — وصل كراء رسمي</small></h2><hr>
      <p><b>رقم الوصل:</b> ${esc(r.receipt_code)}</p><p><b>الجهاز:</b> ${esc(r.label)} (${esc(r.model)})</p><p><b>الرقم التسلسلي:</b> ${esc(r.serial)}</p>
      <p><b>الزبون (+18):</b> ${esc(r.customer_name)}</p><p><b>الهاتف:</b> <a href="tel:${esc(r.phone)}">${esc(r.phone)}</a></p>
      <p><b>السكن:</b> ${esc(r.address)}</p>${gps}<p><b>الملحقات:</b> ${esc(r.accessories)}</p>
      <p><b>عدد المانيطات المطلوبة:</b> ${esc(r.manitas_requested || 2)}</p>
      <p><b>⏰ وقت بداية الكراء:</b> ${fmtDT(r.start_at)}</p><p><b>⏳ وقت الإرجاع المتفق عليه:</b> ${fmtDT(r.due_at)} (${esc(r.duration_label)})</p>
      <div class="pen">⚠️ تنبيه رسمي: في حال تجاوز وقت الإرجاع المتفق عليه، تُطبَّق غرامة تأخير (Pénalité) بحوالي ${hourPrice} دج عن كل ساعة تأخير أو جزء منها، تُضاف فوق مبلغ الكراء الأصلي.</div>
      ${discountNote}
      <p><b>المدة:</b> ${esc(r.duration_label)} | <b>المبلغ:</b> ${price} دج</p><p><b>المسؤول:</b> ${esc(r.staff_name)}</p>
      <img class="qr" src="https://api.qrserver.com/v1/create-qr-code/?size=120x120&data=${encodeURIComponent(r.receipt_code)}">
      <button onclick="window.print()" style="width:100%;padding:10px;font-weight:bold">🖨️ طباعة الوصل</button></body></html>`;
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    }

    if (p === "/api/login" && req.method === "POST") {
      const { phone, pin } = await req.json();
      let name = "", isAdmin = 0;
      const phoneStr = String(phone || "").trim();
      const pinStr = String(pin || "").trim();
      const adminPassword = String(env.ADMIN_PASSWORD || "").trim();
      if (!phoneStr && ((adminPassword && pinStr === adminPassword) || (!adminPassword && pinStr === "matene2026"))) { name = "المدير العام"; isAdmin = 1; }
      else {
        const s = await env.DB.prepare("SELECT * FROM staff WHERE phone=? AND pin=? AND active=1").bind(phoneStr, pinStr).first();
        if (!s) return json({ error: "بيانات الدخول غير صحيحة" }, 401);
        name = `${s.first_name} ${s.last_name}`;
      }
      const token = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO sessions VALUES (?,?,?,?)").bind(token, name, isAdmin, now + 86400).run();
      return json({ ok: true, token, name, isAdmin });
    }

    const user = await auth(req, env);
    if (!user) return json({ error: "غير مصرح" }, 401);

    if (p === "/api/state") {
      const settings = await getSettings(env.DB);
      await autoCancelPending(env.DB, settings.auto_cancel);
      const consoles = (await env.DB.prepare(`SELECT c.*, r.id AS rental_id, r.receipt_code, r.customer_name, r.phone AS r_phone, r.address, r.lat, r.lng, r.due_at, r.staff_name, r.id_image, r.start_at, r.hours AS r_hours, r.price_dzd AS r_price, r.duration_label AS r_duration, r.manitas_requested AS r_manitas FROM consoles c LEFT JOIN rentals r ON r.console_id=c.id AND r.returned_at IS NULL ORDER BY c.id DESC`).all()).results;
      const pending = (await env.DB.prepare(`SELECT b.*, c.label AS c_label FROM bookings b LEFT JOIN consoles c ON c.id=b.console_id WHERE b.status='pending' ORDER BY b.id DESC`).all()).results;
      const staff = user.isAdmin ? (await env.DB.prepare("SELECT id,first_name,last_name,phone,active FROM staff ORDER BY id DESC").all()).results : [];

      const dayStart = now - (now % 86400);
      const today = (await env.DB.prepare("SELECT COUNT(*) AS n FROM analytics WHERE event='visit' AND created_at>=?").bind(dayStart).first())?.n || 0;
      const total = (await env.DB.prepare("SELECT COUNT(*) AS n FROM analytics WHERE event='visit'").first())?.n || 0;
      const top = (await env.DB.prepare("SELECT item_label, COUNT(*) AS n FROM analytics WHERE event='demand' GROUP BY item_label ORDER BY n DESC LIMIT 3").all()).results;
      const installClicks = (await env.DB.prepare("SELECT COUNT(*) AS n FROM install_clicks WHERE kind='click'").first())?.n || 0;
      const installClicksToday = (await env.DB.prepare("SELECT COUNT(*) AS n FROM install_clicks WHERE kind='click' AND created_at>=?").bind(dayStart).first())?.n || 0;
      const installed = (await env.DB.prepare("SELECT COUNT(*) AS n FROM install_clicks WHERE kind='installed'").first())?.n || 0;
      const appBookings = (await env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE from_app=1").first())?.n || 0;
      const referralLeaders = (await env.DB.prepare(`SELECT owner_phone, MAX(owner_name) AS owner_name, COUNT(*) AS n FROM referrals WHERE visitor_ip IS NOT NULL GROUP BY owner_phone ORDER BY n DESC LIMIT 20`).all()).results;
      const winners = (await env.DB.prepare("SELECT item_label, created_at FROM analytics WHERE event='referral_win' ORDER BY created_at DESC LIMIT 50").all()).results;

      return json({
        user, consoles, pending, staff,
        settings: { show_two_hours: settings.show_two_hours, auto_cancel: settings.auto_cancel, penalty_dzd_per_hour: settings.penalty_dzd_per_hour, referral_enabled: settings.referral_enabled },
        stats: { today, total, top, install_clicks: installClicks, install_clicks_today: installClicksToday, installed, app_bookings: appBookings },
        referrals: { leaders: referralLeaders, winners }
      });
    }

    if (p === "/api/settings" && req.method === "POST" && user.isAdmin) {
      const b = await req.json();
      if ("show_two_hours" in b) await setSetting(env.DB, "show_two_hours", b.show_two_hours ? "1" : "0");
      if ("auto_cancel" in b) await setSetting(env.DB, "auto_cancel", b.auto_cancel ? "1" : "0");
      if ("penalty_dzd_per_hour" in b) await setSetting(env.DB, "penalty_dzd_per_hour", Math.max(0, Number(b.penalty_dzd_per_hour) || 0));
      if ("referral_enabled" in b) await setSetting(env.DB, "referral_enabled", b.referral_enabled ? "1" : "0");
      return json({ ok: true });
    }

    // Admin: reset/cancel a winner's referral counter.
    if (p === "/api/referral/reset" && req.method === "POST" && user.isAdmin) {
      const b = await req.json();
      const phone = normalizePhone(b.phone || "");
      if (!phone) return json({ error: "أدخل رقم صحيح" }, 400);
      await env.DB.prepare("DELETE FROM referrals WHERE owner_phone=?").bind(phone).run();
      return json({ ok: true });
    }

    if (p === "/api/check-id") {
      const phone = normalizePhone(url.searchParams.get("phone") || "");
      const bl = phone ? await env.DB.prepare("SELECT * FROM blacklist WHERE phone=?").bind(phone).first() : null;
      return json({ blacklisted: bl || null });
    }

    if (p === "/api/rent" && req.method === "POST") {
      const b = await req.json();
      const firstName = String(b.first_name || "").trim();
      const lastName = String(b.last_name || "").trim();
      const customerName = String(b.customer_name || `${firstName} ${lastName}`).trim();
      const phone = String(b.phone || "").trim();
      if (!b.console_id || !firstName || !lastName || !phone) return json({ error: "أكمل الاسم واللقب والهاتف والجهاز" }, 400);
      if (!isAdult(b.birth_date)) return json({ error: "🚫 ممنوع الكراء لقاصر (أقل من 18 سنة)!" }, 403);

      let idImage = b.id_image || "";
      if (b.pending_id && !idImage) {
        const pending = await env.DB.prepare("SELECT id_image FROM bookings WHERE id=?").bind(b.pending_id).first();
        idImage = pending?.id_image || "";
      }
      if (!idImage || !String(idImage).startsWith("data:image/")) return json({ error: "صورة بطاقة التعريف إلزامية" }, 400);

      const phoneKey = normalizePhone(phone);
      const bl = await env.DB.prepare("SELECT * FROM blacklist WHERE phone=?").bind(phoneKey).first();
      if (bl) return json({ error: "🚫 الزبون في القائمة السوداء: " + bl.reason }, 403);

      // Auto 20% referral discount re-checked server-side at rental time.
      const refPoints = (await env.DB.prepare("SELECT COUNT(*) AS n FROM referrals WHERE owner_phone=? AND visitor_ip IS NOT NULL").bind(phoneKey).first())?.n || 0;
      const discount = refPoints >= 10 ? 1 : 0;
      const basePrice = Number(b.price_dzd || 0);
      const finalPrice = discount ? Math.round(basePrice * 0.8) : basePrice;

      const code = "PS-" + Math.floor(100000 + Math.random() * 900000);
      const hrs = Number(b.hours || 24);
      await env.DB.prepare(`INSERT INTO rentals (receipt_code,console_id,customer_name,first_name,last_name,id_image,birth_date,phone,address,lat,lng,delivery_mode,accessories,duration_label,hours,price_dzd,staff_name,start_at,due_at,manitas_requested,from_app,discount_applied) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(code, b.console_id, customerName, firstName, lastName, idImage, b.birth_date, phone, b.address || "", b.lat || null, b.lng || null, b.delivery_mode || "pickup", b.accessories || "", b.duration_label || "", hrs, finalPrice, user.name, now, now + hrs * 3600, Math.max(1, Math.min(8, Number(b.manitas_requested || 2))), b.from_app ? 1 : 0, discount).run();
      await env.DB.prepare("UPDATE consoles SET status='rented' WHERE id=?").bind(b.console_id).run();
      if (b.pending_id) await env.DB.prepare("UPDATE bookings SET status='done' WHERE id=?").bind(b.pending_id).run();
      return json({ ok: true, receipt_code: code, discount_applied: discount, final_price: finalPrice });
    }

    if (p === "/api/return" && req.method === "POST") {
      const { console_id } = await req.json();
      const rental = await env.DB.prepare("SELECT * FROM rentals WHERE console_id=? AND returned_at IS NULL").bind(console_id).first();
      if (rental) {
        const late = now > Number(rental.due_at || 0);
        if (!late && !rental.trusted_awarded) {
          await env.DB.prepare("UPDATE rentals SET trusted_awarded=1, returned_at=? WHERE id=?").bind(now, rental.id).run();
          const cnt = (await env.DB.prepare("SELECT COUNT(*) AS n FROM rentals WHERE phone=? AND trusted_awarded=1").bind(normalizePhone(rental.phone)).first())?.n || 0;
          if (cnt >= 1) await env.DB.prepare("INSERT INTO analytics (event,item_label,created_at) VALUES ('trusted',?,?)").bind(normalizePhone(rental.phone), now).run();
        } else {
          await env.DB.prepare("UPDATE rentals SET returned_at=? WHERE id=?").bind(now, rental.id).run();
        }
      }
      await env.DB.prepare("UPDATE consoles SET status='available' WHERE id=?").bind(console_id).run();
      return json({ ok: true });
    }

    if (p === "/api/console" && req.method === "POST") {
      const b = await req.json();
      const img = String(b.image_url || "");
      if (img && !img.startsWith("data:image/")) return json({ error: "صورة الجهاز غير صالحة" }, 400);
      await env.DB.prepare("INSERT INTO consoles (label,model,serial,price_hour,price_night,price_day,image_url,manetas_count,games_list) VALUES (?,?,?,?,?,?,?,?,?)")
        .bind(String(b.label || ""), String(b.model || ""), String(b.serial || ""), Number(b.price_hour || 200), Number(b.price_night || 1000), Number(b.price_day || 1500), img, Math.max(1, Math.min(8, Number(b.manetas_count || 2))), String(b.games_list || "").trim()).run();
      return json({ ok: true });
    }

    if (p === "/api/console-image" && req.method === "POST") {
      const b = await req.json();
      const img = String(b.image_url || "");
      if (!b.id || !img.startsWith("data:image/")) return json({ error: "صورة غير صالحة" }, 400);
      await env.DB.prepare("UPDATE consoles SET image_url=? WHERE id=?").bind(img, b.id).run();
      return json({ ok: true });
    }

    if (p === "/api/staff" && req.method === "POST" && user.isAdmin) {
      const b = await req.json();
      if (b.toggle_id) { await env.DB.prepare("UPDATE staff SET active=1-active WHERE id=?").bind(b.toggle_id).run(); return json({ ok: true }); }
      if (!b.first_name || !b.last_name || !b.phone || String(b.pin || "").length < 4) return json({ error: "أدخل الاسم واللقب والهاتف وكود 4 أرقام" }, 400);
      await env.DB.prepare("INSERT INTO staff (first_name,last_name,phone,pin) VALUES (?,?,?,?)").bind(b.first_name.trim(), b.last_name.trim(), b.phone.trim(), String(b.pin).trim()).run();
      return json({ ok: true });
    }

    if (p === "/api/blacklist" && req.method === "POST") {
      const b = await req.json();
      const phone = normalizePhone(b.phone || "");
      if (!phone || phone.length < 9) return json({ error: "أدخل رقم هاتف صحيحاً لإضافته للقائمة السوداء" }, 400);
      await env.DB.prepare("INSERT OR REPLACE INTO blacklist (phone,customer_name,reason,created_at) VALUES (?,?,?,?)")
        .bind(phone, String(b.customer_name || "").trim(), String(b.reason || "").trim(), now).run();
      return json({ ok: true });
    }

    if (p === "/api/book-status" && req.method === "POST" && user.isAdmin) {
      const b = await req.json();
      if (b.id) await env.DB.prepare("UPDATE bookings SET status='cancelled', auto_cancelled_at=? WHERE id=? AND status='pending'").bind(now, b.id).run();
      return json({ ok: true });
    }

    // PWA install funnel: kind = "click" (user tapped the install bar) or
    // "installed" (app_install event fired from the standalone app).
    if (p === "/api/install-track" && req.method === "POST") {
      const b = await req.json();
      const kind = b.kind === "installed" ? "installed" : "click";
      await env.DB.prepare("INSERT INTO install_clicks (kind,visitor_ip,created_at) VALUES (?,?,?)").bind(kind, await clientIp(req, env), now).run();
      return json({ ok: true });
    }

    return json({ error: "Not found" }, 404);
  }
};
