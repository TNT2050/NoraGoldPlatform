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
setInterval(pullBoard,FEED_POLL_MS); pullBoard();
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

  if (req.method === "GET" && (p === "/chart" || p === "/chart.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
    return fs.createReadStream(path.join(__dirname, "public", "chart.html")).pipe(res);
  }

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

  // ----- داده کندلی نمودار -----
  if (req.method === "GET" && p === "/api/chart/market") {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    const symbol = url.searchParams.get("symbol") || "XAUUSD";
    const frame = url.searchParams.get("frame") || "5m";
    const allowed = ["1m","3m","5m","15m","30m","45m","1h","2h","3h","4h","6h","8h","12h","1D","1W","1M"];
    if (!allowed.includes(frame) || !["XAUUSD","IR18"].includes(symbol))
      return json(res, 400, { error: "نماد یا تایم‌فریم نامعتبر است." });
    try {
      if (symbol === "XAUUSD") {
        // XAUS chart API supplies real XAU/USD OHLC bars; spot endpoint supplies the current quote.
        // Never synthesize candles from a single spot price.
        const native = {
          "1m":"1m","3m":"1m","5m":"5m","15m":"15m","30m":"30m",
          "45m":"15m","1h":"1h","2h":"1h","3h":"1h","4h":"1h",
          "6h":"1h","8h":"1h","12h":"1h","1D":"1d","1W":"1wk","1M":"1mo"
        };
        const interval = native[frame];
        const range = interval === "1m" ? "1d"
          : (interval === "5m" || interval === "15m") ? "5d"
          : interval === "30m" ? "1mo"
          : interval === "1h" ? "3mo" : "5y";
        const [barsRes, spotRes] = await Promise.all([
          fetch("https://xaus.com/api/v1/chart?symbol=xau&range="+range+"&interval="+interval,
            {headers:{"Accept":"application/json"},signal:AbortSignal.timeout(15000)}),
          fetch("https://xaus.com/api/v1/spot?compact=1",
            {headers:{"Accept":"application/json"},signal:AbortSignal.timeout(10000)})
        ]);
        if (!barsRes.ok) throw Error("XAUS chart HTTP "+barsRes.status);
        if (!spotRes.ok) throw Error("XAUS spot HTTP "+spotRes.status);
        const bars = await barsRes.json(), spot = await spotRes.json();
        if (!Array.isArray(bars.points) || !bars.points.length)
          throw Error("XAUS کندل معتبر برای این بازه برنگرداند.");
        let points = bars.points.map(k => ({
          time:Number(k.t), open:Number(k.o), high:Number(k.h), low:Number(k.l), close:Number(k.c)
        })).filter(x => [x.time,x.open,x.high,x.low,x.close].every(Number.isFinite)
          && x.time>0 && x.open>0 && x.high>0 && x.low>0 && x.close>0)
          .sort((a,b)=>a.time-b.time);
        if (["3m","45m","2h","3h","4h","6h","8h","12h"].includes(frame)) {
          const seconds = frame==="3m" ? 180 : frame==="45m" ? 2700 : Number(frame.replace("h",""))*3600;
          const buckets = new Map();
          for (const p of points) {
            const t=Math.floor(p.time/seconds)*seconds, b=buckets.get(t);
            if (!b) buckets.set(t,{time:t,open:p.open,high:p.high,low:p.low,close:p.close});
            else { b.high=Math.max(b.high,p.high); b.low=Math.min(b.low,p.low); b.close=p.close; }
          }
          points=Array.from(buckets.values()).sort((a,b)=>a.time-b.time);
        }
        if (!points.length) throw Error("پس از اعتبارسنجی، کندل قابل نمایش باقی نماند.");
        const price=Number(spot.spot_usd_oz);
        if (!(price>0)) throw Error("قیمت لحظه‌ای XAUS معتبر نیست.");
        const state=spot.data_state||{};
        return json(res,200,{
          symbol,frame,points,price,updated_at:Date.now(),
          source:"XAUS · XAU/USD spot + OHLC",
          candle_source:bars.data_state?.source||"XAUS chart",
          data_state:{status:state.status==="fresh"?"fresh":state.status==="stale"?"stale":"unavailable",
            message:state.status==="fresh"?"قیمت لحظه‌ای و کندل‌های واقعی XAU/USD دریافت شد.":"وضعیت قیمت لحظه‌ای: "+(state.status||"نامشخص"),
            as_of:state.as_of||null,age_seconds:state.age_seconds??null}
        });
      }
      const headers = {"Accept":"application/json, text/javascript, */*; q=0.01","User-Agent":"Mozilla/5.0 NoraGoldChart/1.0","Origin":"https://www.tgju.org","Referer":"https://www.tgju.org/"};
      const params = new URLSearchParams({lang:"fa",order_dir:"asc",draw:"2",start:"0",length:"5000",search:"",order_col:"",from:"",to:"",convert_to_ad:"1"});
      for(let i=0;i<8;i++){params.set("columns["+i+"][data]",String(i));params.set("columns["+i+"][name]","");params.set("columns["+i+"][searchable]","true");params.set("columns["+i+"][orderable]","true");params.set("columns["+i+"][search][value]","");params.set("columns["+i+"][search][regex]","false");}
      const upstream=await fetch("https://api.tgju.org/v1/market/indicator/summary-table-data/geram18?"+params.toString(),{headers,signal:AbortSignal.timeout(15000)});
      if(!upstream.ok)throw Error("TGJU پاسخ "+upstream.status+" داد.");
      const payload=await upstream.json(), rows=Array.isArray(payload.data)?payload.data:[];
      const num=v=>Number(String(v??"").replace(/<[^>]*>/g,"").replace(/,/g,"").replace(/[^0-9.\-]/g,""));
      const points=rows.map(row=>{const date=String(row[6]||"").replace(/<[^>]*>/g,"");const time=Math.floor(Date.parse(date)/1000);return {time,open:num(row[0]),low:num(row[1]),high:num(row[2]),close:num(row[3])};}).filter(x=>Number.isFinite(x.time)&&x.open>0&&x.low>0&&x.high>0&&x.close>0).sort((a,b)=>a.time-b.time);
      if(!points.length)throw Error("تاریخچه معتبر از TGJU دریافت نشد.");
      if(!["1D","1W","1M"].includes(frame))return json(res,200,{symbol,frame,points:[],price:points[points.length-1].close,source:"TGJU · داده تاریخی روزانه",data_state:{status:"daily_only",message:"TGJU در این اتصال تاریخچه روزانه ارائه می‌کند؛ کندل دقیقه‌ای/ساعتی موجود نیست."}});
      let out=points;
      if(frame!=="1D"){const buckets=new Map();for(const p of points){const d=new Date(p.time*1000),key=frame==="1W"?Math.floor((p.time/86400+4)/7):d.getUTCFullYear()*12+d.getUTCMonth();const b=buckets.get(key);if(!b)buckets.set(key,{time:p.time,open:p.open,high:p.high,low:p.low,close:p.close});else{b.high=Math.max(b.high,p.high);b.low=Math.min(b.low,p.low);b.close=p.close;b.time=Math.min(b.time,p.time)}}out=Array.from(buckets.values()).sort((a,b)=>a.time-b.time)}
      return json(res,200,{symbol,frame,points:out,price:points[points.length-1].close,source:"TGJU · طلای ۱۸ عیار",data_state:{status:"daily_history"}});
    } catch(e) { console.error("Chart market feed:",e.message); return json(res,502,{error:e.message,points:[],data_state:{status:"unavailable"}}); }
  }

  // ----- ذخیره دائمی تحلیل‌های نمودار (بدون اطلاعات هویتی) -----
  if (p === "/api/chart/layouts") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET") {
      const client = String(url.searchParams.get("client") || "");
      if (!/^[a-f0-9-]{16,64}$/i.test(client)) return json(res, 400, { error: "شناسه دستگاه نامعتبر است." });
      return json(res, 200, { layouts: (db.chartLayouts && db.chartLayouts[client]) || [] });
    }
    if (req.method === "POST") {
      const b = await readBody(req);
      const client = String(b.client || ""), layouts = b.layouts;
      if (!/^[a-f0-9-]{16,64}$/i.test(client)) return json(res, 400, { error: "شناسه دستگاه نامعتبر است." });
      if (!Array.isArray(layouts)) return json(res, 400, { error: "فهرست تحلیل‌ها نامعتبر است." });
      const size = Buffer.byteLength(JSON.stringify(layouts), "utf8");
      if (size > 8000000) return json(res, 413, { error: "حجم کل داده‌های ذخیره‌شده از سقف ۸ مگابایت بیشتر است." });
      if (!db.chartLayouts) db.chartLayouts = {};
      db.chartLayouts[client] = layouts;
      persist();
      return json(res, 200, { ok: true, count: layouts.length });
    }
    return json(res, 405, { error: "روش درخواست مجاز نیست." });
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
    const send = () => { const age=boardAt?Date.now()-boardAt:Infinity; const {source:_hiddenSource,...safeFeed}=feed; const f={...safeFeed,status:age<=FEED_MAX_AGE_MS&&feed.status!=="offline"?"live":(boardAt?"stale":"offline"),ageMs:Number.isFinite(age)?age:null}; res.write(`data: ${JSON.stringify({at:boardAt,board:publicBoard(board),feed:f})}\n\n`); };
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
      const age=boardAt?Date.now()-boardAt:Infinity;
      if(age>FEED_MAX_AGE_MS || !board[it.id]) return json(res,503,{error:"قیمت معتبر و به‌روز برای این قلم موجود نیست؛ معامله ثبت نشد."});
      const cur = board[it.id];
      const finalPrice = customerPrices(it.id, cur);
      if (!finalPrice) return json(res,503,{error:"قیمت نهایی این قلم در دسترس نیست."});
      const unit = (custBuys ? finalPrice.buy : finalPrice.sell) * (it.u || 1);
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