// NoraGold server — Node.js 18+, no external packages
// Run:   node server.js
// Test:  TEST_OTP=123456 node server.js     (never set TEST_OTP in production)
// Env:   PORT, CLINIC_API_URL, CLINIC_API_KEY, SMS_API_KEY

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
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
];
const ALL = SECTIONS.flatMap(s => s.items);

// ---------- منبع تابلو: کانال عمومی تلگرام ----------
const TELEGRAM_CHANNEL = process.env.TELEGRAM_CHANNEL || "peleh_ahani";
const FEED_POLL_MS = Math.max(5000, Number(process.env.FEED_POLL_MS) || 10000);
const FEED_MAX_AGE_MS = Math.max(30000, Number(process.env.FEED_MAX_AGE_MS) || 120000);
let board = {}, boardAt = 0;
let feed = { status:"connecting", source:"Telegram @"+TELEGRAM_CHANNEL, message:"در انتظار دریافت قیمت…" };

function digits(s) { return String(s).replace(/[۰-۹]/g,d=>"۰۱۲۳۴۵۶۷۸۹".indexOf(d)).replace(/[٠-٩]/g,d=>"٠١٢٣٤٥٦٧٨٩".indexOf(d)); }
function plain(s) { return digits(String(s).replace(/<br\s*\/?>/gi," ").replace(/<[^>]*>/g," ").replace(/&nbsp;/g," ").replace(/&amp;/g,"&").replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/\s+/g," ").trim()); }
function matchPrice(t,re) { const m=t.match(re); if(!m)return null; const n=Number(m[1].replace(/[ ,٬]/g,"")); return Number.isFinite(n)&&n>10000?Math.round(n):null; }
function parsePrices(t) { return {
melt:matchPrice(t,/(?:آبشده\s*فردایی|آبشده\s*نقدی|مظنه(?:\s*تهران)?)\s*[:：]?\s*([\d۰-۹٠-٩][\d۰-۹٠-٩,٬\s]*)/i),
g18:matchPrice(t,/(?:گرم\s*(?:طلا|طلای\s*۱۸)|طلا\s*۱۸\s*عیار)\s*[:：]?\s*([\d۰-۹٠-٩][\d۰-۹٠-٩,٬\s]*)/i)
}; }
function telegramPosts(html) { const out=[]; for(const c of html.split("tgme_widget_message_wrap").slice(1)) { const tm=c.match(/datetime=["\']([^"\']+)["\']/i); const tx=c.match(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/i); if(!tm||!tx)continue; const at=Date.parse(tm[1]); if(!Number.isFinite(at))continue; const prices=parsePrices(plain(tx[1])); if(prices.melt||prices.g18)out.push({at,prices}); } return out.sort((x,y)=>y.at-x.at); }
const pair=n=>n?{buy:n,sell:n,reference:true}:undefined;
// Deterministic feed fixture is available only to automated tests; it is ignored in production.
const TEST_FEED = process.env.NODE_ENV === "test" ? process.env.TEST_FEED_JSON : "";
if (TEST_FEED) {
  const fixture = JSON.parse(TEST_FEED);
  board = {};
  for (const id of ["melt", "g18"]) if (Number.isFinite(Number(fixture[id])) && Number(fixture[id]) > 10000) board[id] = pair(Number(fixture[id]));
  boardAt = Date.now();
  feed = { status:"live", source:"test-fixture", message:"قیمت آزمایشی معتبر است.", postAt:boardAt, ageMs:0, instruments:Object.keys(board) };
}
// Server-only rate normalization and customer pricing.
const ADJUST = { melt: 0.0032, g18: 0.0019 };
const customerPrices = (id, raw) => {
  if (!raw || !Number.isFinite(Number(raw.buy))) return undefined;
  const base = Number(raw.buy) * (1 - (ADJUST[id] || 0));
  return { buy: Math.round(base * 1.02), sell: Math.round(base * 0.99) };
};
const publicBoard = raw => {
  const out = {};
  for (const id of ["melt", "g18"]) {
    const p = customerPrices(id, raw[id]);
    if (p) out[id] = p;
  }
  return out;
};
async function pullBoard() { try {
const r=await fetch("https://t.me/s/"+encodeURIComponent(TELEGRAM_CHANNEL),{headers:{"User-Agent":"Mozilla/5.0 NoraGoldPriceBoard/1.0","Accept":"text/html"},signal:AbortSignal.timeout(12000)});
if(!r.ok)throw Error("Telegram HTTP "+r.status);
const posts=telegramPosts(await r.text()); if(!posts.length)throw Error("پیام قیمت قابل‌خواندن در پیش‌نمایش عمومی پیدا نشد");
const p=posts[0], age=Date.now()-p.at; if(age < -60000)throw Error("زمان پیام کانال معتبر نیست");
const next={}; if(p.prices.melt)next.melt=pair(p.prices.melt); if(p.prices.g18)next.g18=pair(p.prices.g18);
board=next; boardAt=p.at;
const fresh=age<=FEED_MAX_AGE_MS; feed={status:fresh?"live":"stale",source:"Telegram @"+TELEGRAM_CHANNEL,message:fresh?"قیمت مرجع دریافت شد؛ دو سمت فعلاً برابرند.":"پیام کانال قدیمی است؛ معامله غیرفعال شد.",postAt:p.at,ageMs:Math.max(0,age),instruments:Object.keys(next)};
} catch(e) { const age=boardAt?Date.now()-boardAt:Infinity, fresh=age<=FEED_MAX_AGE_MS; feed={status:fresh?"live":"offline",source:"Telegram @"+TELEGRAM_CHANNEL,message:fresh?"اتصال موقتاً قطع است؛ آخرین قیمت هنوز معتبر است.":"قیمت تازه دریافت نشد؛ معامله غیرفعال است.",postAt:boardAt||null,ageMs:Number.isFinite(age)?age:null}; console.error("Telegram feed:",e.message); } }
if (!TEST_FEED) { setInterval(pullBoard,FEED_POLL_MS); pullBoard(); }
// ---------- داده ----------
let db = fs.existsSync(DB_FILE)
  ? JSON.parse(fs.readFileSync(DB_FILE, "utf8"))
  : { users: {}, trades: [], audit: [] };
db.audit ||= []; db.trades ||= []; db.users ||= {};
const ADMIN_PHONE = String(process.env.ADMIN_PHONE || "").trim();
const OPERATOR_PHONES = new Set(String(process.env.OPERATOR_PHONES || "").split(",").map(x => x.trim()).filter(Boolean));
const roleOf = u => u && ADMIN_PHONE && u.phone === ADMIN_PHONE ? "admin" : (u && OPERATOR_PHONES.has(u.phone) ? "operator" : "customer");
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
  balance: u.balance || 0, gold: u.gold || 0, role: roleOf(u),
});

// ---------- مسیرها ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;

  if (req.method === "GET" && (p === "/" || p === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return fs.createReadStream(path.join(__dirname, "public", "index.html")).pipe(res);
  }

  // ----- تابلوی عمومی فقط‌خواندنی (بدون نیاز به ورود) -----
  if (p === "/api/board") {
    const allowed = (process.env.CORS_ORIGINS || "https://tnt2050.github.io").split(",").map(x => x.trim()).filter(Boolean);
    const origin = req.headers.origin || "";
    if (origin && allowed.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Cache-Control", "no-store, max-age=0");
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.writeHead(204);
      return res.end();
    }
    if (req.method !== "GET") return json(res, 405, { error: "فقط درخواست GET مجاز است." });
    const age = boardAt ? Date.now() - boardAt : Infinity;
    const fresh = age <= FEED_MAX_AGE_MS;
    const { source: _hiddenSource, ...publicFeed } = feed;
    return json(res, 200, {
      at: boardAt || null,
      board: fresh ? publicBoard(board) : {},
      feed: {
        ...publicFeed,
        status: fresh ? "live" : (boardAt ? "stale" : "offline"),
        ageMs: Number.isFinite(age) ? Math.max(0, age) : null
      }
    });
  }

  // ----- ورود با پیامک -----
  if (req.method === "POST" && p === "/api/otp/request") {
    const { phone } = await readBody(req);
    if (process.env.NODE_ENV === "production" || process.env.RAILWAY_ENVIRONMENT_NAME === "production")
      return json(res, 503, { error: "ورود پیامکی هنوز به سرویس ارسال واقعی متصل نشده است؛ ورود موقتاً غیرفعال است." });
    if (!/^09\d{9}$/.test(phone || "")) return json(res, 400, { error: "شماره موبایل معتبر نیست." });
    const last = otps.get(phone);
    if (last && Date.now() - last.at < OTP_COOLDOWN)
      return json(res, 429, { error: "چند ثانیه بعد دوباره تلاش کنید." });
    const code = process.env.TEST_OTP || String(crypto.randomInt(100000, 1000000));
    otps.set(phone, { code, at: Date.now(), tries: 0 });
    // Development/test only. Production is blocked above until a real SMS adapter is implemented.
    console.log(`[dev] OTP for ${phone}: ${code}`);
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
    const send = () => { const age=boardAt?Date.now()-boardAt:Infinity; const {source:_hiddenSource,...safeFeed}=feed; const f={...safeFeed,status:age<=FEED_MAX_AGE_MS&&feed.status!=="offline"?"live":(boardAt?"stale":"offline"),ageMs:Number.isFinite(age)?age:null}; res.write(`data: ${JSON.stringify({at:boardAt,board:publicBoard(board),feed:f})}\n\n`); };
    send();
    const t = setInterval(send, 1000);
    req.on("close", () => clearInterval(t));
    return;
  }

  // ----- تأیید/رد معامله: فقط شماره مدیر تعریف‌شده در ADMIN_PHONE -----
  const tradeAction = p.match(/^\/api\/trades\/([^/]+)\/(approve|reject)$/);
  if (tradeAction && req.method === "POST") {
    const actor = userOf(req);
    if (!actor) return json(res, 401, { error: "وارد شوید." });
    if (roleOf(actor) !== "admin") return json(res, 403, { error: "فقط مدیر نورا گلد اجازه تأیید یا رد معامله را دارد." });
    const trade = db.trades.find(x => x.id === tradeAction[1]);
    if (!trade) return json(res, 404, { error: "معامله پیدا نشد." });
    if (trade.status !== "pending") return json(res, 409, { error: "این معامله قبلاً بررسی شده است." });
    const body = await readBody(req);
    if (tradeAction[2] === "reject") {
      trade.status = "rejected"; trade.rejectedAt = Date.now(); trade.rejectedBy = actor.phone;
      trade.rejectionReason = String(body.reason || "").trim().slice(0, 500);
      db.audit.push({ id: crypto.randomUUID(), tradeId: trade.id, actor: actor.phone, action: "rejected", at: Date.now(), reason: trade.rejectionReason });
      persist(); return json(res, 200, trade);
    }
    const age = boardAt ? Date.now() - boardAt : Infinity;
    if (age > FEED_MAX_AGE_MS || !board[trade.itemId]) return json(res, 503, { error: "قیمت معتبر و تازه نیست؛ تأیید معامله متوقف شد." });
    const latest = customerPrices(trade.itemId, board[trade.itemId]);
    if (!latest) return json(res, 503, { error: "قیمت نهایی در دسترس نیست." });
    const currentUnit = Math.round((trade.dir === "cust_buy" ? latest.buy : latest.sell) * trade.multiplier);
    if (Math.abs(currentUnit - trade.unit) / trade.unit > PRICE_LOCK)
      return json(res, 409, { error: "قیمت از زمان ثبت پیش‌نویس بیش از حد مجاز تغییر کرده است؛ معامله را با قیمت جدید دوباره ثبت کنید." });
    const account = db.users[trade.phone];
    if (!account) return json(res, 404, { error: "حساب مشتری پیدا نشد." });
    const total = Math.round(trade.weight * currentUnit), custBuys = trade.dir === "cust_buy";
    account.balance = (account.balance || 0) + (custBuys ? 1 : -1) * total;
    account.gold = (account.gold || 0) + (custBuys ? -1 : 1) * trade.weight * trade.m * RATE * trade.multiplier;
    trade.status = "approved"; trade.approvedAt = Date.now(); trade.approvedBy = actor.phone;
    trade.unit = currentUnit; trade.total = total;
    db.audit.push({ id: crypto.randomUUID(), tradeId: trade.id, actor: actor.phone, action: "approved", at: trade.approvedAt, unit: currentUnit, total });
    persist(); return json(res, 200, trade);
  }

  if (req.method === "GET" && p === "/api/admin/audit") {
    const actor = userOf(req);
    if (!actor) return json(res, 401, { error: "وارد شوید." });
    if (roleOf(actor) !== "admin") return json(res, 403, { error: "دسترسی مدیر لازم است." });
    return json(res, 200, db.audit.slice(-500).reverse());
  }

  // ----- معاملات -----
  if (p === "/api/trades") {
    const u = userOf(req);
    if (!u) return json(res, 401, { error: "وارد شوید." });

    if (req.method === "GET") {
      const rows = roleOf(u) === "admin" ? db.trades : db.trades.filter(t => t.phone === u.phone);
      return json(res, 200, rows.slice(-200).reverse());
    }

    if (req.method === "POST") {
      if (!u.firstName || !u.lastName) return json(res, 400, { error: "ابتدا پروفایل را کامل کنید." });
      const b = await readBody(req);
      const it = ALL.find(x => x.id === b.item);
      const w = Number(b.weight);
      if (!it) return json(res, 400, { error: "قلم نامعتبر است." });
      if (!(w > 0)) return json(res, 400, { error: "وزن یا تعداد معتبر نیست." });

      if (b.dir !== "cust_buy" && b.dir !== "cust_sell") return json(res, 400, { error: "جهت معامله نامعتبر است." });
      const custBuys = b.dir === "cust_buy";           // مشتری از ما می‌خرد (سبز)
      const age=boardAt?Date.now()-boardAt:Infinity;
      if(age>FEED_MAX_AGE_MS || !board[it.id]) return json(res,503,{error:"قیمت معتبر و به‌روز برای این قلم موجود نیست؛ معامله ثبت نشد."});
      const cur = board[it.id];
      const finalPrice = customerPrices(it.id, cur);
      if (!finalPrice) return json(res,503,{error:"قیمت نهایی این قلم در دسترس نیست."});
      const unit = (custBuys ? finalPrice.buy : finalPrice.sell) * (it.u || 1);
      if (b.unit && Math.abs(unit - b.unit) / unit > PRICE_LOCK)
        return json(res, 409, { error: "قیمت تغییر کرد. دوباره تأیید کنید." });

      const total = Math.round(w * unit);
      // پیش‌نویس تا تأیید مدیر هیچ اثری بر موجودی و مانده حساب ندارد.
      const t = {
        id: crypto.randomUUID(), phone: u.phone, item: it.name, itemId: it.id,
        dir: b.dir, dirLabel: custBuys ? "خرید مشتری" : "فروش مشتری",
        weight: w, wu: it.unit, unit: Math.round(unit), totalEstimate: total,
        multiplier: it.u || 1, m: it.m, status: "pending", at: Date.now(),
      };
      db.trades.push(t);
      db.audit.push({ id: crypto.randomUUID(), tradeId: t.id, actor: u.phone, action: "submitted", at: t.at });
      persist();
      return json(res, 201, t);
    }
  }

  json(res, 404, { error: "یافت نشد." });
});

server.listen(PORT, () => console.log(`NoraGold on http://localhost:${PORT}`));