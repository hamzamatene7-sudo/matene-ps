let ready = false;
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json; charset=utf-8" } });
const esc = v => String(v ?? "").replace(/[&<>"']/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));

function isAdult(dob) {
  if (!dob || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) return false;
  const [y, m, d] = dob.split("-").map(Number);
  const t = new Date();
  let age = t.getFullYear() - y;
  if (t.getMonth() + 1 < m || (t.getMonth() + 1 === m && t.getDate() < d)) age--;
  return age >= 18;
}

async function initDb(db) {
  if (ready) return;
  const sqls = [
    `CREATE TABLE IF NOT EXISTS staff (id INTEGER PRIMARY KEY AUTOINCREMENT, first_name TEXT, last_name TEXT, phone TEXT UNIQUE, pin TEXT, active INTEGER DEFAULT 1)`,
    `CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_name TEXT, is_admin INTEGER, exp INTEGER)`,
    `CREATE TABLE IF NOT EXISTS consoles (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT, model TEXT, serial TEXT, price_hour INTEGER DEFAULT 200, price_night INTEGER DEFAULT 1000, price_day INTEGER DEFAULT 1500, status TEXT DEFAULT 'available')`,
    `CREATE TABLE IF NOT EXISTS rentals (id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_code TEXT UNIQUE, console_id INTEGER, customer_name TEXT, national_id TEXT, birth_date TEXT, phone TEXT, address TEXT, lat REAL, lng REAL, delivery_mode TEXT, accessories TEXT, duration_label TEXT, hours INTEGER, price_dzd INTEGER, staff_name TEXT, start_at INTEGER, due_at INTEGER, returned_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS blacklist (id INTEGER PRIMARY KEY AUTOINCREMENT, national_id TEXT UNIQUE, customer_name TEXT, reason TEXT, created_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS bookings (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE, console_id INTEGER, customer_name TEXT, phone TEXT, birth_date TEXT, delivery_mode TEXT, address TEXT, lat REAL, lng REAL, duration_label TEXT, price_dzd INTEGER, status TEXT DEFAULT 'pending', created_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS analytics (id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT, item_label TEXT, created_at INTEGER)`
  ];
  for (const q of sqls) await db.prepare(q).run();
  ready = true;
}

async function auth(req, env) {
  const tok = (req.headers.get("authorization") || "").replace("Bearer ", "");
  if (!tok) return null;
  const row = await env.DB.prepare("SELECT * FROM sessions WHERE token=? AND exp>?").bind(tok, Math.floor(Date.now() / 1000)).first();
  return row ? { name: row.user_name, isAdmin: row.is_admin === 1 } : null;
}
export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname, now = Math.floor(Date.now() / 1000);
    if (p === "/admin") return env.ASSETS.fetch(new Request(new URL("/admin.html", url), req));
    if (!p.startsWith("/api/") && p !== "/receipt") return env.ASSETS.fetch(req);
    await initDb(env.DB);

    if (p === "/api/public/consoles") {
      await env.DB.prepare("INSERT INTO analytics (event,item_label,created_at) VALUES ('visit','home',?)").bind(now).run();
      const { results } = await env.DB.prepare(`SELECT c.*, (SELECT due_at FROM rentals r WHERE r.console_id=c.id AND r.returned_at IS NULL LIMIT 1) AS due_at FROM consoles c ORDER BY c.id DESC`).all();
      return json({ consoles: results });
    }

    if (p === "/api/public/book" && req.method === "POST") {
      const b = await req.json();
      if (!b.customer_name || !b.phone || !b.console_id) return json({ error: "أكمل الاسم والهاتف والجهاز" }, 400);
      if (!isAdult(b.birth_date)) return json({ error: "🚫 عذراً: الكراء ممنوع لأقل من 18 سنة (قاصر)" }, 403);
      const code = "BK-" + Math.floor(1000 + Math.random() * 9000);
      const con = await env.DB.prepare("SELECT label FROM consoles WHERE id=?").bind(b.console_id).first();
      await env.DB.prepare(`INSERT INTO bookings (code,console_id,customer_name,phone,birth_date,delivery_mode,address,lat,lng,duration_label,price_dzd,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(code, b.console_id, b.customer_name, b.phone, b.birth_date, b.delivery_mode || "driver", b.address || "", b.lat || null, b.lng || null, b.duration_label || "", Number(b.price_dzd || 0), now).run();
      await env.DB.prepare("INSERT INTO analytics (event,item_label,created_at) VALUES ('demand',?,?)").bind(con?.label || "PS", now).run();
      return json({ ok: true, code });
    }

    if (p === "/receipt") {
      const code = url.searchParams.get("code") || "";
      const r = await env.DB.prepare(`SELECT r.*, c.label, c.model, c.serial FROM rentals r JOIN consoles c ON c.id=r.console_id WHERE r.receipt_code=?`).bind(code).first();
      if (!r) return new Response("الوصل غير موجود", { status: 404 });
      const gps = (r.lat && r.lng) ? `<p><b>موقع GPS:</b> ${r.lat}, ${r.lng}</p>` : "";
      const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>وصل ${esc(r.receipt_code)}</title>
      <style>body{font-family:Tahoma,sans-serif;max-width:340px;margin:16px auto;padding:16px;border:2px dashed #111}h2{margin:0 0 8px;text-align:center}p{margin:5px 0;font-size:13px}.qr{display:block;margin:10px auto}@media print{button{display:none}}</style></head><body>
      <h2>🎮 matene PlayStation<br><small>ثنية الحد — وصل كراء</small></h2><hr>
      <p><b>رقم الوصل:</b> ${esc(r.receipt_code)}</p><p><b>الجهاز:</b> ${esc(r.label)} (${esc(r.model)})</p><p><b>الرقم التسلسلي:</b> ${esc(r.serial)}</p>
      <p><b>الزبون (+18):</b> ${esc(r.customer_name)}</p><p><b>الهاتف:</b> ${esc(r.phone)}</p><p><b>بطاقة التعريف:</b> ${esc(r.national_id)}</p>
      <p><b>السكن:</b> ${esc(r.address)}</p>${gps}<p><b>الملحقات:</b> ${esc(r.accessories)}</p>
      <p><b>المدة:</b> ${esc(r.duration_label)} | <b>المبلغ:</b> ${esc(r.price_dzd)} دج</p><p><b>المسؤول:</b> ${esc(r.staff_name)}</p>
      <img class="qr" src="https://qrserver.com{encodeURIComponent(r.receipt_code)}">
      <button onclick="window.print()" style="width:100%;padding:10px;font-weight:bold">🖨️ طباعة الوصل</button></body></html>`;
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    }

    if (p === "/api/login" && req.method === "POST") {
      const { phone, pin } = await req.json();
      let name = "", isAdmin = 0;
      if (!phone && env.ADMIN_PASSWORD && pin === env.ADMIN_PASSWORD) { name = "المدير العام"; isAdmin = 1; }
      else {
        const s = await env.DB.prepare("SELECT * FROM staff WHERE phone=? AND pin=? AND active=1").bind(String(phone || "").trim(), String(pin || "").trim()).first();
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
      const consoles = (await env.DB.prepare(`SELECT c.*, r.id AS rental_id, r.receipt_code, r.customer_name, r.phone AS r_phone, r.address, r.lat, r.lng, r.due_at, r.staff_name FROM consoles c LEFT JOIN rentals r ON r.console_id=c.id AND r.returned_at IS NULL ORDER BY c.id DESC`).all()).results;
      const pending = (await env.DB.prepare(`SELECT b.*, c.label AS c_label FROM bookings b LEFT JOIN consoles c ON c.id=b.console_id WHERE b.status='pending' ORDER BY b.id DESC`).all()).results;
      const staff = user.isAdmin ? (await env.DB.prepare("SELECT id,first_name,last_name,phone,active FROM staff ORDER BY id DESC").all()).results : [];
      const dayStart = now - (now % 86400);
      const today = (await env.DB.prepare("SELECT COUNT(*) AS n FROM analytics WHERE event='visit' AND created_at>=?").bind(dayStart).first())?.n || 0;
      const total = (await env.DB.prepare("SELECT COUNT(*) AS n FROM analytics WHERE event='visit'").first())?.n || 0;
      const top = (await env.DB.prepare("SELECT item_label, COUNT(*) AS n FROM analytics WHERE event='demand' GROUP BY item_label ORDER BY n DESC LIMIT 3").all()).results;
      return json({ user, consoles, pending, staff, stats: { today, total, top } });
    }

    if (p === "/api/check-id") {
      const nid = (url.searchParams.get("nid") || "").trim();
      const bl = nid ? await env.DB.prepare("SELECT * FROM blacklist WHERE national_id=?").bind(nid).first() : null;
      return json({ blacklisted: bl || null });
    }

    if (p === "/api/rent" && req.method === "POST") {
      const b = await req.json();
      if (!b.console_id || !b.customer_name || !b.national_id || !b.phone) return json({ error: "أكمل كل الحقول الإجبارية" }, 400);
      if (!isAdult(b.birth_date)) return json({ error: "🚫 ممنوع الكراء لقاصر (أقل من 18 سنة)!" }, 403);
      const bl = await env.DB.prepare("SELECT * FROM blacklist WHERE national_id=?").bind(String(b.national_id).trim()).first();
      if (bl) return json({ error: "🚫 الزبون في القائمة السوداء: " + bl.reason }, 403);
      const code = "PS-" + Math.floor(100000 + Math.random() * 900000);
      const hrs = Number(b.hours || 24);
      await env.DB.prepare(`INSERT INTO rentals (receipt_code,console_id,customer_name,national_id,birth_date,phone,address,lat,lng,delivery_mode,accessories,duration_label,hours,price_dzd,staff_name,start_at,due_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(code, b.console_id, b.customer_name, b.national_id, b.birth_date, b.phone, b.address || "", b.lat || null, b.lng || null, b.delivery_mode || "pickup", b.accessories || "", b.duration_label || "", hrs, Number(b.price_dzd || 0), user.name, now, now + hrs * 3600).run();
      await env.DB.prepare("UPDATE consoles SET status='rented' WHERE id=?").bind(b.console_id).run();
      if (b.pending_id) await env.DB.prepare("UPDATE bookings SET status='done' WHERE id=?").bind(b.pending_id).run();
      return json({ ok: true, receipt_code: code });
    }

    if (p === "/api/return" && req.method === "POST") {
      const { console_id } = await req.json();
      await env.DB.prepare("UPDATE rentals SET returned_at=? WHERE console_id=? AND returned_at IS NULL").bind(now, console_id).run();
      await env.DB.prepare("UPDATE consoles SET status='available' WHERE id=?").bind(console_id).run();
      return json({ ok: true });
    }

    if (p === "/api/console" && req.method === "POST") {
      const b = await req.json();
      await env.DB.prepare("INSERT INTO consoles (label,model,serial,price_hour,price_night,price_day) VALUES (?,?,?,?,?,?)").bind(b.label, b.model, b.serial, Number(b.price_hour || 200), Number(b.price_night || 1000), Number(b.price_day || 1500)).run();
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
      await env.DB.prepare("INSERT OR REPLACE INTO blacklist (national_id,customer_name,reason,created_at) VALUES (?,?,?,?)").bind(b.national_id.trim(), b.customer_name || "", b.reason || "", now).run();
      return json({ ok: true });
    }

    return json({ error: "Not found" }, 404);
  }
};
        
