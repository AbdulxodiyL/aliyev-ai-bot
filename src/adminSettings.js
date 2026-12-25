import fs from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { config, ROOT_DIR } from "./config.js";

const SETTINGS_FILE = path.join(ROOT_DIR, "admin_settings.json");
const ENV_FILE = path.join(ROOT_DIR, ".env");

const DEFAULT_ADMIN_SETTINGS = {
  adminPassword: (process.env.ADMIN_PASSWORD || "kotib777").trim(),
  pricePerMinute: 285,
  starterBalance: 6000,
  usdToUzsRate: 12900,
  paymentCardInfo: "",
  supportHandle: (process.env.SUPPORT_HANDLE || "Aliyevv_0").trim(),
  promoCodes: {},
  groupsEnabled: true,
  groupAutoVoice: true,
};

let cachedSettings = null;

function loadInitialSync() {
  if (cachedSettings) return cachedSettings;
  let saved = {};
  try {
    if (existsSync(SETTINGS_FILE)) {
      saved = JSON.parse(readFileSync(SETTINGS_FILE, "utf-8")) || {};
    }
  } catch {}

  cachedSettings = {
    ...DEFAULT_ADMIN_SETTINGS,
    ...saved,
  };

  // Agar admin panel orqali API token yoki brend nomi yangilangan bo'lsa, darhol config'ga yuklaymiz
  const configKeys = [
    "aiBrandName",
    "sttProvider",
    "groqApiKey",
    "geminiApiKey",
    "geminiModel",
    "hfToken",
    "hfSttModel",
  ];
  for (const k of configKeys) {
    if (typeof saved[k] === "string" && saved[k].trim()) {
      config[k] = k === "sttProvider" ? saved[k].trim().toLowerCase() : saved[k].trim();
    }
  }

  return cachedSettings;
}

loadInitialSync();

export function getAdminSettings() {
  return loadInitialSync();
}

export function maskSecretToken(token) {
  const t = String(token || "").trim();
  if (!t) return "Kiritilmagan ❌";
  if (t.length <= 10) return `${t.slice(0, 2)}***${t.slice(-2)} ✅`;
  return `${t.slice(0, 6)}...${t.slice(-4)} ✅`;
}

async function syncEnvKey(envVarName, newValue) {
  try {
    let content = "";
    try {
      content = await fs.readFile(ENV_FILE, "utf-8");
    } catch {
      return;
    }
    const safeVal = String(newValue ?? "").replace(/[\r\n]+/g, " ").trim();
    const rx = new RegExp(`^${envVarName}=.*$`, "m");
    if (rx.test(content)) {
      content = content.replace(rx, `${envVarName}=${safeVal}`);
    } else {
      content = content.trimEnd() + `\n${envVarName}=${safeVal}\n`;
    }
    await fs.writeFile(ENV_FILE, content, "utf-8");
  } catch {}
}

const CONFIG_TO_ENV_MAP = {
  adminPassword: "ADMIN_PASSWORD",
  aiBrandName: "AI_BRAND_NAME",
  sttProvider: "STT_PROVIDER",
  groqApiKey: "GROQ_API_KEY",
  geminiApiKey: "GEMINI_API_KEY",
  geminiModel: "GEMINI_MODEL",
  hfToken: "HF_TOKEN",
  hfSttModel: "HF_STT_MODEL",
};

/**
 * Admin paneldan kiritilgan har qanday o'zgarishni (parol, API token, tarif, guruh rejimi)
 * serverni o'chirmasdan (Hot-Reload) darhol xotiraga, admin_settings.json va .env ga saqlaydi!
 */
export async function updateAdminSettings(patch = {}) {
  const cur = loadInitialSync();
  const updated = { ...cur, ...patch, updatedAt: new Date().toISOString() };
  cachedSettings = updated;

  for (const [key, val] of Object.entries(patch)) {
    if (Object.prototype.hasOwnProperty.call(config, key) && typeof val === "string") {
      config[key] = key === "sttProvider" ? val.trim().toLowerCase() : val.trim();
    }
    if (CONFIG_TO_ENV_MAP[key] && val !== undefined) {
      await syncEnvKey(CONFIG_TO_ENV_MAP[key], val);
    }
  }

  await fs.writeFile(SETTINGS_FILE, JSON.stringify(updated, null, 2), "utf-8");
  return updated;
}
