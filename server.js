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
      `CASE A — input is ENGLISH: list its distinct Turkish meanings (senses), 1 to 6 items, ` +
      `most common first, each a short Turkish meaning of a few words. The headword is the English word itself.\n` +
      `CASE B — input is TURKISH: list its distinct English equivalents (the English words that mean it), ` +
      `1 to 6 items, most common first, each a single English word or short phrase. The headword is the FIRST/most common English equivalent.\n` +
      `Always also give: the part of speech, the IPA pronunciation of the ENGLISH headword, and ONE short natural ` +
      `English example sentence (using the English headword) with its Turkish translation.\n` +
      `Also set "otherLang" to true if the typed word "${word}" is ALSO a valid, common word in the OTHER language ` +
      `(so it could meaningfully be interpreted the other way too), otherwise false.\n` +
      `Respond ONLY with a JSON object, no markdown, no extra text, in exactly this shape:\n` +
      `{"inputLang":"en|tr","otherLang":true|false,"headword":"the English word","meanings":["item1","item2"],` +
      `"pos":"noun|verb|adj|adv|prep|conj|phrase","exEn":"a short English example sentence",` +
      `"exTr":"its Turkish translation","ipa":"/IPA of the English headword/"}\n` +
      `Note: when inputLang is "en", meanings are Turkish; when inputLang is "tr", meanings are English equivalents.`;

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
  // --- Kelime bildirimi (rapor) ucu: reports.jsonl dosyasına ekler ---
  if (req.method === "POST" && req.url === "/api/report") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        const rep = JSON.parse(raw || "{}");
        rep.serverTs = new Date().toISOString();
        fs.appendFile(path.join(__dirname, "reports.jsonl"), JSON.stringify(rep) + "\n", (err) => {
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
