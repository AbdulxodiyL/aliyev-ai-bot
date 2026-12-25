import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";

import { config, ROOT_DIR } from "./config.js";
import { getAdminSettings, updateAdminSettings } from "./adminSettings.js";
import { extractCleanAudio } from "./audioUtils.js";
import { transcribeAudioFile } from "./sttEngine.js";

const CRM_FILE = path.join(ROOT_DIR, "crm_integrations.json");
const MAX_AUDIO_BYTES = 50 * 1024 * 1024; // 50 MB per CRM call recording
const MAX_HISTORY_ITEMS = 30;
const MAX_PROCESSED_IDS = 500;

let syncTimer = null;
let syncRunning = false;

export const CRM_TYPE_LABELS = {
  amocrm: "amoCRM / Kommo",
  bitrix24: "Bitrix24",
  custom: "Universal REST API",
};

function defaultStore() {
  return {
    crms: [],
    history: [],
  };
}

async function readStore() {
  try {
    const raw = JSON.parse(await fs.readFile(CRM_FILE, "utf-8"));
    if (raw && typeof raw === "object") {
      return {
        crms: Array.isArray(raw.crms) ? raw.crms : [],
        history: Array.isArray(raw.history) ? raw.history : [],
      };
    }
  } catch {}
  return defaultStore();
}

async function saveStore(store) {
  await fs.writeFile(CRM_FILE, JSON.stringify(store, null, 2), "utf-8");
  return store;
}

export async function getCrmWebhookSecret() {
  const s = getAdminSettings();
  if (typeof s.crmWebhookSecret === "string" && s.crmWebhookSecret.trim().length >= 16) {
    return s.crmWebhookSecret.trim();
  }
  const generated = `crm_${crypto.randomBytes(20).toString("hex")}`;
  await updateAdminSettings({ crmWebhookSecret: generated });
  return generated;
}

export async function rotateCrmWebhookSecret() {
  const generated = `crm_${crypto.randomBytes(20).toString("hex")}`;
  await updateAdminSettings({ crmWebhookSecret: generated });
  return generated;
}

export function verifyWebhookSecret(provided, expected) {
  const a = Buffer.from(String(provided || "").trim(), "utf-8");
  const b = Buffer.from(String(expected || "").trim(), "utf-8");
  if (!a.length || !b.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * SSRF himoyasi: faqat ommaviy http/https manzillarga ruxsat beradi.
 */
export function isSafeExternalUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    return false;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }

  if (net.isIP(host) === 4) {
    const parts = host.split(".").map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return false;
    if (parts[0] === 169 && parts[1] === 254) return false;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return false;
    if (parts[0] === 192 && parts[1] === 168) return false;
  }

  if (net.isIP(host) === 6) {
    const normalized = host.replace(/^\[|\]$/g, "");
    if (
      normalized === "::1" ||
      normalized === "::" ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      normalized.startsWith("fe80:")
    ) {
      return false;
    }
  }

  return true;
}

export function normalizeBaseUrl(rawUrl) {
  let s = String(rawUrl || "").trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) {
    s = `https://${s}`;
  }
  return s.replace(/\/+$/, "");
}

export async function listCrms() {
  const store = await readStore();
  return store.crms;
}

export async function getCrmHistory(limit = 10) {
  const store = await readStore();
  return store.history.slice(0, limit);
}

export async function getCrmById(id) {
  const store = await readStore();
  return store.crms.find((c) => c.id === id) || null;
}

export async function addCrm({
  name,
  type = "custom",
  baseUrl,
  apiKey = "",
  notifyChatId = null,
  autoSync = false,
  language = "uz",
}) {
  const safeType = CRM_TYPE_LABELS[type] ? type : "custom";
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  if (!isSafeExternalUrl(normalizedUrl)) {
    throw new Error("CRM URL manzili noto'g'ri yoki xavfsiz emas (https://... kiriting).");
  }

  const store = await readStore();
  const crm = {
    id: crypto.randomBytes(5).toString("hex"),
    name: String(name || CRM_TYPE_LABELS[safeType]).trim().slice(0, 60),
    type: safeType,
    baseUrl: normalizedUrl,
    apiKey: String(apiKey || "").trim(),
    notifyChatId: notifyChatId ? String(notifyChatId) : "",
    autoSync: Boolean(autoSync),
    language: String(language || "uz").trim(),
    processedIds: [],
    lastSyncAt: null,
    lastSyncStatus: "Hali sinxronlanmagan",
    totalTranscribed: 0,
    createdAt: new Date().toISOString(),
  };

  store.crms.push(crm);
  await saveStore(store);
  return crm;
}

export async function updateCrm(id, patch = {}) {
  const store = await readStore();
  const idx = store.crms.findIndex((c) => c.id === id);
  if (idx === -1) return null;

  store.crms[idx] = {
    ...store.crms[idx],
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  await saveStore(store);
  return store.crms[idx];
}

export async function deleteCrm(id) {
  const store = await readStore();
  const before = store.crms.length;
  store.crms = store.crms.filter((c) => c.id !== id);
  if (store.crms.length === before) return false;
  await saveStore(store);
  return true;
}

function buildAuthHeaders(crm) {
  const headers = { Accept: "application/json" };
  if (crm.apiKey) {
    headers.Authorization = `Bearer ${crm.apiKey}`;
    headers["X-API-Key"] = crm.apiKey;
  }
  return headers;
}

/**
 * Universal JSON massivdan audio havolalarni ajratib oluvchi parser
 */
export function extractGenericAudioItems(payload, crmName = "CRM") {
  let list = [];
  if (Array.isArray(payload)) list = payload;
  else if (Array.isArray(payload?.data)) list = payload.data;
  else if (Array.isArray(payload?.items)) list = payload.items;
  else if (Array.isArray(payload?.calls)) list = payload.calls;
  else if (Array.isArray(payload?.records)) list = payload.records;
  else if (Array.isArray(payload?.result)) list = payload.result;
  else if (Array.isArray(payload?.results)) list = payload.results;

  const urlKeys = [
    "audio_url",
    "audioUrl",
    "recording_url",
    "recordingUrl",
    "record_url",
    "recordUrl",
    "CALL_RECORD_URL",
    "link",
    "file_url",
    "fileUrl",
    "url",
  ];

  const items = [];
  for (const row of list) {
    if (!row || typeof row !== "object") continue;
    let audioUrl = "";
    for (const k of urlKeys) {
      if (typeof row[k] === "string" && /^https?:\/\//i.test(row[k].trim())) {
        audioUrl = row[k].trim();
        break;
      }
    }
    if (!audioUrl) continue;

    const callId = String(row.id ?? row.call_id ?? row.CALL_ID ?? row.uuid ?? audioUrl).slice(0, 120);
    const phone = String(row.phone ?? row.PHONE_NUMBER ?? row.client_phone ?? row.caller ?? "").trim();
    const durationSec = Number(row.duration ?? row.CALL_DURATION ?? row.duration_sec ?? 0) || 0;
    const createdAt = String(row.created_at ?? row.CALL_START_DATE ?? row.date ?? "").trim();

    items.push({
      callId,
      audioUrl,
      source: crmName,
      phone,
      durationSec,
      createdAt,
      authRequired: false,
    });
  }
  return items;
}

export async function testCrmConnection(crm) {
  if (!crm || !isSafeExternalUrl(crm.baseUrl)) {
    return { ok: false, message: "CRM URL manzili noto'g'ri." };
  }

  try {
    if (crm.type === "amocrm") {
      const resp = await fetch(`${crm.baseUrl}/api/v4/account`, {
        headers: { Authorization: `Bearer ${crm.apiKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(12_000),
      });
      if (!resp.ok) {
        return { ok: false, message: `amoCRM javobi: HTTP ${resp.status}. API kalit yoki URL ni tekshiring.` };
      }
      const data = await resp.json().catch(() => ({}));
      return {
        ok: true,
        message: `amoCRM ulandi ✅ (${data?.name || crm.baseUrl})`,
      };
    }

    if (crm.type === "bitrix24") {
      const endpoint = `${crm.baseUrl}/voximplant.statistic.get.json?SORT=CALL_START_DATE&ORDER=DESC&start=0`;
      const resp = await fetch(endpoint, { signal: AbortSignal.timeout(12_000) });
      if (!resp.ok) {
        return { ok: false, message: `Bitrix24 javobi: HTTP ${resp.status}. Webhook URL ni tekshiring.` };
      }
      const data = await resp.json().catch(() => ({}));
      if (data?.error) {
        return { ok: false, message: `Bitrix24 xatosi: ${data.error_description || data.error}` };
      }
      const total = data?.total ?? (Array.isArray(data?.result) ? data.result.length : 0);
      return { ok: true, message: `Bitrix24 ulandi ✅ (Qo'ng'iroqlar: ${total} ta)` };
    }

    const resp = await fetch(crm.baseUrl, {
      headers: buildAuthHeaders(crm),
      signal: AbortSignal.timeout(12_000),
    });
    if (!resp.ok) {
      return { ok: false, message: `CRM javobi: HTTP ${resp.status}. API kalit yoki URL ni tekshiring.` };
    }
    const data = await resp.json().catch(() => null);
    const items = extractGenericAudioItems(data, crm.name);
    return {
      ok: true,
      message: `REST CRM ulandi ✅ (Topilgan audio havolalar: ${items.length} ta)`,
    };
  } catch (err) {
    return { ok: false, message: `Ulanish xatosi: ${err.message}` };
  }
}

export async function fetchCrmAudios(crm, limit = 5) {
  if (!crm || !isSafeExternalUrl(crm.baseUrl)) {
    throw new Error("CRM URL manzili noto'g'ri.");
  }

  if (crm.type === "amocrm") {
    const items = [];
    const noteEndpoints = [
      `${crm.baseUrl}/api/v4/leads/notes?filter[note_type][]=call_in&filter[note_type][]=call_out&limit=${limit}&order[updated_at]=desc`,
      `${crm.baseUrl}/api/v4/contacts/notes?filter[note_type][]=call_in&filter[note_type][]=call_out&limit=${limit}&order[updated_at]=desc`,
    ];

    for (const url of noteEndpoints) {
      const resp = await fetch(url, {
        headers: { Authorization: `Bearer ${crm.apiKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (resp.status === 204) continue;
      if (!resp.ok) {
        if (items.length > 0) break;
        throw new Error(`amoCRM API xatosi: HTTP ${resp.status}`);
      }
      const data = await resp.json().catch(() => ({}));
      const notes = data?._embedded?.notes || [];
      for (const note of notes) {
        const link = note?.params?.link;
        if (typeof link !== "string" || !/^https?:\/\//i.test(link.trim())) continue;
        items.push({
          callId: `amo_${note.id}`,
          audioUrl: link.trim(),
          source: crm.name,
          phone: String(note?.params?.phone || ""),
          durationSec: Number(note?.params?.duration || 0) || 0,
          createdAt: note?.created_at ? new Date(note.created_at * 1000).toISOString() : "",
          authRequired: true,
        });
      }
      if (items.length >= limit) break;
    }

    const seen = new Set();
    return items.filter((it) => {
      if (seen.has(it.callId)) return false;
      seen.add(it.callId);
      return true;
    }).slice(0, limit);
  }

  if (crm.type === "bitrix24") {
    const resp = await fetch(
      `${crm.baseUrl}/voximplant.statistic.get.json?SORT=CALL_START_DATE&ORDER=DESC`,
      { signal: AbortSignal.timeout(15_000) }
    );
    if (!resp.ok) {
      throw new Error(`Bitrix24 API xatosi: HTTP ${resp.status}`);
    }
    const data = await resp.json().catch(() => ({}));
    if (data?.error) {
      throw new Error(`Bitrix24 xatosi: ${data.error_description || data.error}`);
    }
    const calls = Array.isArray(data?.result) ? data.result : [];
    const items = [];
    for (const c of calls) {
      let audioUrl = typeof c.CALL_RECORD_URL === "string" ? c.CALL_RECORD_URL.trim() : "";
      if (!audioUrl && c.RECORD_FILE_ID) {
        try {
          const fResp = await fetch(
            `${crm.baseUrl}/disk.file.get.json?id=${encodeURIComponent(String(c.RECORD_FILE_ID))}`,
            { signal: AbortSignal.timeout(10_000) }
          );
          if (fResp.ok) {
            const fData = await fResp.json().catch(() => ({}));
            if (typeof fData?.result?.DOWNLOAD_URL === "string") {
              audioUrl = fData.result.DOWNLOAD_URL.trim();
            }
          }
        } catch {}
      }
      if (!audioUrl || !/^https?:\/\//i.test(audioUrl)) continue;
      items.push({
        callId: `b24_${c.CALL_ID || c.ID || crypto.createHash("sha1").update(audioUrl).digest("hex").slice(0, 12)}`,
        audioUrl,
        source: crm.name,
        phone: String(c.PHONE_NUMBER || ""),
        durationSec: Number(c.CALL_DURATION || 0) || 0,
        createdAt: String(c.CALL_START_DATE || ""),
        authRequired: false,
      });
      if (items.length >= limit) break;
    }
    return items;
  }

  const resp = await fetch(crm.baseUrl, {
    headers: buildAuthHeaders(crm),
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
    throw new Error(`REST CRM API xatosi: HTTP ${resp.status}`);
  }
  const data = await resp.json().catch(() => null);
  return extractGenericAudioItems(data, crm.name).slice(0, limit);
}

function guessExtFromResponse(audioUrl, contentType = "") {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("ogg") || ct.includes("opus")) return ".ogg";
  if (ct.includes("wav")) return ".wav";
  if (ct.includes("mp4") || ct.includes("m4a")) return ".m4a";
  if (ct.includes("flac")) return ".flac";
  if (ct.includes("webm")) return ".webm";
  try {
    const ext = path.extname(new URL(audioUrl).pathname).toLowerCase();
    if ([".mp3", ".wav", ".ogg", ".oga", ".m4a", ".aac", ".flac", ".opus", ".webm", ".mp4"].includes(ext)) {
      return ext;
    }
  } catch {}
  return ".mp3";
}

export async function downloadAndTranscribeAudio({
  audioUrl,
  headers = {},
  language = "uz",
  source = "CRM",
  callId = "",
}) {
  if (!isSafeExternalUrl(audioUrl)) {
    throw new Error("Audio havola xavfsiz emas yoki noto'g'ri.");
  }

  const id = crypto.randomBytes(6).toString("hex");
  let rawPath = "";
  let cleanPath = "";

  try {
    const resp = await fetch(audioUrl, {
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(45_000),
    });

    if (!resp.ok) {
      throw new Error(`Audioni yuklab bo'lmadi: HTTP ${resp.status}`);
    }

    const contentLen = Number(resp.headers.get("content-length") || "0");
    if (contentLen > MAX_AUDIO_BYTES) {
      throw new Error("CRM audio fayli 50 MB limitidan katta.");
    }

    const ext = guessExtFromResponse(audioUrl, resp.headers.get("content-type") || "");
    rawPath = path.join(config.tempDir, `crm_raw_${id}${ext}`);
    cleanPath = path.join(config.tempDir, `crm_clean_${id}.mp3`);

    if (!resp.body) {
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length > MAX_AUDIO_BYTES) {
        throw new Error("CRM audio fayli 50 MB limitidan katta.");
      }
      await fs.writeFile(rawPath, buf);
    } else {
      let bytes = 0;
      const nodeStream = Readable.fromWeb(resp.body);
      nodeStream.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_AUDIO_BYTES) {
          nodeStream.destroy(new Error("CRM audio fayli 50 MB limitidan katta."));
        }
      });
      await pipeline(nodeStream, createWriteStream(rawPath));
    }

    const finalClean = await extractCleanAudio(rawPath, cleanPath, { isDirectVoice: false });
    if (finalClean !== cleanPath) {
      await fs.rm(cleanPath, { force: true }).catch(() => {});
      cleanPath = finalClean;
    }

    const result = await transcribeAudioFile(cleanPath, null, null, {
      lang: language || "uz",
    });

    const text = (result?.polishedText || result?.rawText || "").trim();
    if (!text) {
      throw new Error("Audioda matnga aylantiriladigan nutq topilmadi.");
    }

    return {
      source,
      callId: callId || id,
      text,
      audioUrl,
      provider: result?.providerUsed || config.aiBrandName,
      createdAt: new Date().toISOString(),
    };
  } finally {
    if (rawPath) await fs.rm(rawPath, { force: true }).catch(() => {});
    if (cleanPath) await fs.rm(cleanPath, { force: true }).catch(() => {});
  }
}

async function appendHistoryEntry(entry) {
  const store = await readStore();
  store.history.unshift({
    source: entry.source,
    callId: entry.callId,
    phone: entry.phone || "",
    durationSec: entry.durationSec || 0,
    preview: String(entry.text || "").slice(0, 240),
    createdAt: entry.createdAt || new Date().toISOString(),
  });
  store.history = store.history.slice(0, MAX_HISTORY_ITEMS);
  await saveStore(store);
}

export async function syncCrmCalls(crmOrId, { force = false, limit = 5, onTranscript = null } = {}) {
  const crm = typeof crmOrId === "string" ? await getCrmById(crmOrId) : crmOrId;
  if (!crm) throw new Error("CRM topilmadi.");

  const items = await fetchCrmAudios(crm, limit);
  const processedSet = new Set(Array.isArray(crm.processedIds) ? crm.processedIds : []);
  const targets = force ? items : items.filter((it) => !processedSet.has(it.callId));

  const transcripts = [];
  const errors = [];

  for (const item of targets) {
    try {
      const headers = item.authRequired && crm.apiKey ? buildAuthHeaders(crm) : {};
      const tr = await downloadAndTranscribeAudio({
        audioUrl: item.audioUrl,
        headers,
        language: crm.language || "uz",
        source: crm.name,
        callId: item.callId,
      });

      const enriched = {
        ...tr,
        phone: item.phone || "",
        durationSec: item.durationSec || 0,
        crmId: crm.id,
        notifyChatId: crm.notifyChatId || "",
      };

      transcripts.push(enriched);
      processedSet.add(item.callId);
      await appendHistoryEntry(enriched);

      if (typeof onTranscript === "function") {
        await onTranscript(enriched).catch(() => {});
      }
    } catch (err) {
      errors.push(`${item.callId}: ${err.message}`);
    }
  }

  const nextProcessed = Array.from(processedSet).slice(-MAX_PROCESSED_IDS);
  const statusText =
    transcripts.length > 0
      ? `✅ ${transcripts.length} ta yangi audio matnga aylantirildi`
      : errors.length > 0
      ? `⚠️ ${errors.length} ta xato`
      : `ℹ️ Yangi audio topilmadi (jami tekshirildi: ${items.length})`;

  await updateCrm(crm.id, {
    processedIds: nextProcessed,
    lastSyncAt: new Date().toISOString(),
    lastSyncStatus: statusText,
    totalTranscribed: Number(crm.totalTranscribed || 0) + transcripts.length,
  });

  return {
    found: items.length,
    processed: transcripts.length,
    transcripts,
    errors,
    statusText,
  };
}

export async function syncAllAutoCrms(onTranscript = null) {
  if (syncRunning) return;
  syncRunning = true;
  try {
    const crms = await listCrms();
    for (const crm of crms) {
      if (!crm.autoSync) continue;
      try {
        await syncCrmCalls(crm, { force: false, limit: 3, onTranscript });
      } catch (err) {
        console.warn(`[CRM AutoSync] ${crm.name} xatosi:`, err.message);
        await updateCrm(crm.id, {
          lastSyncAt: new Date().toISOString(),
          lastSyncStatus: `⚠️ Xato: ${String(err.message).slice(0, 90)}`,
        }).catch(() => {});
      }
    }
  } finally {
    syncRunning = false;
  }
}

export function startCrmSyncLoop(onTranscript = null) {
  stopCrmSyncLoop();
  const intervalMs = config.crmSyncIntervalMs || 300_000;
  syncTimer = setInterval(() => {
    syncAllAutoCrms(onTranscript).catch(() => {});
  }, intervalMs);
  if (typeof syncTimer.unref === "function") {
    syncTimer.unref();
  }
  console.log(`🔗 CRM avto-sinxron taymeri yoqildi (har ${Math.round(intervalMs / 60000)} daqiqada)`);
  return syncTimer;
}

export function stopCrmSyncLoop() {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}
