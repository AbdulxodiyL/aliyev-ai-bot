import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT_DIR, ".env") });

export const config = {
  aiBrandName: (process.env.AI_BRAND_NAME || "Aliyev AI").trim(),
  botToken: (process.env.BOT_TOKEN || "").trim(),
  sttProvider: (process.env.STT_PROVIDER || "auto").trim().toLowerCase(),
  hfToken: (process.env.HF_TOKEN || "").trim(),
  geminiApiKey: (process.env.GEMINI_API_KEY || "").trim(),
  geminiModel: (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim(),
  geminiTtsModel: (process.env.GEMINI_TTS_MODEL || "gemini-3.8-flash-tts").trim(),
  groqApiKey: (process.env.GROQ_API_KEY || "").trim(),
  hfSttModel: (process.env.HF_STT_MODEL || "openai/whisper-large-v3-turbo").trim(),
  localOnnxModel: (process.env.LOCAL_ONNX_MODEL || "onnx-community/whisper-small").trim(),
  enableTextPolish: (process.env.ENABLE_TEXT_POLISH || "true").trim().toLowerCase() === "true",
  telegramApiId: Number((process.env.TELEGRAM_API_ID || "0").trim()) || 0,
  telegramApiHash: (process.env.TELEGRAM_API_HASH || "").trim(),
  localBotApiUrl: (process.env.LOCAL_BOT_API_URL || "").trim(),
  renderApiKey: (process.env.RENDER_API_KEY || "").trim(),
  antiSleepEnabled: (process.env.ANTI_SLEEP_ENABLED || "true").trim().toLowerCase() !== "false",
  antiSleepIntervalMs: Math.max(30_000, Number(process.env.ANTI_SLEEP_INTERVAL_MS || 120_000) || 120_000),
  crmSyncIntervalMs: Math.max(60_000, Number(process.env.CRM_SYNC_INTERVAL_MS || 300_000) || 300_000),
  tempDir: path.join(ROOT_DIR, "temp_media"),
  sessionFile: path.join(ROOT_DIR, "mtproto_bot_session.txt"),
};

fs.mkdirSync(config.tempDir, { recursive: true });
