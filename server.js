// NoraGold server — Node.js 18+, no external packages
// Run:   node server.js
// Test:  TEST_OTP=123456 node server.js     (never set TEST_OTP in production)
// Env:   PORT, CLINIC_API_URL, CLINIC_API_KEY, SMS_API_KEY

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, "data.json");
const RATE = 4.3318;                  // مظنه ÷ این عدد = نرخ هر گرم ۷۵۰
const OTP_TTL = 120 * 1000;
const OTP_COOLDOWN = 60 * 1000;
const PRICE_LOCK = 0.005;             // اگر قیمت بیش از ۰٫۵٪ عوض شود، معامله رد می‌شود

// قلم‌های تابلو. m: نسبت به آبشده‌ی مثقالی، u: مقدار هر واحد معامله نسبت به مثقال
const SECTIONS = [
  { title: "آبشده", items: [
    { id: "melt", name: "آبشده نقد فردا", unit: "گرم", m: 1, u: 1 / RATE }] },
  { title: "آبشده و متفرقه گرمی", items: [
    { id: "g18", name: "گرم ۱۸ نقد فردا", unit: "گرم", m: 0.2308, u: 1 }] },
  { title: "سکه‌های ۸۶", items: [
    { id: "c86", name: "تمام سکه ۸۶", unit: "عدد", m: 2.314, u: 1 },
    { id: "h86", name: "نیم سکه ۸۶", unit: "عدد", m: 1.187, u: 1 },
    { id: "q86", name: "ربع سکه ۸۶", unit: "عدد", m: 0.656, u: 1 }] },
  { title: "سکه‌های غیر بانکی", items: [
    { id: "cg", name: "تمام سکه عادی", unit: "عدد", m: 2.256, u: 1 },
    { id: "hg", name: "نیم سکه عادی", unit: "عدد", m: 1.129, u: 1 },
    { id: "qg", name: "ربع سکه عادی", unit: "عدد", m: 0.566, u: 1 }] },
];
const ALL = SECTIONS.flatMap(s => s.items);

// ---------- منبع تابلو ----------
// حالت تست: قیمت‌ها از یک مظنه‌ی شبیه‌سازی‌شده ساخته می‌شوند.
// حالت واقعی: CLINIC_API_URL را بدهید و toBoard را با پاسخ واقعی کلینیک تطبیق دهید.
const BASE_RATIO = 0.7147, SPREAD = 0.001;
let quote = 111165000;
let board = {}, boardAt = Date.now();

function buildBoard(q) {
  const base = q * BASE_RATIO, out = {};
  for (const it of ALL) {
    const mid = base * it.m;
    out[it.id] = { buy: Math.round(mid * (1 + SPREAD)), sell: Math.round(mid * (1 - SPREAD)) };
  }
  return out;
}

// TODO: پاسخ واقعی کلینیک را اینجا نگاشت کنید.
// انتظار: { "melt": {"buy": 79555799, "sell": 79396834}, "g18": {...}, ... } (قیمت هر واحد پایه)
function toBoard(j) {
  const out = {};
  for (const it of ALL) {
    const v = j[it.id];
    if (v && Number.isFinite(+v.buy) && Number.isFinite(+v.sell)) out[it.id] = { buy: +v.buy, sell: +v.sell };
  }
  if (Object.keys(out).length !== ALL.length) throw new Error("تابلو کامل نیست");
  return out;
}

async function pullBoard() {
  try {
    if (process.env.CLINIC_API_URL) {
      const r = await fetch(process.env.CLINIC_API_URL, {
        headers: { Authorization: `Bearer ${process.env.CLINIC_API_KEY || ""}` },
      });
      board = toBoard(await r.json());
    } else {
      quote = Math.round(quote * (1 + (Math.random() - 0.5) * 0.0004));
      board = buildBoard(quote);
    }
    boardAt = Date.now();
  } catch (e) {
    console.error("board feed:", e.message);      // تابلوی قبلی باقی می‌ماند
  }
}
board = buildBoard(quote);
setInterval(pullBoard, 1000);

// ---------- داده ----------
let db = fs.existsSync(DB_FILE)
  ? JSON.parse(fs.readFileSync(DB_FILE, "utf8"))
  : { users: {}, trades: [] };
const persist = () => fs.writeFile(DB_FILE, JSON.stringify(db, null, 2), () => {});
const otps = new Map();       // phone -> { code, at, tries }
const sessions = new Map();   // token -> phone

// ---------- کمک‌ها ----------
const json = (res, code, obj) => {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
};
const readBody = req => new Promise(resolve => {
  let s = "";
  req.on("data", c => (s += c));
  req.on("end", () => { try { resolve(JSON.parse(s || "{}")); } catch { resolve({}); } });
});
const tokenOf = req =>
  (req.headers.authorization || "").replace("Bearer ", "") ||
  new URL(req.url, "http://x").searchParams.get("token") || "";
const userOf = req => {
  const phone = sessions.get(tokenOf(req));
  return phone ? db.users[phone] : null;
};
const pub = u => ({
  phone: u.phone, firstName: u.firstName, lastName: u.lastName,
  balance: u.balance || 0, gold: u.gold || 0,
});

// ---------- مسیرها ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;

  if (req.method === "GET" && (p === "/" || p === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return fs.createReadStream(path.join(__dirname, "public", "index.html")).pipe(res);
  }

  // ----- ورود با پیامک -----
  if (req.method === "POST" && p === "/api/otp/request") {
    const { phone } = await readBody(req);
    if (!/^09\d{9}$/.test(phone || "")) return json(res, 400, { error: "شماره موبایل معتبر نیست." });
    const last = otps.get(phone);
    if (last && Date.now() - last.at < OTP_COOLDOWN)
      return json(res, 429, { error: "چند ثانیه بعد دوباره تلاش کنید." });
    const code = process.env.TEST_OTP || String(crypto.randomInt(100000, 1000000));
    otps.set(phone, { code, at: Date.now(), tries: 0 });
    // TODO: ارسال پیامک با سرویس واقعی (کاوه‌نگار یا ملی‌پیامک)
    if (!process.env.SMS_API_KEY) console.log(`[dev] OTP for ${phone}: ${code}`);
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && p === "/api/otp/verify") {
    const { phone, code } = await readBody(req);
    const o = otps.get(phone);
    if (!o || Date.now() - o.at > OTP_TTL) return json(res, 400, { error: "کد منقضی شده. دوباره کد بگیرید." });
    if (o.tries >= 5) return json(res, 429, { error: "تعداد تلاش‌ها زیاد است." });
    if (o.code !== String(code)) { o.tries++; return json(res, 400, { error: "کد اشتباه است." }); }
    otps.delete(phone);
    if (!db.users[phone]) {
      db.users[phone] = { phone, firstName: "", lastName: "", balance: 0, gold: 0, createdAt: Date.now() };
      persist();
    }
    const token = crypto.randomBytes(24).toString("hex");
    sessions.set(token, phone);
    return json(res, 200, { token, user: pub(db.users[phone]) });
  }

  // ----- پروفایل -----
  if (p === "/api/me") {
    const u = userOf(req);
    if (!u) return json(res, 401, { error: "وارد شوید." });
    if (req.method === "GET") return json(res, 200, pub(u));
    if (req.method === "PUT") {
      const b = await readBody(req);
      const fn = String(b.firstName || "").trim(), ln = String(b.lastName || "").trim();
      if (!fn || !ln) return json(res, 400, { error: "نام و نام خانوادگی را وارد کنید." });
      u.firstName = fn; u.lastName = ln; persist();
      return json(res, 200, pub(u));
    }
  }

  // ----- تابلوی زنده (SSE) -----
  if (req.method === "GET" && p === "/api/stream") {
    if (!userOf(req)) return json(res, 401, { error: "وارد شوید." });
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    const send = () => res.write(`data: ${JSON.stringify({ at: boardAt, board })}\n\n`);
    send();
    const t = setInterval(send, 1000);
    req.on("close", () => clearInterval(t));
    return;
  }

  // ----- معاملات -----
  if (p === "/api/trades") {
    const u = userOf(req);
    if (!u) return json(res, 401, { error: "وارد شوید." });

    if (req.method === "GET")
      return json(res, 200, db.trades.filter(t => t.phone === u.phone).slice(-100).reverse());

    if (req.method === "POST") {
      if (!u.firstName || !u.lastName) return json(res, 400, { error: "ابتدا پروفایل را کامل کنید." });
      const b = await readBody(req);
      const it = ALL.find(x => x.id === b.item);
      const w = Number(b.weight);
      if (!it) return json(res, 400, { error: "قلم نامعتبر است." });
      if (!(w > 0)) return json(res, 400, { error: "وزن یا تعداد معتبر نیست." });

      const custBuys = b.dir === "cust_buy";           // مشتری از ما می‌خرد (سبز)
      const cur = board[it.id];
      const unit = (custBuys ? cur.buy : cur.sell) * (it.u || 1);
      if (b.unit && Math.abs(unit - b.unit) / unit > PRICE_LOCK)
        return json(res, 409, { error: "قیمت تغییر کرد. دوباره تأیید کنید." });

      const total = Math.round(w * unit);
      u.balance = (u.balance || 0) + (custBuys ? 1 : -1) * total;                       // ریالی
      u.gold = (u.gold || 0) + (custBuys ? -1 : 1) * w * it.m * RATE * (it.u || 1);     // طلایی (گرم)

      const t = {
        id: crypto.randomUUID(), phone: u.phone, item: it.name,
        dirLabel: custBuys ? "خرید مشتری" : "فروش مشتری",
        weight: w, wu: it.unit, unit: Math.round(unit), total, at: Date.now(),
      };
      db.trades.push(t); persist();
      return json(res, 201, t);
    }
  }

  json(res, 404, { error: "یافت نشد." });
});

server.listen(PORT, () => console.log(`NoraGold on http://localhost:${PORT}`));