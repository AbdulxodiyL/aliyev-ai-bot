import fs from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { ROOT_DIR } from "./config.js";
import { getAdminSettings } from "./adminSettings.js";

const DEFAULT_USAGE_FILE = path.join(ROOT_DIR, "api_usage.json");

export const DEFAULT_API_PRICING_USD = {
  // Google Gemini (v2.5 / v4 Flash Audio & Text) — 1 000 000 token uchun USD narxi:
  geminiAudioInputPer1M: 1.0,
  geminiTextInputPer1M: 0.3,
  geminiOutputPer1M: 2.5,
  // Groq LPU (Llama-3.3-70B-Versatile) — 1 000 000 token uchun USD narxi:
  groqLlmInputPer1M: 0.59,
  groqLlmOutputPer1M: 0.79,
  // Groq Whisper STT — 1 soatlik (3600 soniya) audio uchun USD narxi:
  groqWhisperV3PerHour: 0.111,
  groqWhisperTurboPerHour: 0.04,
};

export function createEmptyBucket() {
  return {
    gemini: {
      inputTextTokens: 0,
      inputAudioTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      audioSeconds: 0,
      requests: 0,
    },
    groq: {
      llmInputTokens: 0,
      llmOutputTokens: 0,
      llmTotalTokens: 0,
      llmRequests: 0,
      whisperV3Seconds: 0,
      whisperTurboSeconds: 0,
      sttRequests: 0,
    },
    tts: {
      characters: 0,
      requests: 0,
    },
    revenue: {
      billedUzs: 0,
      billedJobs: 0,
    },
  };
}

function normalizeBucket(raw = {}) {
  const base = createEmptyBucket();
  return {
    gemini: {
      inputTextTokens: Number(raw?.gemini?.inputTextTokens || 0),
      inputAudioTokens: Number(raw?.gemini?.inputAudioTokens || 0),
      outputTokens: Number(raw?.gemini?.outputTokens || 0),
      totalTokens: Number(raw?.gemini?.totalTokens || 0),
      audioSeconds: Number(raw?.gemini?.audioSeconds || 0),
      requests: Number(raw?.gemini?.requests || 0),
    },
    groq: {
      llmInputTokens: Number(raw?.groq?.llmInputTokens || 0),
      llmOutputTokens: Number(raw?.groq?.llmOutputTokens || 0),
      llmTotalTokens: Number(raw?.groq?.llmTotalTokens || 0),
      llmRequests: Number(raw?.groq?.llmRequests || 0),
      whisperV3Seconds: Number(raw?.groq?.whisperV3Seconds || 0),
      whisperTurboSeconds: Number(raw?.groq?.whisperTurboSeconds || 0),
      sttRequests: Number(raw?.groq?.sttRequests || 0),
    },
    tts: {
      characters: Number(raw?.tts?.characters || 0),
      requests: Number(raw?.tts?.requests || 0),
    },
    revenue: {
      billedUzs: Number(raw?.revenue?.billedUzs || 0),
      billedJobs: Number(raw?.revenue?.billedJobs || 0),
    },
  };
}

/**
 * O'zbekiston vaqti (UTC+5, Asia/Tashkent) bo'yicha YYYY-MM-DD sanasini qaytaradi.
 */
export function getTashkentDateKey(date = new Date()) {
  const tashkentMs = date.getTime() + 5 * 60 * 60 * 1000;
  return new Date(tashkentMs).toISOString().slice(0, 10);
}

let activeUsageFile = DEFAULT_USAGE_FILE;
let cachedState = null;
let writeChain = Promise.resolve();

function createInitialState() {
  const nowIso = new Date().toISOString();
  return {
    startedAt: nowIso,
    keyResetAt: nowIso,
    updatedAt: nowIso,
    total: createEmptyBucket(),
    currentKey: createEmptyBucket(),
    daily: {},
  };
}

function loadStateSync() {
  if (cachedState) return cachedState;
  let parsed = null;
  try {
    if (existsSync(activeUsageFile)) {
      parsed = JSON.parse(readFileSync(activeUsageFile, "utf-8"));
    }
  } catch {}

  if (!parsed || typeof parsed !== "object") {
    cachedState = createInitialState();
    return cachedState;
  }

  const daily = {};
  if (parsed.daily && typeof parsed.daily === "object") {
    const keys = Object.keys(parsed.daily).sort().slice(-31);
    for (const k of keys) {
      daily[k] = normalizeBucket(parsed.daily[k]);
    }
  }

  cachedState = {
    startedAt: parsed.startedAt || new Date().toISOString(),
    keyResetAt: parsed.keyResetAt || parsed.startedAt || new Date().toISOString(),
    updatedAt: parsed.updatedAt || new Date().toISOString(),
    total: normalizeBucket(parsed.total),
    currentKey: normalizeBucket(parsed.currentKey || parsed.total),
    daily,
  };
  return cachedState;
}

function persistStateAsync() {
  const snapshot = JSON.stringify(cachedState, null, 2);
  const targetFile = activeUsageFile;
  writeChain = writeChain
    .then(() => fs.writeFile(targetFile, snapshot, "utf-8"))
    .catch(() => {});
  return writeChain;
}

export function setUsageStoreFileForTests(customFilePath) {
  activeUsageFile = customFilePath || DEFAULT_USAGE_FILE;
  cachedState = null;
}

function getTodayBucket(state) {
  const today = getTashkentDateKey();
  if (!state.daily[today]) {
    state.daily[today] = createEmptyBucket();
    const keys = Object.keys(state.daily).sort();
    while (keys.length > 31) {
      const oldest = keys.shift();
      delete state.daily[oldest];
    }
  }
  return state.daily[today];
}

function mutateAllScopes(mutatorFn) {
  const state = loadStateSync();
  mutatorFn(state.total);
  mutatorFn(state.currentKey);
  mutatorFn(getTodayBucket(state));
  state.updatedAt = new Date().toISOString();
  return persistStateAsync();
}

/**
 * Google Gemini generateContent javobidan (usageMetadata) aniq tokenlarni ajratib oladi.
 * Audio va matn tokenlarini alohida hisoblaydi (chunki ularning 1M token narxi farq qiladi).
 */
export function extractGeminiTokensFromResponse(
  data,
  { isAudio = false, promptChars = 0, outputChars = 0, audioSeconds = 0 } = {}
) {
  const meta = data?.usageMetadata;
  let inputAudioTokens = 0;
  let inputTextTokens = 0;
  let outputTokens = 0;

  if (meta && (meta.promptTokenCount || meta.totalTokenCount || meta.candidatesTokenCount)) {
    const promptTotal = Math.max(0, Number(meta.promptTokenCount || 0));
    const details = Array.isArray(meta.promptTokensDetails) ? meta.promptTokensDetails : [];

    if (details.length > 0) {
      for (const item of details) {
        const count = Math.max(0, Number(item?.tokenCount || 0));
        const mod = String(item?.modality || "").toUpperCase();
        if (mod === "AUDIO") {
          inputAudioTokens += count;
        } else {
          inputTextTokens += count;
        }
      }
      const accounted = inputAudioTokens + inputTextTokens;
      if (promptTotal > accounted) {
        if (isAudio) inputAudioTokens += promptTotal - accounted;
        else inputTextTokens += promptTotal - accounted;
      }
    } else if (isAudio) {
      const estPromptText = Math.min(promptTotal, Math.max(20, Math.ceil(promptChars / 4)));
      inputTextTokens = estPromptText;
      inputAudioTokens = Math.max(0, promptTotal - estPromptText);
    } else {
      inputTextTokens = promptTotal;
    }

    const candOut =
      Math.max(0, Number(meta.candidatesTokenCount || 0)) +
      Math.max(0, Number(meta.thoughtsTokenCount || 0));
    const totalTok = Math.max(0, Number(meta.totalTokenCount || 0));
    outputTokens = candOut > 0 ? candOut : Math.max(0, totalTok - promptTotal);
  } else {
    // Agar usageMetadata kelmasa, taxminiy (32 token/sek audio, 4 belgi/token matn) hisoblaymiz:
    inputTextTokens = Math.max(0, Math.ceil(promptChars / 4));
    inputAudioTokens = isAudio ? Math.max(32, Math.ceil(Math.max(1, audioSeconds) * 32)) : 0;
    outputTokens = Math.max(0, Math.ceil(outputChars / 4));
  }

  const totalTokens = inputTextTokens + inputAudioTokens + outputTokens;
  return { inputTextTokens, inputAudioTokens, outputTokens, totalTokens };
}

export async function recordGeminiUsage(
  data,
  { isAudio = false, promptChars = 0, outputChars = 0, audioSeconds = 0 } = {}
) {
  const tok = extractGeminiTokensFromResponse(data, {
    isAudio,
    promptChars,
    outputChars,
    audioSeconds,
  });
  // Agar audio davomiyligi aniq berilmagan bo'lsa, Gemini audio tokenlaridan (~32 tok/s) hisoblaymiz
  const resolvedAudioSec =
    isAudio && audioSeconds <= 0 && tok.inputAudioTokens > 0
      ? Math.round(tok.inputAudioTokens / 32)
      : Math.max(0, Number(audioSeconds || 0));

  await mutateAllScopes((b) => {
    b.gemini.inputTextTokens += tok.inputTextTokens;
    b.gemini.inputAudioTokens += tok.inputAudioTokens;
    b.gemini.outputTokens += tok.outputTokens;
    b.gemini.totalTokens += tok.totalTokens;
    b.gemini.audioSeconds += resolvedAudioSec;
    b.gemini.requests += 1;
  });

  return tok;
}

export async function recordGroqLlmUsage(data, { promptChars = 0, outputChars = 0 } = {}) {
  const u = data?.usage;
  const inputTokens =
    u && u.prompt_tokens != null
      ? Math.max(0, Number(u.prompt_tokens))
      : Math.max(0, Math.ceil(promptChars / 4));
  const outputTokens =
    u && u.completion_tokens != null
      ? Math.max(0, Number(u.completion_tokens))
      : Math.max(0, Math.ceil(outputChars / 4));
  const totalTokens =
    u && u.total_tokens != null
      ? Math.max(inputTokens + outputTokens, Number(u.total_tokens))
      : inputTokens + outputTokens;

  await mutateAllScopes((b) => {
    b.groq.llmInputTokens += inputTokens;
    b.groq.llmOutputTokens += outputTokens;
    b.groq.llmTotalTokens += totalTokens;
    b.groq.llmRequests += 1;
  });

  return { inputTokens, outputTokens, totalTokens };
}

export async function recordGroqWhisperUsage({
  modelName = "whisper-large-v3-turbo",
  durationSec = 0,
  fallbackBytes = 0,
} = {}) {
  let sec = Number(durationSec || 0);
  if (sec <= 0 && fallbackBytes > 0) {
    // ~48 kbps MP3/OGG = ~6000 bayt/soniya
    sec = Math.max(2, Math.round(fallbackBytes / 6000));
  }
  sec = Math.max(0, sec);
  const isFullV3 = String(modelName).toLowerCase() === "whisper-large-v3";

  await mutateAllScopes((b) => {
    if (isFullV3) {
      b.groq.whisperV3Seconds += sec;
    } else {
      b.groq.whisperTurboSeconds += sec;
    }
    b.groq.sttRequests += 1;
  });

  return { durationSec: sec, modelName };
}

export async function recordTtsUsage(charCount = 0) {
  const chars = Math.max(0, Number(charCount || 0));
  if (!chars) return;
  await mutateAllScopes((b) => {
    b.tts.characters += chars;
    b.tts.requests += 1;
  });
}

export async function recordCustomerBilledUzs(amountUzs = 0) {
  const amt = Math.max(0, Number(amountUzs || 0));
  if (!amt) return;
  await mutateAllScopes((b) => {
    b.revenue.billedUzs += amt;
    b.revenue.billedJobs += 1;
  });
}

/**
 * Admin yangi API token ulaganda yoki "Joriy token hisobini 0 qilish" ni bosganda:
 * provider: "gemini" | "groq" | "all"
 */
export async function resetCurrentKeyUsage(provider = "all") {
  const state = loadStateSync();
  if (provider === "gemini") {
    state.currentKey.gemini = createEmptyBucket().gemini;
  } else if (provider === "groq") {
    state.currentKey.groq = createEmptyBucket().groq;
  } else {
    state.currentKey = createEmptyBucket();
  }
  state.keyResetAt = new Date().toISOString();
  state.updatedAt = new Date().toISOString();
  await persistStateAsync();
  return state;
}

export async function resetAllApiUsage() {
  cachedState = createInitialState();
  await persistStateAsync();
  return cachedState;
}

export function getActivePricingRates() {
  const adm = getAdminSettings();
  const usdToUzsRate = Number(adm.usdToUzsRate) > 0 ? Number(adm.usdToUzsRate) : 12900;
  return {
    usdToUzsRate,
    geminiAudioInputPer1M:
      adm.geminiAudioInputPer1M != null
        ? Number(adm.geminiAudioInputPer1M)
        : DEFAULT_API_PRICING_USD.geminiAudioInputPer1M,
    geminiTextInputPer1M:
      adm.geminiTextInputPer1M != null
        ? Number(adm.geminiTextInputPer1M)
        : DEFAULT_API_PRICING_USD.geminiTextInputPer1M,
    geminiOutputPer1M:
      adm.geminiOutputPer1M != null
        ? Number(adm.geminiOutputPer1M)
        : DEFAULT_API_PRICING_USD.geminiOutputPer1M,
    groqLlmInputPer1M:
      adm.groqLlmInputPer1M != null
        ? Number(adm.groqLlmInputPer1M)
        : DEFAULT_API_PRICING_USD.groqLlmInputPer1M,
    groqLlmOutputPer1M:
      adm.groqLlmOutputPer1M != null
        ? Number(adm.groqLlmOutputPer1M)
        : DEFAULT_API_PRICING_USD.groqLlmOutputPer1M,
    groqWhisperV3PerHour:
      adm.groqWhisperV3PerHour != null
        ? Number(adm.groqWhisperV3PerHour)
        : DEFAULT_API_PRICING_USD.groqWhisperV3PerHour,
    groqWhisperTurboPerHour:
      adm.groqWhisperTurboPerHour != null
        ? Number(adm.groqWhisperTurboPerHour)
        : DEFAULT_API_PRICING_USD.groqWhisperTurboPerHour,
  };
}

/**
 * Berilgan bucket uchun aniq tokenlar soni, USD va O'zbek so'midagi (UZS) xarajatlarni hisoblaydi.
 */
export function calculateBucketCosts(bucketInput, customRates = null) {
  const b = normalizeBucket(bucketInput);
  const r = customRates || getActivePricingRates();

  // 1. Google Gemini xarajati (USD va UZS):
  const geminiUsd =
    (b.gemini.inputAudioTokens / 1_000_000) * r.geminiAudioInputPer1M +
    (b.gemini.inputTextTokens / 1_000_000) * r.geminiTextInputPer1M +
    (b.gemini.outputTokens / 1_000_000) * r.geminiOutputPer1M;

  // 2. Groq LPU (Llama + Whisper) xarajati (USD va UZS):
  const groqLlmUsd =
    (b.groq.llmInputTokens / 1_000_000) * r.groqLlmInputPer1M +
    (b.groq.llmOutputTokens / 1_000_000) * r.groqLlmOutputPer1M;

  const groqWhisperUsd =
    (b.groq.whisperV3Seconds / 3600) * r.groqWhisperV3PerHour +
    (b.groq.whisperTurboSeconds / 3600) * r.groqWhisperTurboPerHour;

  const groqUsd = groqLlmUsd + groqWhisperUsd;
  const totalUsd = geminiUsd + groqUsd;

  const geminiUzs = geminiUsd * r.usdToUzsRate;
  const groqUzs = groqUsd * r.usdToUzsRate;
  const totalUzs = totalUsd * r.usdToUzsRate;

  const inputTokens =
    b.gemini.inputTextTokens + b.gemini.inputAudioTokens + b.groq.llmInputTokens;
  const outputTokens = b.gemini.outputTokens + b.groq.llmOutputTokens;
  const totalTokens = inputTokens + outputTokens;

  // Groq Dual-Stream da 2 ta parallel oqim bitta audioni o'qiydi, shuning uchun real audio vaqti va umumiy STT oqim vaqtini ko'rsatamiz
  const groqSttSeconds = b.groq.whisperV3Seconds + b.groq.whisperTurboSeconds;
  const totalAudioSeconds = b.gemini.audioSeconds + groqSttSeconds;

  const billedUzs = b.revenue.billedUzs;
  const netProfitUzs = billedUzs - totalUzs;

  return {
    bucket: b,
    rates: r,
    inputTokens,
    outputTokens,
    totalTokens,
    groqSttSeconds,
    totalAudioSeconds,
    totalRequests: b.gemini.requests + b.groq.llmRequests + b.groq.sttRequests,
    geminiUsd,
    geminiUzs,
    groqLlmUsd,
    groqWhisperUsd,
    groqUsd,
    groqUzs,
    totalUsd,
    totalUzs,
    billedUzs,
    netProfitUzs,
  };
}

export function getApiUsageReport() {
  const state = loadStateSync();
  const rates = getActivePricingRates();
  const todayKey = getTashkentDateKey();
  const todayBucket = state.daily[todayKey] || createEmptyBucket();

  return {
    todayKey,
    startedAt: state.startedAt,
    keyResetAt: state.keyResetAt,
    updatedAt: state.updatedAt,
    rates,
    today: calculateBucketCosts(todayBucket, rates),
    currentKey: calculateBucketCosts(state.currentKey, rates),
    total: calculateBucketCosts(state.total, rates),
  };
}

/**
 * Kichik so'm qiymatlarini ham (masalan, 12,45 so'm) 0 deb yubormasdan aniq formatlaydi.
 */
export function formatUzsAmount(amount) {
  const val = Number(amount || 0);
  if (val === 0) return "0 so'm";
  const abs = Math.abs(val);
  const sign = val < 0 ? "−" : "";
  if (abs < 1) {
    return `${sign}${abs.toFixed(2).replace(".", ",")} so'm`;
  }
  if (abs < 100) {
    return `${sign}${abs.toFixed(1).replace(".", ",")} so'm`;
  }
  return `${sign}${Math.round(abs).toLocaleString("uz-UZ")} so'm`;
}

export function formatUsdAmount(amount) {
  const val = Number(amount || 0);
  if (val === 0) return "$0.00";
  if (val < 0.01) return `$${val.toFixed(5)}`;
  if (val < 1) return `$${val.toFixed(4)}`;
  return `$${val.toFixed(2)}`;
}

/**
 * O'zbekiston Markaziy Banki (cbu.uz) rasmiy API'sidan jonli 1 USD -> UZS kursini oladi.
 */
export async function fetchLiveCbuUsdRate() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4500);
  try {
    const resp = await fetch("https://cbu.uz/uz/arkhiv-kursov-valyut/json/USD/", {
      signal: ctrl.signal,
    });
    if (!resp.ok) throw new Error(`CBU HTTP ${resp.status}`);
    const arr = await resp.json();
    const rate = Number(arr?.[0]?.Rate);
    if (!rate || Number.isNaN(rate) || rate < 5000) {
      throw new Error("CBU javobidan kurs topilmadi");
    }
    return {
      rate: Math.round(rate * 100) / 100,
      date: arr?.[0]?.Date || "",
    };
  } finally {
    clearTimeout(timer);
  }
}
