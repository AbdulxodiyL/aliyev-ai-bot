import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { Bot, InlineKeyboard, Keyboard, InputFile } from "grammy";

import { config } from "./config.js";
import { extractCleanAudio, convertToTelegramVoiceOgg } from "./audioUtils.js";
import { synthesizeNaturalVoiceNote } from "./ttsService.js";
import { transcribeAudioFile } from "./sttEngine.js";
import { exportToTxt, exportToDocx, exportToSrt } from "./exporters.js";
import { latinToCyrillic, cyrillicToLatin } from "./translit.js";
import { addCustomVocabWords, clearCustomVocab, getCustomVocab } from "./vocabStore.js";
import { isMtprotoConfigured, downloadLargeMediaMtproto } from "./mtprotoDownloader.js";
import { mediaQueue } from "./taskQueue.js";
import { startHealthAndWebhookServer, startAntiSleepLoop } from "./healthServer.js";
import { startCrmSyncLoop } from "./crmService.js";
import { initPersonalKamolAi } from "./kamolAiEngine.js";
import { generateAiText, sanitizePublicError } from "./aiTextService.js";
import { getAdminSettings } from "./adminSettings.js";
import { registerAdminHandlers } from "./adminPanel.js";
import { recordTtsUsage, recordCustomerBilledUzs } from "./apiUsageStore.js";
import {
  ensureUser,
  registerUser,
  updateUser,
  getUserBalance,
  evaluateServiceAccess,
  chargeUser,
  addUserBalance,
  recordUserJob,
} from "./userStore.js";

if (!config.botToken) {
  console.error("❌ XATO: .env faylida BOT_TOKEN topilmadi!");
  process.exit(1);
}

const botOptions = {};
if (config.localBotApiUrl) {
  botOptions.client = { apiRoot: config.localBotApiUrl };
}

const bot = new Bot(config.botToken, botOptions);

const SESSION_CACHE = new Map();
const USER_MODE = new Map();

bot.use(async (ctx, next) => {
  if (ctx.from?.id) {
    await ensureUser(ctx.from).catch(() => {});
  }
  await next();
});

async function sendCrmTranscriptToTelegram(tr) {
  const targetChatId = tr?.notifyChatId;
  if (!targetChatId || !tr?.text) return;

  const header =
    `🔗 <b>CRM Audio → Matn</b>\n` +
    `• Manba: <b>${escapeHtml(tr.source || "CRM")}</b>\n` +
    (tr.callId ? `• Qo'ng'iroq ID: <code>${escapeHtml(tr.callId)}</code>\n` : "") +
    (tr.phone ? `• Telefon: <code>${escapeHtml(tr.phone)}</code>\n` : "") +
    (tr.durationSec ? `• Davomiyligi: <code>${formatDurationShort(tr.durationSec)}</code>\n` : "") +
    `\n`;

  if (tr.text.length <= 3500) {
    await bot.api
      .sendMessage(targetChatId, header + escapeHtml(tr.text), { parse_mode: "HTML" })
      .catch(() => {});
  } else {
    const tmpTxt = path.join(config.tempDir, `crm_${crypto.randomBytes(5).toString("hex")}.txt`);
    try {
      await exportToTxt(tr.text, tmpTxt);
      await bot.api.sendMessage(targetChatId, header + escapeHtml(tr.text.slice(0, 3200)) + "\n…", {
        parse_mode: "HTML",
      });
      await bot.api.sendDocument(targetChatId, new InputFile(tmpTxt, `CRM_${tr.callId || "call"}.txt`));
    } catch {} finally {
      await fs.rm(tmpTxt, { force: true }).catch(() => {});
    }
  }
}

// Parolli /admin Boshqaruv Paneli (menyuda yashirin, faqat /admin orqali kiriladi)
registerAdminHandlers(bot, { onCrmTranscript: sendCrmTranscriptToTelegram });

const SUPPORTED_MEDIA_EXTS = new Set([
  ".mp3", ".wav", ".ogg", ".oga", ".m4a", ".aac", ".flac", ".opus",
  ".amr", ".wma", ".weba", ".mpga",
  ".mp4", ".mkv", ".mov", ".avi", ".webm", ".3gp", ".mpeg", ".m4v", ".ts",
]);

const LANG_LABELS = {
  uz: "O'zbekcha",
  kaa: "Qaraqalpaqsha",
  ru: "Русский",
  en: "English",
  auto: "Aralash",
  tr: "Türkçe",
};

const TRANSLATE_TARGETS = {
  "en-uz": { label: "Eng → Uz", promptLang: "Uzbek (Latin script)", ttsVoice: "uz-UZ-SardorNeural" },
  "en-ru": { label: "Eng → Ru", promptLang: "Russian", ttsVoice: "ru-RU-DmitryNeural" },
  "uz-en": { label: "Uz → Eng", promptLang: "English", ttsVoice: "en-US-GuyNeural" },
  "uz-ru": { label: "Uz → Ru", promptLang: "Russian", ttsVoice: "ru-RU-DmitryNeural" },
  "ru-en": { label: "Ru → Eng", promptLang: "English", ttsVoice: "en-US-GuyNeural" },
  "ru-uz": { label: "Ru → Uz", promptLang: "Uzbek (Latin script)", ttsVoice: "uz-UZ-SardorNeural" },
  en: { label: "English", promptLang: "English", ttsVoice: "en-US-GuyNeural" },
  ru: { label: "Русский", promptLang: "Russian", ttsVoice: "ru-RU-DmitryNeural" },
  tr: { label: "Türkçe", promptLang: "Turkish", ttsVoice: "tr-TR-AhmetNeural" },
  uz: { label: "O'zbekcha", promptLang: "Uzbek (Latin script)", ttsVoice: "uz-UZ-SardorNeural" },
};

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function getBrandFilePrefix() {
  return config.aiBrandName.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "Transkript";
}

function makeTimestampSlug() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}`;
}

function formatShortDate() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDurationShort(seconds) {
  const sec = Math.max(0, Math.round(Number(seconds || 0)));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function calculateFairCost(durationSec = 0) {
  const rate = Number(getAdminSettings().pricePerMinute ?? 285);
  if (rate <= 0) return 0;
  // Sekundbay aniq va adolatli hisoblash (@Kotibaibot kabi, eng kami 65 so'm)
  const sec = Math.max(12, Number(durationSec) || 25);
  return Math.max(65, Math.min(rate * 30, Math.round((sec / 60) * rate)));
}

function calculateTtsCost(text = "") {
  const rate = Number(getAdminSettings().pricePerMinute ?? 285);
  if (rate <= 0) return 0;
  const len = Math.max(1, String(text || "").trim().length);
  return Math.max(65, Math.min(20000, len * 8));
}

function calculateTranslateCost(text = "") {
  const rate = Number(getAdminSettings().pricePerMinute ?? 285);
  if (rate <= 0) return 0;
  const len = Math.max(1, String(text || "").trim().length);
  return Math.max(65, Math.ceil(len / 1000) * 120);
}

function calculateAiMiniCost() {
  const rate = Number(getAdminSettings().pricePerMinute ?? 285);
  if (rate <= 0) return 0;
  return 65;
}

function buildTopupPromptKeyboard() {
  return new InlineKeyboard()
    .text("💳 Hisobni to'ldirish", "open_payment")
    .text("🎟 Promokod kiritish", "open_promo");
}

async function requireActiveBalance(ctx, requiredCost = 0, { clearMode = true } = {}) {
  if (!ctx.from?.id) return true;
  const user = await ensureUser(ctx.from);
  const adm = getAdminSettings();
  const check = evaluateServiceAccess({
    balance: user?.balance ?? adm.starterBalance ?? 6000,
    pricePerMinute: adm.pricePerMinute ?? 285,
    requiredCost,
  });

  if (check.allowed) return true;

  if (clearMode && ctx.chat?.id) {
    USER_MODE.delete(ctx.chat.id);
  }

  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({
      text: check.reason === "empty" ? "Hisobingizda mablag' tugagan! To'ldiring." : "Mablag' yetarli emas!",
      show_alert: true,
    }).catch(() => {});
  }

  const msg =
    check.reason === "empty"
      ? `⚠️ <b>Hisobingizda mablag' tugagan!</b>\n\n` +
        `Xizmatlardan foydalanish uchun iltimos, avval hisobingizni to'ldiring.\n\n` +
        `💳 Joriy balans: <code>0 so'm</code>`
      : `⚠️ <b>Hisobingizda mablag' yetarli emas!</b>\n\n` +
        `• Joriy balans: <code>${check.balance.toLocaleString("uz-UZ")} so'm</code>\n` +
        `• Ushbu xizmat uchun: <code>~${check.required.toLocaleString("uz-UZ")} so'm</code>\n\n` +
        `Iltimos, hisobingizni to'ldiring.`;

  await ctx.reply(msg, {
    parse_mode: "HTML",
    reply_markup: buildTopupPromptKeyboard(),
  }).catch(() => {});

  return false;
}

function estimateRemainingMinutes(balance) {
  const rate = Math.max(1, Number(getAdminSettings().pricePerMinute || 285));
  return Math.max(0, Math.floor(Number(balance || 0) / rate));
}

// ======================================================
// REPLY KEYBOARDS (FAQAT YANGI MENYU + SUBMENYULAR + TO'LOV)
// ======================================================
function buildNewMainKeyboard() {
  return new Keyboard()
    .text("🎙 Audio va video → matn")
    .row()
    .text("👥 Uchrashuvni yozib olish")
    .row()
    .text("📝 Matn ▸")
    .text("🎬 Video ▸")
    .row()
    .text("📁 Mening ishlarim")
    .text("💳 Balans ▸")
    .row()
    .text("⚙️ Sozlamalar va yordam ▸")
    .text("🆘 Yordam")
    .resized()
    .persistent();
}

function buildNewTextSubKeyboard() {
  return new Keyboard()
    .text("Tarjima qilish")
    .text("Matnni ovozlashtirish")
    .row()
    .text("Xulosa")
    .text("Lotin Kirill")
    .row()
    .text("← Asosiy menyu")
    .resized()
    .persistent();
}

function buildNewVideoSubKeyboard() {
  return new Keyboard()
    .text("Subtitr qo'shish")
    .text("Tayyor ovozlar bilan tarjima")
    .row()
    .text("← Asosiy menyu")
    .resized()
    .persistent();
}

function buildNewBalanceSubKeyboard() {
  return new Keyboard()
    .text("Balansni to'ldirish")
    .text("Xizmatlar narxi")
    .row()
    .text("Promokod kiritish")
    .row()
    .text("← Asosiy menyu")
    .resized()
    .persistent();
}

function buildNewSettingsSubKeyboard() {
  return new Keyboard()
    .text("Mening sozlamalarim")
    .text("Ma'lumot")
    .row()
    .text("Yordam")
    .row()
    .text("← Asosiy menyu")
    .resized()
    .persistent();
}

function buildCabinetKeyboard() {
  return new Keyboard()
    .text("Ma'lumot")
    .text("Balans")
    .row()
    .text("Narxlar")
    .text("Promokod")
    .row()
    .text("Mening sozlamalarim")
    .text("Yordam")
    .row()
    .text("Asosiy menyu")
    .resized()
    .persistent();
}

function buildPaymentSystemsKeyboard() {
  return new Keyboard()
    .text("Payme")
    .text("Click")
    .row()
    .text("UzCard")
    .text("Humo")
    .row()
    .text("Ortga qaytish")
    .resized()
    .persistent();
}

function getUserMainKeyboard() {
  return buildNewMainKeyboard();
}

// @Kotibaibot 1:1 ixcham 2×2 natija tugmalari (ortiqcha tugmalarsiz!)
function buildCleanResultKeyboard(jobId) {
  return new InlineKeyboard()
    .text("Xulosa", `ai:summary:${jobId}`)
    .text("Tarjima qilish", `ai:translate:${jobId}`)
    .row()
    .text("AI'dan so'rash", `ai:ask:${jobId}`)
    .text("Format", `format:menu:${jobId}`);
}

function cacheSession(jobId, payload) {
  if (SESSION_CACHE.size > 250) {
    const oldestKey = SESSION_CACHE.keys().next().value;
    SESSION_CACHE.delete(oldestKey);
  }
  SESSION_CACHE.set(jobId, payload);
}

async function synthesizeVoiceNote(text, voiceName, outDir, ratePct = 0) {
  return synthesizeNaturalVoiceNote(text, voiceName, outDir, ratePct);
}

async function downloadStandardTelegramFile(filePath, destPath) {
  if (config.localBotApiUrl && (filePath.startsWith("/") || /^[A-Za-z]:\\/.test(filePath))) {
    await fs.copyFile(filePath, destPath);
    return;
  }
  const apiRoot = config.localBotApiUrl || "https://api.telegram.org";
  const url = `${apiRoot}/file/bot${config.botToken}/${filePath}`;
  const resp = await fetch(url);
  if (!resp.ok || !resp.body) {
    throw new Error(`Faylni yuklab bo'lmadi (${resp.status})`);
  }
  await pipeline(Readable.fromWeb(resp.body), createWriteStream(destPath));
}

async function safeEditStatus(ctx, chatId, msgId, htmlText, extra = {}) {
  try {
    await ctx.api.editMessageText(chatId, msgId, htmlText, {
      parse_mode: "HTML",
      ...extra,
    });
  } catch {}
}

// ======================================================
// 1. /START, IMKONIYATLAR VA AVTOMATIK RO'YXATDAN O'TISH
// ======================================================
function buildCapabilitiesText() {
  const adm = getAdminSettings();
  const bonus = (adm.starterBalance ?? 6000).toLocaleString("uz-UZ");
  return (
    `👋 <b>${escapeHtml(config.aiBrandName)} Botga xush kelibsiz!</b>\n\n` +
    `<b>Bu bot nimalar qila oladi?</b>\n` +
    `🎙 Ovozli xabar, audio va videoni (<b>2 GB gacha</b>) aniq matnga o'giradi\n` +
    `🗣 O'zbekcha shevalar, rus va ingliz tillarini yaxshi tushunadi\n` +
    `🔊 Matnni tabiiy ovozga (TTS) aylantiradi\n` +
    `🌐 Tillararo tez tarjima qiladi\n` +
    `📄 Matndan xulosa chiqaradi va savollarga javob beradi\n` +
    `🔤 Lotin ↔️ Kirill o'giradi\n` +
    `🎬 Videoga dublyaj va subtitr (<code>.srt</code>) tayyorlaydi\n` +
    `📎 Natijani <code>.txt</code>, <code>.docx</code> va <code>.srt</code> formatda beradi\n\n` +
    `🎁 Yangi foydalanuvchilarga sinab ko'rish uchun <b>${bonus} so'm</b> bonus!`
  );
}

function buildPhoneStepKeyboard() {
  return new Keyboard()
    .requestContact("📱 Telefon raqamini yuborish")
    .row()
    .text("⏭ Asosiy menyuni ochish")
    .resized()
    .persistent();
}

function isUserRegistrationComplete(user) {
  return Boolean(user?.phone && user?.name && user?.onboardingDone);
}

async function promptRegistrationStepPhone(ctx) {
  USER_MODE.set(ctx.chat.id, { type: "reg_phone" });
  await ctx.reply(
    buildCapabilitiesText() +
      "\n\n" +
      "📋 <b>Tezkor ro'yxatdan o'tish (1/2-qadam):</b>\n" +
      "Pastdagi <b>«📱 Telefon raqamini yuborish»</b> tugmasini bosing — keyingi qadam avtomatik davom etadi.",
    {
      parse_mode: "HTML",
      reply_markup: buildPhoneStepKeyboard(),
    }
  );
}

async function promptRegistrationStepName(ctx, suggestedName = "") {
  USER_MODE.set(ctx.chat.id, { type: "reg_name", suggestedName });
  const kb = suggestedName
    ? new InlineKeyboard().text(`✅ ${suggestedName.slice(0, 36)}`, "reg:use_tg_name")
    : undefined;
  await ctx.reply(
    "✅ <b>Telefon raqamingiz qabul qilindi!</b>\n\n" +
      "📋 <b>Ro'yxatdan o'tish (2/2-qadam):</b>\n" +
      "Endi <b>ism va familiyangizni</b> yozib yuboring" +
      (suggestedName ? " yoki pastdagi tugmani bosing:" : ":"),
    {
      parse_mode: "HTML",
      reply_markup: kb,
    }
  );
}

async function completeRegistration(ctx, fullName) {
  USER_MODE.delete(ctx.chat.id);
  const cleanedName = String(fullName || "").trim().slice(0, 80) || "Foydalanuvchi";
  const user = await registerUser(ctx.from.id, {
    name: cleanedName,
    username: ctx.from.username || "",
    onboardingDone: true,
  });
  const adm = getAdminSettings();
  const bonus = (user.balance ?? adm.starterBalance ?? 6000).toLocaleString("uz-UZ");

  await ctx.reply(
    `🎉 <b>Tabriklaymiz, ${escapeHtml(cleanedName)}!</b>\n` +
      `Siz <b>${escapeHtml(config.aiBrandName)} Bot</b>da muvaffaqiyatli ro'yxatdan o'tdingiz!\n\n` +
      `💳 <b>Balansingiz:</b> <code>${bonus} so'm</code>\n\n` +
      "Hoziroq ovozli xabar, audio yoki video yuboring — yoki pastdagi menyudan kerakli xizmatni tanlang! 👇",
    {
      parse_mode: "HTML",
      reply_markup: getUserMainKeyboard(user),
    }
  );
}

bot.command("start", async (ctx) => {
  if (ctx.chat.type !== "private") {
    if (!getAdminSettings().groupsEnabled) return;
    await ctx.reply(
      `👋 <b>${escapeHtml(config.aiBrandName)} Bot</b> guruhda faol!\n\n` +
        "Ovozli xabarlarni avtomatik matnga o'giraman. Audio yoki videoga reply qilib <code>/matn</code> deb yozsangiz ham ishlaydi.",
      { parse_mode: "HTML" }
    );
    return;
  }

  USER_MODE.delete(ctx.chat.id);
  const user = await ensureUser(ctx.from);

  if (!isUserRegistrationComplete(user)) {
    if (!user.phone) {
      await promptRegistrationStepPhone(ctx);
      return;
    }
    const tgName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ").trim();
    await promptRegistrationStepName(ctx, user.name || tgName);
    return;
  }

  await ctx.reply(buildCapabilitiesText(), {
    parse_mode: "HTML",
    reply_markup: getUserMainKeyboard(user),
  });
});

bot.callbackQuery("reg:use_tg_name", async (ctx) => {
  await ctx.answerCallbackQuery({ text: "Ism saqlandi ✅" });
  const mode = USER_MODE.get(ctx.chat.id);
  const tgName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ").trim();
  const chosen = mode?.suggestedName || tgName || "Foydalanuvchi";
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
  await completeRegistration(ctx, chosen);
});

// Ovozni matnga oqimi (@Kotibaibot 1:1)
async function startSttFlow(ctx) {
  if (!(await requireActiveBalance(ctx))) return;
  USER_MODE.delete(ctx.chat.id);
  const kb = new InlineKeyboard()
    .text("O'zbekcha", "stt_lang:uz")
    .text("Qaraqalpaqsha", "stt_lang:kaa")
    .row()
    .text("Русский", "stt_lang:ru")
    .text("English", "stt_lang:en")
    .text("Aralash", "stt_lang:auto")
    .row()
    .text("Mening ishlarim", "my_works");

  await ctx.reply("Natija tilini tanlang", { reply_markup: kb });
}

bot.command("speech_to_text", startSttFlow);

bot.callbackQuery(/^stt_lang:(uz|kaa|ru|en|auto)$/, async (ctx) => {
  if (!(await requireActiveBalance(ctx))) return;
  const lang = ctx.match[1];
  const sttCode = lang === "kaa" ? "uz" : lang;
  await updateUser(ctx.from.id, { sttLang: sttCode, sttLangDisplay: lang });
  await ctx.answerCallbackQuery();

  const kb = new InlineKeyboard()
    .text("📝 Oddiy matn", "stt_fmt:plain")
    .text("🗣️ Spiker va taymkod", "stt_fmt:timecode");

  await safeEditStatus(ctx, ctx.chat.id, ctx.msg.message_id, "Natijani qay tartibda olmoqchisiz?", {
    reply_markup: kb,
  });
});

bot.callbackQuery(/^stt_fmt:(plain|timecode)$/, async (ctx) => {
  if (!(await requireActiveBalance(ctx))) return;
  const fmt = ctx.match[1];
  await updateUser(ctx.from.id, { sttFormat: fmt });
  await ctx.answerCallbackQuery();
  await safeEditStatus(
    ctx,
    ctx.chat.id,
    ctx.msg.message_id,
    "<b>Audio va video → matn</b>\n\n" +
      "Menga audio, video, ovozli xabar yoki dumaloq videoni yuboring (2 GB gacha).\n\n" +
      "<i>Saqlandi — keyingi safar shu sozlama bilan. O'zgartirish: /mysettings</i>"
  );
});

// Matnni ovozga oqimi (@Kotibaibot 1:1)
async function startTtsFlow(ctx) {
  if (!(await requireActiveBalance(ctx))) return;
  const kb = new InlineKeyboard()
    .text("O'zbek", "tts_lang:uz")
    .text("Русский", "tts_lang:ru")
    .text("English", "tts_lang:en")
    .row()
    .text("Mening ishlarim", "my_works");

  await ctx.reply("Natija tilini tanlang", { reply_markup: kb });
}

bot.command("text_to_speech", startTtsFlow);

bot.callbackQuery(/^tts_lang:(uz|ru|en)$/, async (ctx) => {
  if (!(await requireActiveBalance(ctx))) return;
  const lang = ctx.match[1];
  await ctx.answerCallbackQuery();

  if (lang === "uz") {
    const kb = new InlineKeyboard()
      .text("👨 Sardor (Tabiiy)", "tts_voice:uz-UZ-SardorNeural")
      .text("👩 Madina (Tabiiy)", "tts_voice:uz-UZ-MadinaNeural")
      .row()
      .text("🎙 Kore (Yumshoq)", "tts_voice:gemini:Kore")
      .text("🎧 Charon (Chuqur)", "tts_voice:gemini:Charon");
    await safeEditStatus(ctx, ctx.chat.id, ctx.msg.message_id, "Tabiiy ovozni tanlang:", {
      reply_markup: kb,
    });
    return;
  }

  const voice = lang === "ru" ? "ru-RU-DmitryNeural" : "en-US-GuyNeural";
  await updateUser(ctx.from.id, { ttsVoice: voice });
  USER_MODE.set(ctx.chat.id, { type: "tts", voice, ratePct: 0 });
  const speedKb = new InlineKeyboard().text("⏩ Tezlik: 1,0×", "tts_speed_open");
  await safeEditStatus(
    ctx,
    ctx.chat.id,
    ctx.msg.message_id,
    "Menga matn yuboring.\nYoki .txt, .srt faylini yuboring.",
    { reply_markup: speedKb }
  );
});

bot.callbackQuery(/^tts_voice:(.+)$/, async (ctx) => {
  if (!(await requireActiveBalance(ctx))) return;
  const voice = ctx.match[1];
  await updateUser(ctx.from.id, { ttsVoice: voice });
  USER_MODE.set(ctx.chat.id, { type: "tts", voice, ratePct: 0 });
  await ctx.answerCallbackQuery();
  const speedKb = new InlineKeyboard().text("⏩ Tezlik: 1,0×", "tts_speed_open");
  await safeEditStatus(
    ctx,
    ctx.chat.id,
    ctx.msg.message_id,
    "Menga matn yuboring.\nYoki .txt, .srt faylini yuboring.",
    { reply_markup: speedKb }
  );
});

bot.callbackQuery("tts_speed_open", async (ctx) => {
  await ctx.answerCallbackQuery();
  const cur = USER_MODE.get(ctx.chat.id)?.ratePct || 0;
  const kb = new InlineKeyboard()
    .text(cur === -20 ? "0,8× ✓" : "0,8×", "tts_spd:-20")
    .text(cur === -10 ? "0,9× ✓" : "0,9×", "tts_spd:-10")
    .text(cur === 0 ? "1,0× ✓" : "1,0×", "tts_spd:0")
    .text(cur === 10 ? "1,1× ✓" : "1,1×", "tts_spd:10")
    .text(cur === 20 ? "1,2× ✓" : "1,2×", "tts_spd:20");
  await ctx.editMessageReplyMarkup({ reply_markup: kb }).catch(() => {});
});

bot.callbackQuery(/^tts_spd:(-?\d+)$/, async (ctx) => {
  const ratePct = Number(ctx.match[1]);
  const prev = USER_MODE.get(ctx.chat.id) || { type: "tts" };
  USER_MODE.set(ctx.chat.id, { ...prev, type: "tts", ratePct });
  const label = (1 + ratePct / 100).toFixed(1).replace(".", ",") + "×";
  await ctx.answerCallbackQuery({ text: `Tezlik: ${label}` });
  const kb = new InlineKeyboard().text(`⏩ Tezlik: ${label}`, "tts_speed_open");
  await ctx.editMessageReplyMarkup({ reply_markup: kb }).catch(() => {});
});

// Tarjima oqimi (@Kotibaibot 1:1)
async function startTranslateFlow(ctx) {
  if (!(await requireActiveBalance(ctx))) return;
  const kb = new InlineKeyboard()
    .text("Eng - Uz", "mode:tr:en-uz")
    .text("Eng - Ru", "mode:tr:en-ru")
    .row()
    .text("Uz - Eng", "mode:tr:uz-en")
    .text("Uz - Ru", "mode:tr:uz-ru")
    .row()
    .text("Ru - Eng", "mode:tr:ru-en")
    .text("Ru - Uz", "mode:tr:ru-uz")
    .row()
    .text("Mening ishlarim", "my_works");

  USER_MODE.set(ctx.chat.id, { type: "translate", target: "uz-en" });
  await ctx.reply("Hujjat yoki matn qaysi tildan qaysi tilga tarjima qilinsin?", {
    reply_markup: kb,
  });
}

bot.command("translate", startTranslateFlow);

bot.callbackQuery(/^mode:tr:([a-z-]+)$/, async (ctx) => {
  if (!(await requireActiveBalance(ctx))) return;
  const target = ctx.match[1];
  USER_MODE.set(ctx.chat.id, { type: "translate", target });
  const info = TRANSLATE_TARGETS[target] || TRANSLATE_TARGETS["uz-en"];
  await ctx.answerCallbackQuery();
  await safeEditStatus(
    ctx,
    ctx.chat.id,
    ctx.msg.message_id,
    `🌐 Yo'nalish: <b>${info.label}</b>\n\nMenga matn yoki ovozli xabar yuboring.`
  );
});

// Lotin ↔ Kirill oqimi (@Kotibaibot 1:1)
async function startScriptFlow(ctx) {
  if (!(await requireActiveBalance(ctx))) return;
  USER_MODE.set(ctx.chat.id, { type: "script", dir: "auto" });
  const kb = new InlineKeyboard()
    .text("Lotin → Kirill", "script_dir:lat2cyr")
    .text("Kirill → Lotin", "script_dir:cyr2lat");
  await ctx.reply("Qaysi alifboga aylantirmoqchisiz?", { reply_markup: kb });
}

bot.command("lotin_kirill", startScriptFlow);

bot.callbackQuery(/^script_dir:(lat2cyr|cyr2lat)$/, async (ctx) => {
  if (!(await requireActiveBalance(ctx))) return;
  const dir = ctx.match[1];
  USER_MODE.set(ctx.chat.id, { type: "script", dir });
  await ctx.answerCallbackQuery();
  await safeEditStatus(
    ctx,
    ctx.chat.id,
    ctx.msg.message_id,
    `🔤 <b>${dir === "lat2cyr" ? "Lotin → Kirill" : "Kirill → Lotin"}</b>\n\nMenga matn yuboring.`
  );
});

// Xulosa oqimi
async function startSummaryFlow(ctx) {
  if (!(await requireActiveBalance(ctx))) return;
  USER_MODE.set(ctx.chat.id, { type: "summary", lang: "O'zbekcha" });
  const kb = new InlineKeyboard()
    .text("O'zbekcha", "sum_lang:O'zbekcha")
    .text("Русский", "sum_lang:Русский")
    .text("English", "sum_lang:English")
    .row()
    .text("Mening ishlarim", "my_works");
  await ctx.reply("Natija tilini tanlang", { reply_markup: kb });
}

bot.callbackQuery(/^sum_lang:(.+)$/, async (ctx) => {
  if (!(await requireActiveBalance(ctx))) return;
  const lang = ctx.match[1];
  USER_MODE.set(ctx.chat.id, { type: "summary", lang });
  await ctx.answerCallbackQuery();
  await safeEditStatus(
    ctx,
    ctx.chat.id,
    ctx.msg.message_id,
    `📋 <b>Xulosa (${escapeHtml(lang)})</b>\n\nMenga matn, audio yoki video yuboring.`
  );
});

// Dublyaj oqimi (@Kotibaibot 1:1)
async function startDubbingFlow(ctx) {
  if (!(await requireActiveBalance(ctx))) return;
  const kb = new InlineKeyboard()
    .text("Ovozli tarjima", "dub_pick:uz-en")
    .text("Dublyaj (O'zbekcha)", "dub_pick:uz")
    .row()
    .text("Русский dublyaj", "dub_pick:ru")
    .text("Mening ishlarim", "my_works")
    .row()
    .text("Bekor qilish", "cancel_flow");

  await ctx.reply(
    "<b>Qaysi turini tanlaysiz?</b>\n\n" +
      "<b>Ovozli tarjima</b> — nutq tarjima qilinib, bazamizdagi ovozlar bilan televizordagidek o'qiladi.\n" +
      "<b>Dublyaj</b> — tabiiy neyron ovozda qayta ovozlashtiriladi.",
    { parse_mode: "HTML", reply_markup: kb }
  );
}

bot.callbackQuery(/^dub_pick:([a-z-]+)$/, async (ctx) => {
  if (!(await requireActiveBalance(ctx))) return;
  const target = ctx.match[1];
  USER_MODE.set(ctx.chat.id, { type: "dubbing", target });
  await ctx.answerCallbackQuery();
  await safeEditStatus(
    ctx,
    ctx.chat.id,
    ctx.msg.message_id,
    "🎬 Menga audio, ovozli xabar yoki video yuboring."
  );
});

bot.callbackQuery("cancel_flow", async (ctx) => {
  USER_MODE.delete(ctx.chat.id);
  await ctx.answerCallbackQuery({ text: "Bekor qilindi" });
  await ctx.deleteMessage().catch(() => {});
});

// Mening ishlarim (@Kotibaibot 1:1)
async function showMyWorks(ctx) {
  const user = await ensureUser(ctx.from);
  const jobs = Array.isArray(user?.recentJobs) ? user.recentJobs : [];

  if (!jobs.length) {
    const emptyText = "📁 <b>Mening ishlarim</b>\n\nHozircha bajarilgan ishlar yo'q. Ovozli xabar yoki video yuborib ko'ring.";
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery();
      await safeEditStatus(ctx, ctx.chat.id, ctx.msg.message_id, emptyText);
    } else {
      await ctx.reply(emptyText, { parse_mode: "HTML" });
    }
    return;
  }

  const kb = new InlineKeyboard();
  const lines = jobs.slice(0, 7).map((j, idx) => {
    cacheSession(j.id, { text: j.text, segments: [] });
    kb.text(`📥 ${idx + 1}`, `dl:docx:${j.id}`);
    if ((idx + 1) % 4 === 0) kb.row();
    return `${idx + 1}. 🎙 Transkript · ${j.dateStr} · ${j.durStr}`;
  });

  const msg =
    `📁 <b>Mening ishlarim — oxirgi 7 kun</b>\n\n` +
    `${lines.join("\n")}\n\n` +
    "Faylni qayta olish uchun raqamni bosing.";

  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery();
    await safeEditStatus(ctx, ctx.chat.id, ctx.msg.message_id, msg, { reply_markup: kb });
  } else {
    await ctx.reply(msg, { parse_mode: "HTML", reply_markup: kb });
  }
}

bot.callbackQuery("my_works", showMyWorks);

// Balans, Ma'lumot, Narxlar, To'lov va Yordam (@Kotibaibot 1:1)
async function showBalanceInfo(ctx) {
  const user = await ensureUser(ctx.from);
  const adm = getAdminSettings();
  const bal = user.balance ?? adm.starterBalance ?? 6000;
  const mins = estimateRemainingMinutes(bal);
  const chars = Math.floor(bal / 8);
  const usedSec = Number(user.totalSecondsUsed || 0);
  const kb = new InlineKeyboard().text("To'lov qilish", "open_payment");

  await ctx.reply(
    `Balansingiz: <b>${bal.toLocaleString("uz-UZ")} so'm</b>\n` +
      `≈ ${mins} daqiqa matnga o'girish yoki ≈ ${chars.toLocaleString("uz-UZ")} belgi ovozlashtirish\n` +
      `Foydalanilgan vaqt: ${usedSec} soniya`,
    { parse_mode: "HTML", reply_markup: kb }
  );
}

bot.command("balance", showBalanceInfo);

async function showProfileInfo(ctx) {
  const user = await ensureUser(ctx.from);
  const bal = user.balance ?? 6000;
  const mins = estimateRemainingMinutes(bal);
  const chars = Math.floor(bal / 8);
  const usedSec = Number(user.totalSecondsUsed || 0);

  await ctx.reply(
    `Hisobingiz haqidagi ma'lumotlar quyidagicha:\n\n` +
      `Telegram ID: <code>${ctx.from.id}</code>\n` +
      `To'liq ismi: <b>${escapeHtml(user.name || "Foydalanuvchi")}</b>\n` +
      `Balans: <b>${bal.toLocaleString("uz-UZ")} so'm</b>\n` +
      `≈ ${mins} daqiqa matnga o'girish yoki ≈ ${chars.toLocaleString("uz-UZ")} belgi ovozlashtirish\n` +
      `Foydalanilgan vaqt: ${usedSec} soniya`,
    { parse_mode: "HTML" }
  );
}

bot.command("info", showProfileInfo);
bot.command("status", showProfileInfo);

async function showPricesInfo(ctx) {
  const rate = Number(getAdminSettings().pricePerMinute ?? 285);
  await ctx.reply(
    `📊 <b>Xizmatlar narxi:</b>\n\n` +
      `• Audio / videoni matnga o'girish: 1 daqiqa — <b>${rate.toLocaleString("uz-UZ")} so'm</b>\n` +
      `• Matnni ovozga aylantirish: 1 ta belgi — <b>8 so'm</b>\n` +
      `• Tarjima: 1 000 ta belgi — <b>120 so'm</b>\n` +
      `• Xulosa (konspekt): 1 daqiqa — <b>${rate.toLocaleString("uz-UZ")} so'm</b>\n` +
      `• Lotin ↔ Kirill: <b>Bepul</b>\n\n` +
      `<i>Faqat foydalanganingiz uchun yechiladi.</i>`,
    { parse_mode: "HTML" }
  );
}

async function openPaymentMenu(ctx) {
  await ctx.reply("Quyidagi to'lov tizimlaridan birini tanlang", {
    reply_markup: buildPaymentSystemsKeyboard(),
  });
}

bot.command("payment", openPaymentMenu);
bot.callbackQuery("open_payment", async (ctx) => {
  await ctx.answerCallbackQuery();
  await openPaymentMenu(ctx);
});

bot.callbackQuery("open_promo", async (ctx) => {
  await ctx.answerCallbackQuery();
  USER_MODE.set(ctx.chat.id, { type: "promocode" });
  await ctx.reply("Promokodni kiriting:");
});

async function showPaymentAmounts(ctx, providerLabel) {
  const kb = new InlineKeyboard()
    .text("20 000 so'm", "topup:20000")
    .text("50 000 so'm", "topup:50000")
    .row()
    .text("100 000 so'm", "topup:100000")
    .text("250 000 so'm", "topup:250000");

  await ctx.reply(`💳 <b>${escapeHtml(providerLabel)}</b> orqali to'ldirish summasini tanlang:`, {
    parse_mode: "HTML",
    reply_markup: kb,
  });
}

bot.callbackQuery(/^topup:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const amount = Number(ctx.match[1]);
  const adm = getAdminSettings();
  USER_MODE.set(ctx.chat.id, { type: "topup", amount });
  await ctx.reply(
    `💳 To'lov summasi: <b>${amount.toLocaleString("uz-UZ")} so'm</b>\n\n` +
      (adm.paymentCardInfo
        ? `Rekvizit: <code>${escapeHtml(adm.paymentCardInfo)}</code>\n\n`
        : "") +
      "To'lovni amalga oshirgach, chek yoki izohni shu yerga yozib yuboring — tasdiqlanishi bilan balansingiz yangilanadi.",
    { parse_mode: "HTML" }
  );
});

async function showMySettings(ctx) {
  const user = await ensureUser(ctx.from);
  const langLabel = LANG_LABELS[user.sttLangDisplay || user.sttLang || "uz"] || "O'zbekcha";
  const voiceLabel =
    user.ttsVoice === "uz-UZ-MadinaNeural" ? "Madina (Ayol)" : "Sardor (Erkak)";
  const fmtLabel = user.sttFormat === "timecode" ? "Spiker va taymkod" : "Oddiy matn";

  const kb = new InlineKeyboard()
    .text(`Til: ${langLabel}`, "myset:lang")
    .text(`Format: ${fmtLabel}`, "myset:fmt")
    .row()
    .text(`Ovoz: ${voiceLabel}`, "myset:voice");

  await ctx.reply(
    `⚙️ <b>Mening sozlamalarim</b>\n\n` +
      `• Audio matnga: <b>${langLabel}</b>\n` +
      `• Matn ko'rinishi: <b>${fmtLabel}</b>\n` +
      `• Ovozlashtirish ovozi: <b>${voiceLabel}</b>`,
    { parse_mode: "HTML", reply_markup: kb }
  );
}

bot.command(["mysettings", "lang", "settings"], showMySettings);

bot.callbackQuery("myset:lang", async (ctx) => {
  await ctx.answerCallbackQuery();
  await startSttFlow(ctx);
});
bot.callbackQuery("myset:fmt", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await ensureUser(ctx.from);
  const nextFmt = user.sttFormat === "timecode" ? "plain" : "timecode";
  await updateUser(ctx.from.id, { sttFormat: nextFmt });
  await ctx.deleteMessage().catch(() => {});
  await showMySettings(ctx);
});
bot.callbackQuery("myset:voice", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await ensureUser(ctx.from);
  const nextVoice =
    user.ttsVoice === "uz-UZ-MadinaNeural" ? "uz-UZ-SardorNeural" : "uz-UZ-MadinaNeural";
  await updateUser(ctx.from.id, { ttsVoice: nextVoice });
  await ctx.deleteMessage().catch(() => {});
  await showMySettings(ctx);
});

async function showSupportHelp(ctx) {
  const adm = getAdminSettings();
  const support = (adm.supportHandle || "Aliyevv_0")
    .trim()
    .replace(/^https?:\/\/t\.me\//i, "")
    .replace(/^@/, "")
    .replace(/\/+$/, "") || "Aliyevv_0";
  const supportUrl = `https://t.me/${support}`;
  const kb = new InlineKeyboard().url("🆘 Yordamga yozish", supportUrl);

  await ctx.reply(
    "Savol yoki muammo bo'lsa, qo'llab-quvvatlash xizmatimizga murojaat qiling.\n" +
      `Aloqa: ${supportUrl}`,
    { parse_mode: "HTML", reply_markup: kb }
  );
}

bot.command(["help", "support"], showSupportHelp);

// Maxsus lug'at buyrug'i (so'ralganda ishlaydi, /start da ortiqcha ko'rinmaydi)
bot.command("lugat", async (ctx) => {
  const arg = (ctx.match || "").trim();
  if (!arg) {
    const words = await getCustomVocab();
    await ctx.reply(
      `📚 <b>Maxsus lug'at:</b>\n<code>${escapeHtml(words.join(", ") || "Bo'sh")}</code>\n\nQo'shish: <code>/lugat Atama1, Atama2</code>`,
      { parse_mode: "HTML" }
    );
    return;
  }
  if (arg.toLowerCase() === "clear") {
    await clearCustomVocab();
    await ctx.reply("🗑 Lug'at tozalandi.");
    return;
  }
  const updated = await addCustomVocabWords(arg);
  await ctx.reply(`✅ Saqlandi: <code>${escapeHtml(updated.join(", "))}</code>`, {
    parse_mode: "HTML",
  });
});

// ======================================================
// 2. OVOZLI XABAR, AUDIO VA VIDEOLARNI O'QISH (@Kotibaibot 1:1 NATIJA KO'RINISHI)
// ======================================================
function formatTimecodedSegments(segments, fallbackText) {
  if (!Array.isArray(segments) || !segments.length) return fallbackText;
  return segments
    .filter((s) => (s.text || "").trim())
    .map((s) => `[${formatDurationShort(s.start)}] ${s.text.trim()}`)
    .join("\n");
}

async function processMediaMessage(ctx, { fileId, origFilename, fileSize = 0, durationSec = 0, isDirectVoice = false }) {
  const user = await ensureUser(ctx.from);
  const requiredMediaCost = durationSec > 0 ? calculateFairCost(durationSec) : 0;
  if (!(await requireActiveBalance(ctx, requiredMediaCost))) return;
  const activeMode = USER_MODE.get(ctx.chat.id);
  if (activeMode && ["subtitle", "dubbing", "summary", "translate"].includes(activeMode.type)) {
    USER_MODE.delete(ctx.chat.id);
  }

  const TWENTY_MB = 20 * 1024 * 1024;
  const TWO_GB = 2000 * 1024 * 1024;

  if (fileSize > TWO_GB) {
    await ctx.reply("⚠️ Fayl hajmi 2 GB dan katta.", {
      reply_parameters: { message_id: ctx.msg.message_id },
    });
    return;
  }

  const isLargeFile = fileSize > TWENTY_MB;
  if (isLargeFile && !config.localBotApiUrl && !isMtprotoConfigured()) {
    await ctx.reply("⚠️ Fayl hajmi 20 MB dan katta.", {
      reply_parameters: { message_id: ctx.msg.message_id },
    });
    return;
  }

  const jobId = crypto.randomBytes(5).toString("hex");
  const jobDir = path.join(config.tempDir, jobId);
  await fs.mkdir(jobDir, { recursive: true });

  const statusMsg = await ctx.reply("⏳ <i>Audio matnga o'girilmoqda...</i>", {
    parse_mode: "HTML",
    reply_parameters: { message_id: ctx.msg.message_id },
  });

  await mediaQueue.enqueue(async () => {
    try {
      let rawMediaPath = "";

      if (isLargeFile && !config.localBotApiUrl) {
        const ext = path.extname(origFilename).toLowerCase() || ".mp4";
        rawMediaPath = path.join(jobDir, `input${ext}`);
        await downloadLargeMediaMtproto({
          chatId: ctx.chat.id,
          messageId: ctx.msg.message_id,
          destPath: rawMediaPath,
          expectedSize: fileSize,
          onProgress: ({ percent, downloadedMb, totalMb }) => {
            safeEditStatus(
              ctx,
              ctx.chat.id,
              statusMsg.message_id,
              `📥 <i>Yuklab olinmoqda: ${percent}% (${downloadedMb} / ${totalMb} MB)</i>`
            );
          },
        });
      } else {
        const tgFile = await ctx.api.getFile(fileId);
        if (!tgFile.file_path) throw new Error("Faylni yuklab bo'lmadi");
        let detectedExt =
          path.extname(tgFile.file_path).toLowerCase() ||
          path.extname(origFilename).toLowerCase() ||
          (isDirectVoice ? ".ogg" : ".mp3");
        if (detectedExt === ".oga") detectedExt = ".ogg";

        rawMediaPath = path.join(jobDir, `input${detectedExt}`);
        await downloadStandardTelegramFile(tgFile.file_path, rawMediaPath);
      }

      const targetCleanBase = path.join(jobDir, "clean_audio.mp3");
      const cleanAudioPath = await extractCleanAudio(rawMediaPath, targetCleanBase, {
        isDirectVoice,
        durationSec,
      });

      if (cleanAudioPath !== rawMediaPath) {
        await fs.rm(rawMediaPath, { force: true }).catch(() => {});
      }

      const sttLang =
        activeMode?.type === "dubbing" || activeMode?.type === "translate"
          ? "auto"
          : user.sttLang || "uz";

      const result = await transcribeAudioFile(
        cleanAudioPath,
        ({ current, total }) => {
          const pct = Math.round((current / total) * 100);
          safeEditStatus(
            ctx,
            ctx.chat.id,
            statusMsg.message_id,
            `⏳ <i>Matnga o'girilmoqda: ${pct}% (${current}/${total})</i>`
          );
        },
        null,
        {
          language: sttLang,
          knownDurationSec: durationSec,
        }
      );

      const plainText = result.polishedText.trim();
      const displayText =
        user.sttFormat === "timecode" && result.segments?.length
          ? formatTimecodedSegments(result.segments, plainText)
          : plainText;

      const cost = calculateFairCost(durationSec);
      const wallet = await chargeUser(ctx.from.id, cost, "Transkript", durationSec || 15);
      if (cost > 0) {
        await recordCustomerBilledUzs(cost).catch(() => {});
      }
      const minsLeft = estimateRemainingMinutes(wallet.balance);

      cacheSession(jobId, {
        text: plainText,
        rawText: result.rawText,
        segments: result.segments,
        durationSec,
      });

      await recordUserJob(ctx.from.id, {
        id: jobId,
        dateStr: formatShortDate(),
        durStr: formatDurationShort(durationSec || 12),
        text: plainText.slice(0, 25000),
      });

      const kb = buildCleanResultKeyboard(jobId);
      const isPrivate = ctx.chat.type === "private";
      const billingLine =
        isPrivate && cost > 0
          ? `\n\n<i>−${cost.toLocaleString("uz-UZ")} so‘m · qoldi ${wallet.balance.toLocaleString("uz-UZ")} so‘m (≈ ${minsLeft} daq)</i>`
          : "";

      if (displayText.length <= 3750) {
        await safeEditStatus(
          ctx,
          ctx.chat.id,
          statusMsg.message_id,
          `${escapeHtml(displayText)}${billingLine}`,
          { reply_markup: kb }
        );
      } else {
        // @Kotibaibot kabi uzun transkriptlarni toza Transkript_YYYY-MM-DD_HH-mm.docx hujjati sifatida yuborish:
        const docFilename = `Transkript_${makeTimestampSlug()}.docx`;
        const docxPath = path.join(jobDir, docFilename);
        await exportToDocx(plainText, docxPath, `${config.aiBrandName} — Transkript`);

        await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
        const botHandle = ctx.me?.username ? `@${ctx.me.username}` : config.aiBrandName;
        const caption =
          `Tayyor — ${botHandle}` +
          (isPrivate && cost > 0
            ? `\n−${cost.toLocaleString("uz-UZ")} so‘m · qoldi ${wallet.balance.toLocaleString("uz-UZ")} so‘m (≈ ${minsLeft} daq)`
            : "");

        await ctx.replyWithDocument(new InputFile(docxPath, docFilename), {
          caption,
          reply_markup: kb,
          reply_parameters: { message_id: ctx.msg.message_id },
        });
      }

      // Maxsus faol rejimlar (Subtitr / Tarjima / Xulosa / Dublyaj):
      if (activeMode?.type === "subtitle") {
        const srtName = `Subtitr_${makeTimestampSlug()}.srt`;
        const srtPath = path.join(jobDir, srtName);
        await exportToSrt(result.segments, plainText, srtPath);
        await ctx.replyWithDocument(new InputFile(srtPath, srtName));
      } else if (activeMode?.type === "translate") {
        const tInfo = TRANSLATE_TARGETS[activeMode.target || "uz-en"] || TRANSLATE_TARGETS["uz-en"];
        const trText = await generateAiText(
          `Quyidagi matnni ${tInfo.promptLang} tiliga to'liq, aniq va tabiiy tarjima qil. Faqat tarjima matnini chiqar:\n\n${plainText}`
        );
        const trJobId = crypto.randomBytes(5).toString("hex");
        cacheSession(trJobId, { text: trText, ttsVoice: tInfo.ttsVoice });
        const trKb = new InlineKeyboard().text("🔊 Ovozlashtirish", `tts:voice:${trJobId}`);
        await ctx.reply(escapeHtml(trText.slice(0, 3950)), {
          parse_mode: "HTML",
          reply_markup: trKb,
        });
      } else if (activeMode?.type === "summary") {
        const outLang = activeMode.lang || "O'zbekcha";
        const sumText = await generateAiText(
          `Quyidagi matndan eng asosiy fikrlar, faktlar va qarorlarni ${outLang} tilida qisqa va tushunarli punktlarda chiqarib ber:\n\n${plainText}`
        );
        await ctx.reply(escapeHtml(sumText.slice(0, 3950)), { parse_mode: "HTML" });
      } else if (activeMode?.type === "dubbing") {
        const tInfo = TRANSLATE_TARGETS[activeMode.target || "uz"] || TRANSLATE_TARGETS.uz;
        const dubbedScript = await generateAiText(
          `Quyidagi matnni ${tInfo.promptLang} tiliga jonli nutq uslubida o'gir. Faqat matnni chiqar:\n\n${plainText}`
        );
        const voicePath = await synthesizeVoiceNote(dubbedScript, tInfo.ttsVoice, jobDir);
        await ctx.replyWithVoice(new InputFile(voicePath, "Dublyaj.ogg"));
      }
    } catch (err) {
      console.error("[Media xatosi]:", err);
      await safeEditStatus(
        ctx,
        ctx.chat.id,
        statusMsg.message_id,
        `⚠️ ${escapeHtml(sanitizePublicError(err))}`
      );
    } finally {
      await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}

// Guruh va shaxsiy chatda /matn reply buyrug'i:
bot.command(["matn", "transcribe"], async (ctx) => {
  if (ctx.chat.type !== "private" && !getAdminSettings().groupsEnabled) return;
  const rep = ctx.msg.reply_to_message;
  if (!rep) {
    await ctx.reply("Audio yoki videoga reply qilib /matn deb yozing.");
    return;
  }
  if (rep.voice) {
    await processMediaMessage(ctx, {
      fileId: rep.voice.file_id,
      origFilename: "voice.ogg",
      fileSize: rep.voice.file_size || 0,
      durationSec: rep.voice.duration || 0,
      isDirectVoice: true,
    });
  } else if (rep.audio) {
    await processMediaMessage(ctx, {
      fileId: rep.audio.file_id,
      origFilename: rep.audio.file_name || "audio.mp3",
      fileSize: rep.audio.file_size || 0,
      durationSec: rep.audio.duration || 0,
      isDirectVoice: false,
    });
  } else if (rep.video) {
    await processMediaMessage(ctx, {
      fileId: rep.video.file_id,
      origFilename: rep.video.file_name || "video.mp4",
      fileSize: rep.video.file_size || 0,
      durationSec: rep.video.duration || 0,
      isDirectVoice: false,
    });
  } else if (rep.video_note) {
    await processMediaMessage(ctx, {
      fileId: rep.video_note.file_id,
      origFilename: "video_note.mp4",
      fileSize: rep.video_note.file_size || 0,
      durationSec: rep.video_note.duration || 0,
      isDirectVoice: false,
    });
  } else if (rep.document) {
    await processMediaMessage(ctx, {
      fileId: rep.document.file_id,
      origFilename: rep.document.file_name || "media.mp4",
      fileSize: rep.document.file_size || 0,
      durationSec: 0,
      isDirectVoice: false,
    });
  }
});

bot.on("message:voice", async (ctx) => {
  if (ctx.chat.type !== "private") {
    const adm = getAdminSettings();
    if (!adm.groupsEnabled || !adm.groupAutoVoice) return;
  }
  await processMediaMessage(ctx, {
    fileId: ctx.msg.voice.file_id,
    origFilename: "voice.ogg",
    fileSize: ctx.msg.voice.file_size || 0,
    durationSec: ctx.msg.voice.duration || 0,
    isDirectVoice: true,
  });
});

bot.on("message:audio", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  await processMediaMessage(ctx, {
    fileId: ctx.msg.audio.file_id,
    origFilename: ctx.msg.audio.file_name || "audio.mp3",
    fileSize: ctx.msg.audio.file_size || 0,
    durationSec: ctx.msg.audio.duration || 0,
    isDirectVoice: false,
  });
});

bot.on("message:video", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  await processMediaMessage(ctx, {
    fileId: ctx.msg.video.file_id,
    origFilename: ctx.msg.video.file_name || "video.mp4",
    fileSize: ctx.msg.video.file_size || 0,
    durationSec: ctx.msg.video.duration || 0,
    isDirectVoice: false,
  });
});

bot.on("message:video_note", async (ctx) => {
  if (ctx.chat.type !== "private") {
    const adm = getAdminSettings();
    if (!adm.groupsEnabled || !adm.groupAutoVoice) return;
  }
  await processMediaMessage(ctx, {
    fileId: ctx.msg.video_note.file_id,
    origFilename: "video_note.mp4",
    fileSize: ctx.msg.video_note.file_size || 0,
    durationSec: ctx.msg.video_note.duration || 0,
    isDirectVoice: false,
  });
});

bot.on("message:document", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  const fname = ctx.msg.document.file_name || "";
  const ext = path.extname(fname).toLowerCase();
  const mime = (ctx.msg.document.mime_type || "").toLowerCase();

  // Agar foydalanuvchi TTS rejimida .txt yoki .srt fayl yuborgan bo'lsa:
  if (USER_MODE.get(ctx.chat.id)?.type === "tts" && (ext === ".txt" || ext === ".srt")) {
    if (!(await requireActiveBalance(ctx))) return;
    const tgFile = await ctx.api.getFile(ctx.msg.document.file_id);
    const tmpTxt = path.join(config.tempDir, `doc_${Date.now()}.txt`);
    try {
      await downloadStandardTelegramFile(tgFile.file_path, tmpTxt);
      const content = (await fs.readFile(tmpTxt, "utf-8")).trim();
      const ttsCost = calculateTtsCost(content);
      if (!(await requireActiveBalance(ctx, ttsCost))) return;
      const user = await ensureUser(ctx.from);
      const mode = USER_MODE.get(ctx.chat.id);
      const jobDir = path.join(config.tempDir, `tts_doc_${Date.now()}`);
      await fs.mkdir(jobDir, { recursive: true });
      const waitMsg = await ctx.reply("⏳ <i>Ovoz tayyorlanmoqda...</i>", { parse_mode: "HTML" });
      try {
        const voicePath = await synthesizeVoiceNote(
          content,
          mode?.voice || user.ttsVoice || "uz-UZ-SardorNeural",
          jobDir,
          mode?.ratePct || 0
        );
        if (ttsCost > 0) {
          await chargeUser(ctx.from.id, ttsCost, "TTS hujjat", 0);
          await recordCustomerBilledUzs(ttsCost).catch(() => {});
        }
        await ctx.replyWithVoice(new InputFile(voicePath, "Ovoz.ogg"));
        await ctx.api.deleteMessage(ctx.chat.id, waitMsg.message_id).catch(() => {});
      } finally {
        await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
      }
    } finally {
      await fs.rm(tmpTxt, { force: true }).catch(() => {});
    }
    return;
  }

  if (
    SUPPORTED_MEDIA_EXTS.has(ext) ||
    mime.startsWith("audio/") ||
    mime.startsWith("video/") ||
    mime === "application/ogg"
  ) {
    await processMediaMessage(ctx, {
      fileId: ctx.msg.document.file_id,
      origFilename: fname || (mime.includes("ogg") ? "voice.ogg" : "media.mp4"),
      fileSize: ctx.msg.document.file_size || 0,
      durationSec: 0,
      isDirectVoice: mime.includes("ogg") || ext === ".ogg" || ext === ".oga" || ext === ".opus",
    });
  } else {
    await ctx.reply("Audio yoki video fayl yuboring.");
  }
});

// ======================================================
// 3. NATIJA OSTIDAGI 2x2 TUGMALAR: XULOSA, TARJIMA, AI'DAN SO'RASH, FORMAT
// ======================================================
bot.callbackQuery(/^format:menu:([a-z0-9]+)$/, async (ctx) => {
  const [, jobId] = ctx.match;
  if (!SESSION_CACHE.has(jobId)) {
    await ctx.answerCallbackQuery({ text: "Matn xotiradan o'chgan.", show_alert: true });
    return;
  }
  await ctx.answerCallbackQuery();
  const kb = new InlineKeyboard()
    .text("📄 Word (.docx)", `dl:docx:${jobId}`)
    .text("📝 TXT", `dl:txt:${jobId}`)
    .row()
    .text("🎬 Subtitr (.srt)", `dl:srt:${jobId}`)
    .text("🔤 Lotin ↔ Kirill", `dl:cyr:${jobId}`)
    .row()
    .text("🔊 Ovozlashtirish", `tts:voice:${jobId}`)
    .text("⬅️ Ortga", `format:back:${jobId}`);

  await ctx.editMessageReplyMarkup({ reply_markup: kb }).catch(async () => {
    await ctx.reply("Formatni tanlang:", { reply_markup: kb });
  });
});

bot.callbackQuery(/^format:back:([a-z0-9]+)$/, async (ctx) => {
  const [, jobId] = ctx.match;
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup({ reply_markup: buildCleanResultKeyboard(jobId) }).catch(() => {});
});

bot.callbackQuery(/^dl:(docx|txt|srt|cyr):([a-z0-9]+)$/, async (ctx) => {
  const [, action, jobId] = ctx.match;
  const data = SESSION_CACHE.get(jobId);
  if (!data) {
    await ctx.answerCallbackQuery({ text: "Matn xotiradan o'chgan.", show_alert: true });
    return;
  }

  const exportDir = path.join(config.tempDir, `exp_${jobId}_${Date.now()}`);
  await fs.mkdir(exportDir, { recursive: true });
  const slug = makeTimestampSlug();

  try {
    if (action === "docx") {
      await ctx.answerCallbackQuery();
      const fname = `Transkript_${slug}.docx`;
      const out = path.join(exportDir, fname);
      await exportToDocx(data.text, out, `${config.aiBrandName} — Transkript`);
      await ctx.replyWithDocument(new InputFile(out, fname));
    } else if (action === "txt") {
      await ctx.answerCallbackQuery();
      const fname = `Transkript_${slug}.txt`;
      const out = path.join(exportDir, fname);
      await exportToTxt(data.text, out);
      await ctx.replyWithDocument(new InputFile(out, fname));
    } else if (action === "srt") {
      await ctx.answerCallbackQuery();
      const fname = `Subtitr_${slug}.srt`;
      const out = path.join(exportDir, fname);
      await exportToSrt(data.segments, data.text, out);
      await ctx.replyWithDocument(new InputFile(out, fname));
    } else if (action === "cyr") {
      if (!(await requireActiveBalance(ctx))) return;
      await ctx.answerCallbackQuery();
      const hasCyr = /[А-Яа-яЁёЎўҚқҒғҲҳ]/.test(data.text);
      const converted = hasCyr ? cyrillicToLatin(data.text) : latinToCyrillic(data.text);
      if (converted.length <= 3950) {
        await ctx.reply(escapeHtml(converted), { parse_mode: "HTML" });
      } else {
        const fname = `Transkript_${hasCyr ? "Lotin" : "Kirill"}_${slug}.docx`;
        const out = path.join(exportDir, fname);
        await exportToDocx(converted, out, config.aiBrandName);
        await ctx.replyWithDocument(new InputFile(out, fname));
      }
    }
  } finally {
    await fs.rm(exportDir, { recursive: true, force: true }).catch(() => {});
  }
});

bot.callbackQuery(/^ai:(summary|translate|ask):([a-z0-9]+)$/, async (ctx) => {
  if (!(await requireActiveBalance(ctx))) return;
  const [, action, jobId] = ctx.match;
  const data = SESSION_CACHE.get(jobId);
  if (!data) {
    await ctx.answerCallbackQuery({ text: "Matn xotiradan o'chgan.", show_alert: true });
    return;
  }

  if (action === "ask") {
    USER_MODE.set(ctx.chat.id, { type: "ask", jobId });
    await ctx.answerCallbackQuery();
    await ctx.reply("Matn bo'yicha savolingizni yozing:", {
      reply_parameters: { message_id: ctx.msg.message_id },
    });
    return;
  }

  if (action === "translate") {
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard()
      .text("O'zbek → English", `ai:tr:${jobId}:en`)
      .text("O'zbek → Русский", `ai:tr:${jobId}:ru`)
      .row()
      .text("O'zbek → Türkçe", `ai:tr:${jobId}:tr`)
      .text("→ O'zbekcha", `ai:tr:${jobId}:uz`);
    await ctx.reply("Qaysi tilga tarjima qilamiz?", { reply_markup: kb });
    return;
  }

  await ctx.answerCallbackQuery();
  const kb = new InlineKeyboard()
    .text("Jamoa yig'ilishi", `ai:sum:${jobId}:team`)
    .text("Mijoz bilan uchrashuv", `ai:sum:${jobId}:client`)
    .row()
    .text("Video / Podkast", `ai:sum:${jobId}:brief`)
    .text("To'liq tahlil", `ai:sum:${jobId}:full`);
  await ctx.reply("Xulosani qaysi formatda tayyorlaymiz?", { reply_markup: kb });
});

bot.callbackQuery(/^ai:tr:([a-z0-9]+):(en|ru|tr|uz)$/, async (ctx) => {
  const [, jobId, target] = ctx.match;
  const data = SESSION_CACHE.get(jobId);
  if (!data) {
    await ctx.answerCallbackQuery({ text: "Matn xotiradan o'chgan.", show_alert: true });
    return;
  }

  const trCost = calculateTranslateCost(data.text);
  if (!(await requireActiveBalance(ctx, trCost))) return;

  const tInfo = TRANSLATE_TARGETS[target] || TRANSLATE_TARGETS.en;
  await ctx.answerCallbackQuery();
  const waitMsg = await ctx.reply("⏳ <i>Tarjima qilinmoqda...</i>", { parse_mode: "HTML" });

  try {
    const translated = await generateAiText(
      `Quyidagi matnni ${tInfo.promptLang} tiliga to'liq va tabiiy tarjima qil. Faqat tarjima matnini chiqar:\n\n${data.text.slice(0, 14000)}`
    );
    if (trCost > 0) {
      await chargeUser(ctx.from.id, trCost, "Tarjima", 0);
      await recordCustomerBilledUzs(trCost).catch(() => {});
    }
    const trJobId = crypto.randomBytes(5).toString("hex");
    cacheSession(trJobId, { text: translated, ttsVoice: tInfo.ttsVoice });
    const trKb = new InlineKeyboard()
      .text("🔊 Ovozlashtirish", `tts:voice:${trJobId}`)
      .text("📄 Word", `dl:docx:${trJobId}`);

    await safeEditStatus(ctx, ctx.chat.id, waitMsg.message_id, escapeHtml(translated.slice(0, 3900)), {
      reply_markup: trKb,
    });
  } catch (err) {
    await safeEditStatus(ctx, ctx.chat.id, waitMsg.message_id, `⚠️ ${escapeHtml(sanitizePublicError(err))}`);
  }
});

bot.callbackQuery(/^ai:sum:([a-z0-9]+):(team|client|brief|full)$/, async (ctx) => {
  const [, jobId, format] = ctx.match;
  const data = SESSION_CACHE.get(jobId);
  if (!data) {
    await ctx.answerCallbackQuery({ text: "Matn xotiradan o'chgan.", show_alert: true });
    return;
  }

  const sumCost = calculateAiMiniCost();
  if (!(await requireActiveBalance(ctx, sumCost))) return;

  await ctx.answerCallbackQuery();
  const waitMsg = await ctx.reply("⏳ <i>Xulosa tayyorlanmoqda...</i>", { parse_mode: "HTML" });
  const formatPrompt =
    format === "team"
      ? "Jamoa yig'ilishi formatida (o'zbek tilida): muhokama qilingan masalalar, qarorlar, mas'ullar va keyingi qadamlar."
      : format === "client"
      ? "Mijoz bilan uchrashuv formatida (o'zbek tilida): mijoz ehtiyoji, takliflar, kelishuvlar va keyingi vazifalar."
      : format === "brief"
      ? "Qisqa mazmun formatida (o'zbek tilida): 5–8 ta asosiy fikrni tushunarli punktlarda yoz."
      : "To'liq tahlil formatida (o'zbek tilida): mavzu, muhim raqamlar va faktlar, qarorlar hamda vazifalar.";

  try {
    const summary = await generateAiText(
      `${formatPrompt}\nFaqat matnda bor faktlarga tayan:\n\n${data.text.slice(0, 15000)}`
    );
    if (sumCost > 0) {
      await chargeUser(ctx.from.id, sumCost, "Xulosa", 0);
      await recordCustomerBilledUzs(sumCost).catch(() => {});
    }
    await safeEditStatus(ctx, ctx.chat.id, waitMsg.message_id, escapeHtml(summary.slice(0, 3950)));
  } catch (err) {
    await safeEditStatus(ctx, ctx.chat.id, waitMsg.message_id, `⚠️ ${escapeHtml(sanitizePublicError(err))}`);
  }
});

bot.callbackQuery(/^tts:voice:([a-z0-9]+)$/, async (ctx) => {
  const [, jobId] = ctx.match;
  const data = SESSION_CACHE.get(jobId);
  if (!data) {
    await ctx.answerCallbackQuery({ text: "Matn xotiradan o'chgan.", show_alert: true });
    return;
  }

  const ttsCost = calculateTtsCost(data.text);
  if (!(await requireActiveBalance(ctx, ttsCost))) return;

  const user = await ensureUser(ctx.from);
  const chosenVoice = data.ttsVoice || user.ttsVoice || "uz-UZ-SardorNeural";
  await ctx.answerCallbackQuery();
  const waitMsg = await ctx.reply("⏳ <i>Ovoz tayyorlanmoqda...</i>", { parse_mode: "HTML" });
  const jobDir = path.join(config.tempDir, `tts_${jobId}_${Date.now()}`);
  await fs.mkdir(jobDir, { recursive: true });
  try {
    const voicePath = await synthesizeVoiceNote(data.text, chosenVoice, jobDir);
    if (ttsCost > 0) {
      await chargeUser(ctx.from.id, ttsCost, "TTS ovozlashtirish", 0);
      await recordCustomerBilledUzs(ttsCost).catch(() => {});
    }
    await ctx.replyWithVoice(new InputFile(voicePath, `${getBrandFilePrefix()}_Ovoz.ogg`));
    await ctx.api.deleteMessage(ctx.chat.id, waitMsg.message_id).catch(() => {});
  } catch (err) {
    await safeEditStatus(ctx, ctx.chat.id, waitMsg.message_id, `⚠️ ${escapeHtml(sanitizePublicError(err))}`);
  } finally {
    await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ======================================================
// 4. REPLY KEYBOARD MENYULARI VA MATN QABUL QILISH (@Kotibaibot 1:1)
// ======================================================
bot.on("message:text", async (ctx, next) => {
  if (ctx.chat.type !== "private") return next();
  const text = (ctx.msg.text || "").trim();
  if (!text || text.startsWith("/")) return next();

  const user = await ensureUser(ctx.from);

  // --- AVTOMATIK BOSQICHMA-BOSQICH RO'YXATDAN O'TISH ---
  if (text === "⏭ Asosiy menyuni ochish") {
    USER_MODE.delete(ctx.chat.id);
    await ctx.reply(
      `✅ <b>${escapeHtml(config.aiBrandName)} Bot</b> menyusi ochildi! Istalgan xizmatni tanlang yoki ovoz/video yuboring 👇`,
      { parse_mode: "HTML", reply_markup: getUserMainKeyboard(user) }
    );
    return;
  }
  const activeMode = USER_MODE.get(ctx.chat.id);
  if (activeMode?.type === "reg_phone") {
    const cleanPhone = text.replace(/[^\d+]/g, "");
    if (cleanPhone.length >= 9) {
      const tgName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ").trim();
      await registerUser(ctx.from.id, {
        phone: cleanPhone,
        username: ctx.from.username || "",
      });
      await promptRegistrationStepName(ctx, tgName);
    } else {
      await ctx.reply(
        "📱 Iltimos, pastdagi <b>«Telefon raqamini yuborish»</b> tugmasini bosing yoki raqamingizni <code>+998901234567</code> ko'rinishida yuboring.",
        { parse_mode: "HTML", reply_markup: buildPhoneStepKeyboard() }
      );
    }
    return;
  }
  if (activeMode?.type === "reg_name") {
    if (text.length < 2) {
      await ctx.reply("⚠️ Iltimos, ism va familiyangizni to'liqroq yozing:");
      return;
    }
    await completeRegistration(ctx, text);
    return;
  }

  // --- MENYU NAVIGATSIYASI (Faqat yangi menyu) ---
  if (text === "🆕 Yangi menyu" || text === "↩️ Eski menyuga qaytish") {
    USER_MODE.delete(ctx.chat.id);
    await ctx.reply("Asosiy menyu", { reply_markup: buildNewMainKeyboard() });
    return;
  }
  if (text === "Asosiy menyu" || text === "← Asosiy menyu" || text === "Ortga qaytish") {
    USER_MODE.delete(ctx.chat.id);
    await ctx.reply("Asosiy menyu", { reply_markup: getUserMainKeyboard(user) });
    return;
  }

  if (text === "Ovozni matnga 🔄" || text === "🎙 Audio va video → matn") {
    await startSttFlow(ctx);
    return;
  }
  if (text === "Matnni ovozga 🔄" || text === "Matnni ovozlashtirish") {
    await startTtsFlow(ctx);
    return;
  }
  if (text === "🎙 Dublyaj (beta)" || text === "Tayyor ovozlar bilan tarjima") {
    await startDubbingFlow(ctx);
    return;
  }
  if (text === "Uchrashuv AI (beta)" || text === "👥 Uchrashuvni yozib olish") {
    if (!(await requireActiveBalance(ctx))) return;
    await ctx.reply(
      "<b>Meeting AI</b>\n\n" +
        "Uchrashuv audio yoki video yozuvini yuboring — to'liq matn, muhokama xulosasi va vazifalar ro'yxatini tayyorlab beraman.",
      { parse_mode: "HTML" }
    );
    return;
  }
  if (text === "🎬 Subtitr" || text === "Subtitr qo'shish") {
    if (!(await requireActiveBalance(ctx))) return;
    USER_MODE.set(ctx.chat.id, { type: "subtitle" });
    await ctx.reply(
      "<b>Videoga subtitr</b>\n\nVideo yoki audio yuboring — nutqni tanib, tayyor vaqt kodli <code>.srt</code> subtitr faylini tayyorlab beraman.",
      { parse_mode: "HTML" }
    );
    return;
  }
  if (text === "Tarjima 🖋" || text === "Tarjima qilish") {
    await startTranslateFlow(ctx);
    return;
  }
  if (text === "Xulosa") {
    await startSummaryFlow(ctx);
    return;
  }
  if (text === "Lotin 🔄 Kiril" || text === "Lotin Kirill") {
    await startScriptFlow(ctx);
    return;
  }
  if (text === "📁 Mening ishlarim") {
    await showMyWorks(ctx);
    return;
  }
  if (text === "💳 To'lov" || text === "Balansni to'ldirish") {
    await openPaymentMenu(ctx);
    return;
  }
  if (text === "Payme" || text === "Click" || text === "UzCard" || text === "Humo") {
    await showPaymentAmounts(ctx, text);
    return;
  }
  if (text === "⚙️ Kabinet") {
    await ctx.reply("⚙️ Kabinet bo'limi", { reply_markup: buildCabinetKeyboard() });
    return;
  }
  if (text === "📝 Matn ▸") {
    if (!(await requireActiveBalance(ctx))) return;
    await ctx.reply(
      "📝 <b>Matn</b>\n\nTarjima · Ovozlashtirish · Xulosa · Lotin ↔ Kirill\n\nMatnni menyusiz ham yuborishingiz mumkin — bot o'zi taklif qiladi.",
      { parse_mode: "HTML", reply_markup: buildNewTextSubKeyboard() }
    );
    return;
  }
  if (text === "🎬 Video ▸") {
    if (!(await requireActiveBalance(ctx))) return;
    await ctx.reply(
      "🎬 <b>Video</b>\n\nSubtitr · Tayyor ovozlar bilan tarjima\n\nVideoni menyusiz ham yuborishingiz mumkin.",
      { parse_mode: "HTML", reply_markup: buildNewVideoSubKeyboard() }
    );
    return;
  }
  if (text === "💳 Balans ▸") {
    await showBalanceInfo(ctx);
    await ctx.reply("Bo'limni tanlang:", { reply_markup: buildNewBalanceSubKeyboard() });
    return;
  }
  if (text === "⚙️ Sozlamalar va yordam ▸") {
    await ctx.reply("⚙️ Sozlamalar va yordam", { reply_markup: buildNewSettingsSubKeyboard() });
    return;
  }
  if (text === "Ma'lumot") {
    await showProfileInfo(ctx);
    return;
  }
  if (text === "Balans") {
    await showBalanceInfo(ctx);
    return;
  }
  if (text === "Narxlar" || text === "Xizmatlar narxi") {
    await showPricesInfo(ctx);
    return;
  }
  if (text === "Mening sozlamalarim") {
    await showMySettings(ctx);
    return;
  }
  if (text === "Yordam" || text === "🆘 Yordam") {
    await showSupportHelp(ctx);
    return;
  }
  if (text === "Promokod" || text === "Promokod kiritish") {
    USER_MODE.set(ctx.chat.id, { type: "promocode" });
    await ctx.reply("Promokodni kiriting:");
    return;
  }

  // --- FAOL INTERAKTIV REJIMLAR ---
  const mode = USER_MODE.get(ctx.chat.id);
  if (!mode) {
    if (!(await requireActiveBalance(ctx))) return;
    const quickId = crypto.randomBytes(5).toString("hex");
    cacheSession(quickId, { text, segments: [] });
    const kb = new InlineKeyboard()
      .text("🔊 Ovozlashtirish", `tts:voice:${quickId}`)
      .text("🌐 Tarjima qilish", `ai:translate:${quickId}`)
      .row()
      .text("🔤 Lotin ↔ Kirill", `dl:cyr:${quickId}`)
      .text("📋 Xulosa", `ai:summary:${quickId}`);

    await ctx.reply("Matn bilan qaysi amalni bajaramiz?", {
      reply_markup: kb,
      reply_parameters: { message_id: ctx.msg.message_id },
    });
    return;
  }

  if (mode.type === "promocode") {
    USER_MODE.delete(ctx.chat.id);
    const code = text.toUpperCase();
    const promos = getAdminSettings().promoCodes || {};
    const usedList = Array.isArray(user.usedPromos) ? user.usedPromos : [];

    if (!promos[code]) {
      await ctx.reply("⚠️ Bunday promokod topilmadi yoki muddati tugagan.");
      return;
    }
    if (usedList.includes(code)) {
      await ctx.reply("⚠️ Siz ushbu promokoddan allaqachon foydalangansiz.");
      return;
    }
    const bonusAmt = Number(promos[code]) || 0;
    const updated = await addUserBalance(ctx.from.id, bonusAmt, `Promokod: ${code}`);
    await updateUser(ctx.from.id, { usedPromos: [...usedList, code] });
    await ctx.reply(
      `🎉 Promokod faollashtirildi! +<b>${bonusAmt.toLocaleString("uz-UZ")} so'm</b>\n` +
        `Balansingiz: <b>${(updated.balance ?? 0).toLocaleString("uz-UZ")} so'm</b>`,
      { parse_mode: "HTML" }
    );
    return;
  }

  if (mode.type === "tts") {
    const ttsCost = calculateTtsCost(text);
    if (!(await requireActiveBalance(ctx, ttsCost))) return;
    const waitMsg = await ctx.reply("⏳ <i>Ovoz tayyorlanmoqda...</i>", { parse_mode: "HTML" });
    const jobDir = path.join(config.tempDir, `tts_${ctx.chat.id}_${Date.now()}`);
    await fs.mkdir(jobDir, { recursive: true });
    try {
      const voicePath = await synthesizeVoiceNote(
        text,
        mode.voice || user.ttsVoice || "uz-UZ-SardorNeural",
        jobDir,
        mode.ratePct || 0
      );
      if (ttsCost > 0) {
        await chargeUser(ctx.from.id, ttsCost, "TTS ovozlashtirish", 0);
        await recordCustomerBilledUzs(ttsCost).catch(() => {});
      }
      await ctx.replyWithVoice(new InputFile(voicePath, `${getBrandFilePrefix()}_Ovoz.ogg`));
      await ctx.api.deleteMessage(ctx.chat.id, waitMsg.message_id).catch(() => {});
    } catch (err) {
      await safeEditStatus(ctx, ctx.chat.id, waitMsg.message_id, `⚠️ ${escapeHtml(sanitizePublicError(err))}`);
    } finally {
      await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }
    return;
  }

  if (mode.type === "script") {
    if (!(await requireActiveBalance(ctx))) return;
    let converted = "";
    if (mode.dir === "lat2cyr") converted = latinToCyrillic(text);
    else if (mode.dir === "cyr2lat") converted = cyrillicToLatin(text);
    else {
      const hasCyr = /[А-Яа-яЁёЎўҚқҒғҲҳ]/.test(text);
      converted = hasCyr ? cyrillicToLatin(text) : latinToCyrillic(text);
    }
    await ctx.reply(escapeHtml(converted.slice(0, 4000)), { parse_mode: "HTML" });
    return;
  }

  if (mode.type === "translate") {
    const trCost = calculateTranslateCost(text);
    if (!(await requireActiveBalance(ctx, trCost))) return;
    const tInfo = TRANSLATE_TARGETS[mode.target || "uz-en"] || TRANSLATE_TARGETS["uz-en"];
    const waitMsg = await ctx.reply("⏳ <i>Tarjima qilinmoqda...</i>", { parse_mode: "HTML" });
    try {
      const translated = await generateAiText(
        `Quyidagi matnni ${tInfo.promptLang} tiliga aniq va tabiiy tarjima qil. Faqat tarjima matnini chiqar:\n\n${text}`
      );
      if (trCost > 0) {
        await chargeUser(ctx.from.id, trCost, "Tarjima", 0);
        await recordCustomerBilledUzs(trCost).catch(() => {});
      }
      const trJobId = crypto.randomBytes(5).toString("hex");
      cacheSession(trJobId, { text: translated, ttsVoice: tInfo.ttsVoice });
      const trKb = new InlineKeyboard().text("🔊 Ovozlashtirish", `tts:voice:${trJobId}`);
      await safeEditStatus(ctx, ctx.chat.id, waitMsg.message_id, escapeHtml(translated.slice(0, 3950)), {
        reply_markup: trKb,
      });
    } catch (err) {
      await safeEditStatus(ctx, ctx.chat.id, waitMsg.message_id, `⚠️ ${escapeHtml(sanitizePublicError(err))}`);
    }
    return;
  }

  if (mode.type === "summary") {
    const sumCost = calculateAiMiniCost();
    if (!(await requireActiveBalance(ctx, sumCost))) return;
    USER_MODE.delete(ctx.chat.id);
    const outLang = mode.lang || "O'zbekcha";
    const waitMsg = await ctx.reply("⏳ <i>Xulosa tayyorlanmoqda...</i>", { parse_mode: "HTML" });
    try {
      const summary = await generateAiText(
        `Quyidagi matndan eng asosiy fikrlar va xulosalarni ${outLang} tilida 5–8 ta aniq punktda chiqarib ber:\n\n${text}`
      );
      if (sumCost > 0) {
        await chargeUser(ctx.from.id, sumCost, "Xulosa", 0);
        await recordCustomerBilledUzs(sumCost).catch(() => {});
      }
      await safeEditStatus(ctx, ctx.chat.id, waitMsg.message_id, escapeHtml(summary.slice(0, 3950)));
    } catch (err) {
      await safeEditStatus(ctx, ctx.chat.id, waitMsg.message_id, `⚠️ ${escapeHtml(sanitizePublicError(err))}`);
    }
    return;
  }

  if (mode.type === "topup") {
    USER_MODE.delete(ctx.chat.id);
    await updateUser(ctx.from.id, {
      pendingTopup: {
        amount: mode.amount,
        proof: text,
        status: "pending",
        createdAt: new Date().toISOString(),
      },
    });
    await ctx.reply(
      "✅ To'lov ma'lumotlari qabul qilindi. Tekshiruvdan so'ng balansingiz yangilanadi.",
      { reply_markup: getUserMainKeyboard(user) }
    );
    return;
  }

  if (mode.type === "ask" && mode.jobId) {
    const askCost = calculateAiMiniCost();
    if (!(await requireActiveBalance(ctx, askCost))) return;
    USER_MODE.delete(ctx.chat.id);
    const data = SESSION_CACHE.get(mode.jobId);
    if (!data) {
      await ctx.reply("Matn xotiradan o'chgan.");
      return;
    }
    const waitMsg = await ctx.reply("⏳ <i>Javob tayyorlanmoqda...</i>", { parse_mode: "HTML" });
    try {
      const answer = await generateAiText(
        `Quyidagi matn asosida savolga o'zbek tilida aniq javob ber:\n\nMatn:\n${data.text.slice(0, 14000)}\n\nSavol:\n${text}`
      );
      if (askCost > 0) {
        await chargeUser(ctx.from.id, askCost, "AI savol-javob", 0);
        await recordCustomerBilledUzs(askCost).catch(() => {});
      }
      await safeEditStatus(ctx, ctx.chat.id, waitMsg.message_id, escapeHtml(answer.slice(0, 3950)));
    } catch (err) {
      await safeEditStatus(ctx, ctx.chat.id, waitMsg.message_id, `⚠️ ${escapeHtml(sanitizePublicError(err))}`);
    }
    return;
  }

  return next();
});

bot.on("message:contact", async (ctx) => {
  const contact = ctx.msg.contact;
  if (!ctx.from || !contact) return;
  const tgName = [contact.first_name || ctx.from.first_name, contact.last_name || ctx.from.last_name]
    .filter(Boolean)
    .join(" ")
    .trim();
  const prevUser = await ensureUser(ctx.from);
  await registerUser(ctx.from.id, {
    name: prevUser?.name || tgName,
    phone: contact.phone_number,
    username: ctx.from.username || "",
  });

  if (!prevUser?.onboardingDone) {
    await promptRegistrationStepName(ctx, tgName);
    return;
  }

  const updated = await ensureUser(ctx.from);
  await ctx.reply("✅ Telefon raqamingiz yangilandi.", {
    reply_markup: getUserMainKeyboard(updated),
  });
});

bot.catch((err) => {
  console.error("Bot umumiy xatosi:", err.error);
});

async function startBot() {
  await bot.init();
  const me = bot.botInfo;

  // Rasmiy bot nomi va "Bu bot nimalar qila oladi?" tavsifi (/start bosishdan oldin ham ko'rinadi)
  const brandTitle = `${config.aiBrandName} Bot`;
  await bot.api.setMyName(brandTitle).catch(() => {});
  await bot.api
    .setMyShortDescription(
      `${config.aiBrandName} — audio va videoni matnga o'girish, ovozlashtirish, tarjima, xulosa va dublyaj boti.`
    )
    .catch(() => {});
  await bot.api
    .setMyDescription(
      `👋 ${brandTitle}ga xush kelibsiz!\n\n` +
        `Bu bot quyidagi ishlarni bajaradi:\n` +
        `🎙 Ovozli xabar, audio va videoni (2 GB gacha) matnga aylantiradi\n` +
        `🗣 O'zbekcha shevalar, rus va ingliz tillarini aniq tushunadi\n` +
        `🔊 Matnni tabiiy ovozga (TTS) o'giradi\n` +
        `🌐 Tillararo tez tarjima qiladi\n` +
        `📄 Matndan xulosa chiqaradi va savollarga javob beradi\n` +
        `🔤 Lotin ↔ Kirill o'giradi\n` +
        `🎬 Videoga dublyaj va subtitr (.srt) tayyorlaydi\n` +
        `📎 Natijani .txt, .docx va .srt ko'rinishida beradi\n\n` +
        `Boshlash uchun START tugmasini bosing 👇`
    )
    .catch(() => {});

  // @Kotibaibot bilan 1:1 rasmiy Telegram "/" buyruqlar menyusi (/admin yashirin qoladi!)
  await bot.api
    .setMyCommands([
      { command: "start", description: "Yangi dialogni boshlash" },
      { command: "help", description: "Yordam va qo'llab-quvvatlash" },
      { command: "speech_to_text", description: "Ovozli xabarni matn qilish" },
      { command: "text_to_speech", description: "Matnni ovozga aylantirish" },
      { command: "translate", description: "Tarjima" },
      { command: "balance", description: "Balansni ko'rsatish" },
      { command: "info", description: "Profil ma'lumotlarini ko'rsatish" },
      { command: "lotin_kirill", description: "Lotin ↔️ Kirill" },
      { command: "payment", description: "To'lov qilish" },
      { command: "mysettings", description: "Mening sozlamalarim" },
    ])
    .catch(() => {});

  const externalUrl = (process.env.RENDER_EXTERNAL_URL || process.env.WEBHOOK_BASE_URL || "")
    .trim()
    .replace(/\/+$/, "");

  const webhookSecret = externalUrl
    ? crypto.createHash("sha256").update(config.botToken).digest("hex").slice(0, 24)
    : "";

  startHealthAndWebhookServer({
    bot,
    botUsername: me.username,
    webhookSecret,
    onCrmTranscript: sendCrmTranscriptToTelegram,
  });

  const port = Number(process.env.PORT || 7860);
  const antiSleepTarget = externalUrl
    ? `${externalUrl}/ping`
    : `http://127.0.0.1:${port}/ping`;
  startAntiSleepLoop({
    targetUrl: antiSleepTarget,
    intervalMs: config.antiSleepIntervalMs,
  });
  startCrmSyncLoop(sendCrmTranscriptToTelegram);

  const mtState = isMtprotoConfigured() ? "2 GB MTProto FAOL ✅" : "20 MB";
  console.log(`✅ ${config.aiBrandName} Bot ishga tushdi: @${me.username} | Limit: ${mtState}`);

  if (config.sttProvider === "kamol" || config.sttProvider === "hf") {
    initPersonalKamolAi().catch((e) =>
      console.warn("[Lokal model ogohlantirishi]:", e.message)
    );
  }

  if (externalUrl) {
    const fullWebhookUrl = `${externalUrl}/telegram-webhook/${webhookSecret}`;
    await bot.api.setWebhook(fullWebhookUrl);
    console.log(`🔗 Cloud Webhook ulandi (24/7): ${externalUrl}/telegram-webhook/***`);
  } else {
    await bot.api.deleteWebhook().catch(() => {});
    await bot.start();
  }
}

startBot();
