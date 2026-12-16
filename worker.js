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
  const s = { show_two_hours: "0", auto_cancel: "1", penalty_dzd_per_hour: 200, delivery_url: "https://thenia-delivery-v2.hamzamatene7.workers.dev" };
  for (const r of rows) s[r.key] = r.value;
  s.show_two_hours = String(s.show_two_hours) === "1";
  s.auto_cancel = String(s.auto_cancel) === "1";
  s.penalty_dzd_per_hour = Number(s.penalty_dzd_per_hour) || 0;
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
    `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`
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
    ["rentals", "trusted_awarded", "INTEGER DEFAULT 0"]
  ]) await ensureColumn(table, column, definition);
  await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS blacklist_phone_unique ON blacklist(phone) WHERE phone IS NOT NULL AND phone <> ''").run();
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
      const settings = await getSettings(env.DB);
      await autoCancelPending(env.DB, settings.auto_cancel);
      const { results } = await env.DB.prepare(`SELECT c.*, (SELECT due_at FROM rentals r WHERE r.console_id=c.id AND r.returned_at IS NULL LIMIT 1) AS due_at FROM consoles c ORDER BY c.id DESC`).all();
      return json({ consoles: results, settings: { show_two_hours: settings.show_two_hours } });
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
      const code = "BK-" + Math.floor(1000 + Math.random() * 9000);
      const con = await env.DB.prepare("SELECT label FROM consoles WHERE id=?").bind(b.console_id).first();
      await env.DB.prepare(`INSERT INTO bookings (code,console_id,customer_name,first_name,last_name,id_image,phone,birth_date,delivery_mode,address,lat,lng,duration_label,price_dzd,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(code, b.console_id, customerName, firstName, lastName, b.id_image, phone, b.birth_date, b.delivery_mode || "driver", b.address || "", b.lat || null, b.lng || null, b.duration_label || "", Number(b.price_dzd || 0), now).run();
      await env.DB.prepare("INSERT INTO analytics (event,item_label,created_at) VALUES ('demand',?,?)").bind(con?.label || "PS", now).run();
      return json({ ok: true, code });
    }

    if (p === "/receipt") {
      const code = url.searchParams.get("code") || "";
      const r = await env.DB.prepare(`SELECT r.*, c.label, c.model, c.serial FROM rentals r JOIN consoles c ON c.id=r.console_id WHERE r.receipt_code=?`).bind(code).first();
      if (!r) return new Response("الوصل غير موجود", { status: 404 });
      const gps = (r.lat && r.lng) ? `<p><b>موقع GPS:</b> ${r.lat}, ${r.lng}</p>` : "";
      const hours = Number(r.hours || 0);
      const price = Number(r.price_dzd || 0);
      const hourPrice = hours > 0 ? Math.round(price / hours) : 0;
      const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>وصل ${esc(r.receipt_code)}</title>
      <style>body{font-family:Tahoma,sans-serif;max-width:360px;margin:16px auto;padding:16px;border:2px dashed #111}h2{margin:0 0 8px;text-align:center}h2 small{font-size:12px;color:#444}p{margin:5px 0;font-size:13px}.qr{display:block;margin:10px auto}.pen{background:#fef2f2;border:1.5px solid #dc2626;color:#991b1b;border-radius:8px;padding:8px;font-size:12px;font-weight:bold;margin:8px 0}@media print{button{display:none}}</style></head><body>
      <h2>🎮 matene PlayStation<br><small>الخدمات الذكية في ثنية الحد — وصل كراء رسمي</small></h2><hr>
      <p><b>رقم الوصل:</b> ${esc(r.receipt_code)}</p><p><b>الجهاز:</b> ${esc(r.label)} (${esc(r.model)})</p><p><b>الرقم التسلسلي:</b> ${esc(r.serial)}</p>
      <p><b>الزبون (+18):</b> ${esc(r.customer_name)}</p><p><b>الهاتف:</b> <a href="tel:${esc(r.phone)}">${esc(r.phone)}</a></p>
      <p><b>السكن:</b> ${esc(r.address)}</p>${gps}<p><b>الملحقات:</b> ${esc(r.accessories)}</p>
      <p><b>⏰ وقت بداية الكراء:</b> ${fmtDT(r.start_at)}</p><p><b>⏳ وقت الإرجاع المتفق عليه:</b> ${fmtDT(r.due_at)} (${esc(r.duration_label)})</p>
      <div class="pen">⚠️ تنبيه رسمي: في حال تجاوز وقت الإرجاع المتفق عليه، تُطبَّق غرامة تأخير (Pénalité) بحوالي ${hourPrice} دج عن كل ساعة تأخير أو جزء منها، تُضاف فوق مبلغ الكراء الأصلي.</div>
      <p><b>المدة:</b> ${esc(r.duration_label)} | <b>المبلغ:</b> ${price} دج</p><p><b>المسؤول:</b> ${esc(r.staff_name)}</p>
      <img class="qr" src="https://api.qrserver.com/v1/create-qr-code/?size=120x120&data=${encodeURIComponent(r.receipt_code)}">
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
      const settings = await getSettings(env.DB);
      await autoCancelPending(env.DB, settings.auto_cancel);
      const consoles = (await env.DB.prepare(`SELECT c.*, r.id AS rental_id, r.receipt_code, r.customer_name, r.phone AS r_phone, r.address, r.lat, r.lng, r.due_at, r.staff_name, r.id_image, r.start_at, r.hours AS r_hours, r.price_dzd AS r_price, r.duration_label AS r_duration FROM consoles c LEFT JOIN rentals r ON r.console_id=c.id AND r.returned_at IS NULL ORDER BY c.id DESC`).all()).results;
      const pending = (await env.DB.prepare(`SELECT b.*, c.label AS c_label FROM bookings b LEFT JOIN consoles c ON c.id=b.console_id WHERE b.status='pending' ORDER BY b.id DESC`).all()).results;
      const staff = user.isAdmin ? (await env.DB.prepare("SELECT id,first_name,last_name,phone,active FROM staff ORDER BY id DESC").all()).results : [];
      const dayStart = now - (now % 86400);
      const today = (await env.DB.prepare("SELECT COUNT(*) AS n FROM analytics WHERE event='visit' AND created_at>=?").bind(dayStart).first())?.n || 0;
      const total = (await env.DB.prepare("SELECT COUNT(*) AS n FROM analytics WHERE event='visit'").first())?.n || 0;
      const top = (await env.DB.prepare("SELECT item_label, COUNT(*) AS n FROM analytics WHERE event='demand' GROUP BY item_label ORDER BY n DESC LIMIT 3").all()).results;
      return json({ user, consoles, pending, staff, settings: { show_two_hours: settings.show_two_hours, auto_cancel: settings.auto_cancel, penalty_dzd_per_hour: settings.penalty_dzd_per_hour }, stats: { today, total, top } });
    }

    if (p === "/api/settings" && req.method === "POST" && user.isAdmin) {
      const b = await req.json();
      if ("show_two_hours" in b) await setSetting(env.DB, "show_two_hours", b.show_two_hours ? "1" : "0");
      if ("auto_cancel" in b) await setSetting(env.DB, "auto_cancel", b.auto_cancel ? "1" : "0");
      if ("penalty_dzd_per_hour" in b) await setSetting(env.DB, "penalty_dzd_per_hour", Math.max(0, Number(b.penalty_dzd_per_hour) || 0));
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

      const code = "PS-" + Math.floor(100000 + Math.random() * 900000);
      const hrs = Number(b.hours || 24);
      await env.DB.prepare(`INSERT INTO rentals (receipt_code,console_id,customer_name,first_name,last_name,id_image,birth_date,phone,address,lat,lng,delivery_mode,accessories,duration_label,hours,price_dzd,staff_name,start_at,due_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(code, b.console_id, customerName, firstName, lastName, idImage, b.birth_date, phone, b.address || "", b.lat || null, b.lng || null, b.delivery_mode || "pickup", b.accessories || "", b.duration_label || "", hrs, Number(b.price_dzd || 0), user.name, now, now + hrs * 3600).run();
      await env.DB.prepare("UPDATE consoles SET status='rented' WHERE id=?").bind(b.console_id).run();
      if (b.pending_id) await env.DB.prepare("UPDATE bookings SET status='done' WHERE id=?").bind(b.pending_id).run();
      return json({ ok: true, receipt_code: code });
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
      await env.DB.prepare("INSERT INTO consoles (label,model,serial,price_hour,price_night,price_day,image_url) VALUES (?,?,?,?,?,?,?)").bind(String(b.label || ""), String(b.model || ""), String(b.serial || ""), Number(b.price_hour || 200), Number(b.price_night || 1000), Number(b.price_day || 1500), img).run();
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

    return json({ error: "Not found" }, 404);
  }
};
          
