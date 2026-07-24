// ===================================================================
// Kelime — Yerel Proxy Sunucusu
// Sıfır bağımlılık: sadece Node.js yerleşik modülleri (http, fs, https).
// Görevi:
//   1) Kelime.html'i ve statik dosyaları tarayıcıya servis etmek
//   2) /api/meaning isteklerini API anahtarıyla Anthropic'e iletmek
//      (anahtar tarayıcıya asla düşmez → CORS + güvenlik çözülür)
//
// Çalıştırma:
//   ANTHROPIC_API_KEY=sk-ant-... node server.js
// veya .env dosyası kullanıyorsan aşağıdaki "basit .env okuyucu" halleder.
// ===================================================================

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const os = require("os");

// ---- Basit .env okuyucu (varsa) ----
try {
  const envPath = path.join(__dirname, ".env");
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
      }
    }
  }
} catch (e) { /* yoksa sorun değil */ }

const API_KEY = process.env.ANTHROPIC_API_KEY;
const PORT = process.env.PORT || 5173;
const MODEL = process.env.MODEL || "claude-sonnet-4-6";
// Raporlar: kalıcı disk yoluna yaz (Render'da DATA_DIR=disk mount yolu). Yoksa proje klasörü.
const DATA_DIR = process.env.DATA_DIR || __dirname;
const REPORTS_FILE = path.join(DATA_DIR, "reports.jsonl");
const ADMIN_KEY = process.env.ADMIN_KEY || "";   // "raporları gör" sayfasını korur
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}

if (!API_KEY) {
  console.error("\n  HATA: ANTHROPIC_API_KEY tanımlı değil.\n");
  console.error("  Şöyle çalıştır:");
  console.error("    ANTHROPIC_API_KEY=sk-ant-xxxx node server.js");
  console.error("  veya bu klasöre bir .env dosyası koy:");
  console.error("    ANTHROPIC_API_KEY=sk-ant-xxxx\n");
  process.exit(1);
}

// ---- Anthropic'e istek atan yardımcı ----
function callAnthropic(word, forceLang) {
  return new Promise((resolve, reject) => {
    let dir;
    if (forceLang === "en") {
      dir = `IMPORTANT: Treat the input as an ENGLISH word (CASE A), even if it also exists in Turkish. Set inputLang to "en".`;
    } else if (forceLang === "tr") {
      dir = `IMPORTANT: Treat the input as a TURKISH word (CASE B), even if it also exists in English. Set inputLang to "tr".`;
    } else {
      dir = `First detect the language of the input. If the word is valid in BOTH English and Turkish (e.g. "pasta", "at", "el", "kar", "sit"), PREFER the TURKISH interpretation (CASE B), because the user is a Turkish speaker.`;
    }
    const prompt =
      `You are a bilingual English-Turkish dictionary. The user typed: "${word}".\n` +
      dir + `\n` +
      `First decide whether the input is a REAL, correctly-spelled word (English or Turkish).\n` +
      `CASE A — input is a REAL ENGLISH word: list its distinct Turkish meanings (senses), 1 to 6 items, ` +
      `most common first, each a short Turkish meaning of a few words. The headword is the English word itself.\n` +
      `CASE B — input is a REAL TURKISH word: list its distinct English equivalents (the English words that mean it), ` +
      `1 to 6 items, most common first, each a single English word or short phrase. The headword is the FIRST/most common English equivalent.\n` +
      `CASE C — input is NOT a valid word (a misspelling or nonsense): DO NOT invent any meaning. Set "meanings" to an empty array []. ` +
      `If it looks like a MISSPELLING of one or more real English or Turkish words, put up to 4 closest correctly-spelled real words (most likely first) into "suggestions". ` +
      `If it is complete gibberish with no plausible real word, set "suggestions" to an empty array [].\n` +
      `CRITICAL: never invent meanings for words that do not exist, and never silently fix spelling by changing the headword — if the word is misspelled, use CASE C (suggestions) instead of guessing a meaning.\n` +
      `For CASE A/B also give: the part of speech, the IPA pronunciation of the ENGLISH headword, and ONE short natural ` +
      `English example sentence (using the English headword) with its Turkish translation.\n` +
      `Also set "otherLang" to true if the typed word "${word}" is ALSO a valid, common word in the OTHER language ` +
      `(so it could meaningfully be interpreted the other way too), otherwise false.\n` +
      `Respond ONLY with a JSON object, no markdown, no extra text, in exactly this shape:\n` +
      `{"inputLang":"en|tr","otherLang":true|false,"headword":"the English word","meanings":["item1","item2"],` +
      `"suggestions":["closest real word 1","closest real word 2"],` +
      `"pos":"noun|verb|adj|adv|prep|conj|phrase","exEn":"a short English example sentence",` +
      `"exTr":"its Turkish translation","ipa":"/IPA of the English headword/"}\n` +
      `Note: when inputLang is "en", meanings are Turkish; when inputLang is "tr", meanings are English equivalents. ` +
      `For a valid word, "suggestions" must be an empty array []. For CASE C, "meanings" must be [] and only "suggestions" matters.`;

    const payload = JSON.stringify({
      model: MODEL,
      max_tokens: 1000,
      messages: [{ role: "user", content: prompt }],
    });

    const req = https.request(
      {
        hostname: "api.anthropic.com",
        path: "/v1/messages",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": API_KEY,
          "anthropic-version": "2023-06-01",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error("Anthropic " + res.statusCode + ": " + body));
          }
          try {
            const data = JSON.parse(body);
            let text = (data.content || [])
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("")
              .trim();
            text = text.replace(/```json|```/g, "").trim();
            resolve(JSON.parse(text));
          } catch (e) {
            reject(new Error("Yanıt ayrıştırılamadı: " + e.message));
          }
        });
      }
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

// ---- Hız sınırı (bağımlılıksız, bellek içi) ----
// Amaç: Anthropic uç noktası para harcıyor. Kötüye kullanım faturayı şişirmesin.
// Render tek örnek çalıştığı sürece bellek içi sayaç yeterli; ölçeklenirse Redis gerekir.
const RL = {
  perMin:   Number(process.env.RL_PER_MIN   || 8),     // IP başına / dakika
  perDay:   Number(process.env.RL_PER_DAY   || 60),    // IP başına / gün
  globalDay:Number(process.env.RL_GLOBAL_DAY|| 4000),  // tüm sunucu / gün (güvenlik sibobu)
};
const _hits = new Map();                 // ip -> { m:{n,reset}, d:{n,reset} }
let _global = { n: 0, reset: Date.now() + 864e5 };

function clientIp(req) {
  // Render/proxy arkasında gerçek IP x-forwarded-for'un İLK değeridir
  const xf = req.headers["x-forwarded-for"];
  if (xf) return String(xf).split(",")[0].trim();
  return req.socket.remoteAddress || "?";
}

// Sınıra takıldıysa { retryAfter } döner, temizse null
function rateLimit(req) {
  const now = Date.now();
  if (now > _global.reset) _global = { n: 0, reset: now + 864e5 };
  if (_global.n >= RL.globalDay) return { retryAfter: Math.ceil((_global.reset - now) / 1000), scope: "global" };

  const ip = clientIp(req);
  let h = _hits.get(ip);
  if (!h) { h = { m: { n: 0, reset: now + 6e4 }, d: { n: 0, reset: now + 864e5 } }; _hits.set(ip, h); }
  if (now > h.m.reset) h.m = { n: 0, reset: now + 6e4 };
  if (now > h.d.reset) h.d = { n: 0, reset: now + 864e5 };

  if (h.m.n >= RL.perMin) return { retryAfter: Math.ceil((h.m.reset - now) / 1000), scope: "minute" };
  if (h.d.n >= RL.perDay) return { retryAfter: Math.ceil((h.d.reset - now) / 1000), scope: "day" };

  h.m.n++; h.d.n++; _global.n++;
  return null;
}

// Bellek şişmesin: saatte bir süresi dolmuş kayıtları at
setInterval(() => {
  const now = Date.now();
  for (const [ip, h] of _hits) if (now > h.d.reset && now > h.m.reset) _hits.delete(ip);
}, 36e5).unref?.();

// ---- Statik dosya tipleri ----
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

const server = http.createServer(async (req, res) => {
  // CORS: mobil paket uygulamadan (Capacitor) çağrılara izin ver.
  // NOT: yayın öncesi "*" yerine kendi uygulama origin'inle sınırla + rate limit ekle (uç para harcıyor).
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  // --- Sağlık kontrolü / kök adres: host'un canlılık kontrolü + tarayıcıdan doğrulama için ---
  if (req.method === "GET" && (req.url === "/" || req.url === "/health")) {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Kelime backend calisiyor.");
  }
  // --- Raporları gör (şifreli): /admin/reports?key=...  (ham veri için &format=json) ---
  if (req.method === "GET" && req.url.split("?")[0] === "/admin/reports") {
    let key = "", fmt = "";
    try { const u = new URL(req.url, "http://x"); key = u.searchParams.get("key") || ""; fmt = u.searchParams.get("format") || ""; } catch (e) {}
    if (!ADMIN_KEY || key !== ADMIN_KEY) {
      res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Yetkisiz. Dogru ?key=... gerekli (ADMIN_KEY ortam degiskeni).");
    }
    let items = [];
    try {
      const txt = fs.readFileSync(REPORTS_FILE, "utf8");
      items = txt.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
    } catch (e) { items = []; }
    items.reverse(); // en yeni üstte
    if (fmt === "json") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify(items, null, 2));
    }
    const RL = { meaning: "Anlam", example: "Örnek cümle", ipa: "Telaffuz (IPA)", spelling: "Yazım", pos: "Tür", other: "Diğer" };
    const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c]));
    const dt = (r) => { const t = r.serverTs || (r.ts ? new Date(r.ts).toISOString() : ""); return esc((t || "").replace("T", " ").slice(0, 19)); };
    const reasons = (r) => esc((Array.isArray(r.reasons) ? r.reasons : []).map((x) => RL[x] || x).join(", "));
    const rows = items.map((r) => `<tr><td>${dt(r)}</td><td><b>${esc(r.en)}</b><div class="tr">${esc(r.tr)}</div></td><td>${reasons(r)}</td><td>${esc(r.note)}</td><td class="meta">${esc(r.cat)} ${esc(r.level)}</td></tr>`).join("");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(`<!doctype html><html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Bildirilen kelimeler</title><style>body{font-family:system-ui,-apple-system,sans-serif;margin:20px;background:#0d0c14;color:#eaeaf0}h1{font-size:19px;margin:0 0 14px}table{border-collapse:collapse;width:100%;font-size:14px}th,td{border:1px solid #2a2740;padding:8px 10px;text-align:left;vertical-align:top}th{background:#1d1a30;position:sticky;top:0}tr:nth-child(even){background:#13111f}.tr{color:#9a97b5;font-size:12px;margin-top:2px}.meta{color:#7a7790;font-size:12px;white-space:nowrap}.empty{color:#888}</style><h1>Bildirilen kelimeler (${items.length})</h1>${items.length ? `<table><thead><tr><th>Tarih</th><th>Kelime</th><th>Sebep</th><th>Not</th><th>Kategori/Seviye</th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="empty">Henüz bildirim yok.</p>`}</html>`);
  }
  // --- Kelime bildirimi (rapor) ucu: reports.jsonl dosyasına ekler ---
  if (req.method === "POST" && req.url === "/api/report") {
    const limited = rateLimit(req);
    if (limited) {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": String(limited.retryAfter) });
      return res.end(JSON.stringify({ error: "rate_limited", retryAfter: limited.retryAfter }));
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        const rep = JSON.parse(raw || "{}");
        rep.serverTs = new Date().toISOString();
        fs.appendFile(REPORTS_FILE, JSON.stringify(rep) + "\n", (err) => {
          if (err) console.error("Rapor yazılamadı:", err.message);
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  // --- API ucu ---
  if (req.method === "POST" && req.url === "/api/meaning") {
    const limited = rateLimit(req);
    if (limited) {
      console.warn("Hız sınırı (" + limited.scope + "):", clientIp(req));
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": String(limited.retryAfter) });
      return res.end(JSON.stringify({
        error: "rate_limited",
        retryAfter: limited.retryAfter,
        message: limited.scope === "minute"
          ? "Çok hızlı gidiyorsun, biraz bekle."
          : "Bugünlük kelime ekleme sınırına ulaştın, yarın devam edebilirsin."
      }));
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      try {
        const { word, lang } = JSON.parse(raw || "{}");
        if (!word || !word.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "word boş olamaz" }));
        }
        const forceLang = (lang === "en" || lang === "tr") ? lang : null;
        const meaning = await callAnthropic(word.trim(), forceLang);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(meaning));
      } catch (e) {
        console.error("API hatası:", e.message);
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // --- Statik servis ---
  let urlPath = req.url === "/" ? "/Kelime.html" : decodeURIComponent(req.url.split("?")[0]);
  // güvenlik: klasör dışına çıkmayı engelle
  const filePath = path.join(__dirname, path.normalize(urlPath).replace(/^(\.\.[/\\])+/, ""));
  if (!filePath.startsWith(__dirname)) {
    res.writeHead(403); return res.end("Yasak");
  }
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Bulunamadı: " + urlPath);
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
    res.end(content);
  });
});

server.listen(PORT, () => {
  console.log("\n  ✓ Kelime çalışıyor:");
  console.log("    Bu bilgisayar:        http://localhost:" + PORT);
  const nets = os.networkInterfaces();
  let shown = false;
  for (const name of Object.keys(nets)) {
    for (const ni of nets[name] || []) {
      if (ni.family === "IPv4" && !ni.internal) {
        console.log("    Telefon (aynı WiFi):  http://" + ni.address + ":" + PORT);
        shown = true;
      }
    }
  }
  if (!shown) console.log("    (Yerel ağ adresi bulunamadı — WiFi'ye bağlı olduğundan emin ol.)");
  console.log("  Model:", MODEL);
  console.log("  Durdurmak için: Ctrl + C\n");
});
