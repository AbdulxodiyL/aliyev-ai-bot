import http from "node:http";
import { config } from "./config.js";
import {
  getCrmWebhookSecret,
  verifyWebhookSecret,
  downloadAndTranscribeAudio,
} from "./crmService.js";

const startTime = Date.now();
const MAX_JSON_BODY_BYTES = 1 * 1024 * 1024; // 1 MB

const antiSleepState = {
  enabled: false,
  targetUrl: "",
  intervalMs: config.antiSleepIntervalMs || 120_000,
  pingCount: 0,
  failCount: 0,
  lastPingAt: null,
  lastPingStatus: null,
  lastPingError: null,
};

let antiSleepTimer = null;

export function getAntiSleepState() {
  return {
    ...antiSleepState,
    intervalSec: Math.round(antiSleepState.intervalMs / 1000),
  };
}

export async function runAntiSleepPing(targetUrl) {
  const url = String(targetUrl || antiSleepState.targetUrl || "").trim();
  if (!url) return { ok: false, error: "targetUrl yo'q" };

  try {
    const resp = await fetch(url, {
      method: "GET",
      headers: { "User-Agent": "AntiSleep-SelfPing/1.0" },
      signal: AbortSignal.timeout(10_000),
    });
    antiSleepState.pingCount += 1;
    antiSleepState.lastPingAt = new Date().toISOString();
    antiSleepState.lastPingStatus = resp.status;
    antiSleepState.lastPingError = resp.ok ? null : `HTTP ${resp.status}`;
    if (!resp.ok) antiSleepState.failCount += 1;
    return { ok: resp.ok, status: resp.status };
  } catch (err) {
    antiSleepState.failCount += 1;
    antiSleepState.lastPingAt = new Date().toISOString();
    antiSleepState.lastPingStatus = 0;
    antiSleepState.lastPingError = err.message;
    console.warn("[AntiSleep] Ping ogohlantirishi:", err.message);
    return { ok: false, error: err.message };
  }
}

export function startAntiSleepLoop({ targetUrl, intervalMs = config.antiSleepIntervalMs || 120_000 } = {}) {
  stopAntiSleepLoop();

  if (!config.antiSleepEnabled || !targetUrl) {
    antiSleepState.enabled = false;
    antiSleepState.targetUrl = targetUrl || "";
    return null;
  }

  antiSleepState.enabled = true;
  antiSleepState.targetUrl = targetUrl;
  antiSleepState.intervalMs = Math.max(30_000, Number(intervalMs) || 120_000);

  antiSleepTimer = setInterval(() => {
    runAntiSleepPing(antiSleepState.targetUrl).catch(() => {});
  }, antiSleepState.intervalMs);

  if (typeof antiSleepTimer.unref === "function") {
    antiSleepTimer.unref();
  }

  console.log(
    `🛡️ Anti-Sleep yoqildi: har ${Math.round(antiSleepState.intervalMs / 1000)} soniyada -> ${antiSleepState.targetUrl}`
  );
  return antiSleepTimer;
}

export function stopAntiSleepLoop() {
  if (antiSleepTimer) {
    clearInterval(antiSleepTimer);
    antiSleepTimer = null;
  }
  antiSleepState.enabled = false;
}

function readBodyWithLimit(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Payload juda katta"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

export function startHealthAndWebhookServer({
  bot,
  botUsername = "",
  webhookSecret = "",
  onCrmTranscript = null,
}) {
  const port = Number(process.env.PORT || 7860);
  const webhookPath = webhookSecret ? `/telegram-webhook/${webhookSecret}` : "";

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || "/").split("?")[0];

    // 1. Telegram Webhook so'rovlarini qabul qilish (darhol 200 OK qaytarib, fonda qayta ishlaydi!)
    if (webhookPath && req.method === "POST" && reqPath === webhookPath) {
      readBodyWithLimit(req, 2 * 1024 * 1024)
        .then((body) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("OK");
          try {
            const update = JSON.parse(body);
            bot.handleUpdate(update).catch((err) => {
              console.error("Webhook update xatosi:", err);
            });
          } catch (err) {
            console.error("Webhook JSON xatosi:", err.message);
          }
        })
        .catch(() => {
          res.writeHead(413, { "Content-Type": "text/plain" });
          res.end("Payload Too Large");
        });
      return;
    }

    // 2. CRM Inbound Webhook: POST /api/crm/webhook
    if (req.method === "POST" && reqPath === "/api/crm/webhook") {
      (async () => {
        try {
          const expected = await getCrmWebhookSecret();
          const authHeader = String(req.headers.authorization || "");
          const bearer = authHeader.toLowerCase().startsWith("bearer ")
            ? authHeader.slice(7).trim()
            : "";
          const provided = String(req.headers["x-api-key"] || bearer || "").trim();

          if (!verifyWebhookSecret(provided, expected)) {
            sendJson(res, 401, { ok: false, error: "Noto'g'ri CRM API kalit" });
            return;
          }

          const rawBody = await readBodyWithLimit(req);
          let body;
          try {
            body = JSON.parse(rawBody || "{}");
          } catch {
            sendJson(res, 400, { ok: false, error: "JSON formati noto'g'ri" });
            return;
          }

          const audioUrl = String(body.audio_url || body.audioUrl || body.recording_url || "").trim();
          if (!audioUrl) {
            sendJson(res, 400, { ok: false, error: "audio_url maydoni talab qilinadi" });
            return;
          }

          const customHeaders =
            body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)
              ? body.headers
              : {};

          const transcript = await downloadAndTranscribeAudio({
            audioUrl,
            headers: customHeaders,
            language: String(body.language || "uz").trim(),
            source: String(body.source || "CRM Webhook").trim(),
            callId: String(body.call_id || body.callId || "").trim(),
          });

          const enriched = {
            ...transcript,
            phone: String(body.phone || "").trim(),
            durationSec: Number(body.duration || body.duration_sec || 0) || 0,
            notifyChatId: body.notify_chat_id ? String(body.notify_chat_id) : "",
          };

          if (typeof onCrmTranscript === "function") {
            await onCrmTranscript(enriched).catch(() => {});
          }

          sendJson(res, 200, {
            ok: true,
            callId: enriched.callId,
            source: enriched.source,
            text: enriched.text,
            provider: enriched.provider,
          });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err.message });
        }
      })();
      return;
    }

    const uptimeMin = Math.floor((Date.now() - startTime) / 60000);

    // 3. Ping / Health tekshiruvi (Render, Anti-Sleep va cron-job.org uchun)
    if (reqPath === "/health" || reqPath === "/ping") {
      sendJson(res, 200, {
        ok: true,
        service: `${config.aiBrandName} AI Bot`,
        bot: botUsername ? `@${botUsername}` : "active",
        uptimeMinutes: uptimeMin,
        antiSleep: getAntiSleepState(),
      });
      return;
    }

    // 4. Veb status oynasi
    const as = getAntiSleepState();
    const asText = as.enabled
      ? `Faol (har ${as.intervalSec} soniyada, pinglar: ${as.pingCount} ta)`
      : "O'chiq";

    const html = `<!DOCTYPE html>
<html lang="uz">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${config.aiBrandName} AI — 24/7 Cloud Server</title>
  <style>
    body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:#0b0f19; color:#f1f5f9; display:flex; align-items:center; justify-content:center; min-height:100vh; }
    .card { background:#131b2e; border:1px solid #26324d; border-radius:18px; padding:36px 40px; max-width:500px; text-align:center; box-shadow:0 20px 50px rgba(0,0,0,0.45); }
    .badge { display:inline-block; background:#064e3b; color:#34d399; padding:6px 14px; border-radius:999px; font-weight:600; font-size:14px; margin-bottom:16px; }
    h1 { margin:0 0 12px; font-size:26px; }
    p { color:#94a3b8; line-height:1.6; margin:8px 0; }
    a.btn { display:inline-block; margin-top:20px; background:#2563eb; color:#fff; text-decoration:none; padding:12px 24px; border-radius:10px; font-weight:600; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">🟢 24/7 Cloud Server Faol</div>
    <h1>🎙️ ${config.aiBrandName} AI</h1>
    <p>O'zbek tilidagi 2 GB gacha audio va videolarni matnga aylantiruvchi Telegram bot bulutda uzluksiz ishlamoqda.</p>
    <p>⏱ Ish vaqti: <b>${uptimeMin} daqiqa</b></p>
    <p>🛡️ Anti-Sleep: <b>${asText}</b></p>
    ${botUsername ? `<a class="btn" href="https://t.me/${botUsername}" target="_blank">Telegram Botni Ochish (@${botUsername})</a>` : ""}
  </div>
</body>
</html>`;

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });

  server.on("error", (err) => {
    console.warn(`[HealthServer] Port ${port} eslatmasi:`, err.message);
  });

  server.listen(port, "0.0.0.0", () => {
    console.log(`🌐 24/7 Cloud Server port ${port} da tinglamoqda`);
  });

  return server;
}
