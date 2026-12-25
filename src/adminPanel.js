import { InlineKeyboard } from "grammy";
import { config } from "./config.js";
import {
  getAdminSettings,
  updateAdminSettings,
  maskSecretToken,
} from "./adminSettings.js";
import {
  getAllUsersMap,
  getPendingTopups,
  findUserByQuery,
  addUserBalance,
  updateUser,
} from "./userStore.js";
import { getCustomVocab, addCustomVocabWords, clearCustomVocab } from "./vocabStore.js";
import {
  DEFAULT_API_PRICING_USD,
  getApiUsageReport,
  resetCurrentKeyUsage,
  resetAllApiUsage,
  formatUzsAmount,
  formatUsdAmount,
  fetchLiveCbuUsdRate,
} from "./apiUsageStore.js";
import {
  CRM_TYPE_LABELS,
  listCrms,
  getCrmById,
  addCrm,
  updateCrm,
  deleteCrm,
  testCrmConnection,
  syncCrmCalls,
  getCrmWebhookSecret,
  rotateCrmWebhookSecret,
  getCrmHistory,
} from "./crmService.js";

// userId -> loginTimestamp (24 soat amal qiladi)
const ADMIN_SESSIONS = new Map();
// chatId -> { action: string, targetUserId?: string }
const ADMIN_WAIT_INPUT = new Map();
// userId -> { count: number, lockUntil: number }
const LOGIN_ATTEMPTS = new Map();

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const FLOAT_RATE_FIELDS = new Set([
  "usdToUzsRate",
  "geminiAudioInputPer1M",
  "geminiTextInputPer1M",
  "geminiOutputPer1M",
  "groqLlmInputPer1M",
  "groqLlmOutputPer1M",
  "groqWhisperV3PerHour",
  "groqWhisperTurboPerHour",
]);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatAudioMinutes(seconds) {
  const s = Math.max(0, Math.round(Number(seconds || 0)));
  if (s === 0) return "0 soniya";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h} soat ${m} daq ${rem} soniya`;
  if (m > 0) return `${m} daq ${rem} soniya`;
  return `${rem} soniya`;
}

export function isAdminLoggedIn(userId) {
  if (!userId) return false;
  const ts = ADMIN_SESSIONS.get(userId);
  if (!ts) return false;
  if (Date.now() - ts > SESSION_TTL_MS) {
    ADMIN_SESSIONS.delete(userId);
    return false;
  }
  return true;
}

export function hasPendingAdminInput(chatId) {
  return ADMIN_WAIT_INPUT.has(chatId);
}

function buildAdminHomeKeyboard(botUsername = "") {
  const kb = new InlineKeyboard()
    .text("📊 Statistika", "adm:stats")
    .text("💸 API Harajatlar", "adm:costs")
    .row()
    .text("🔑 API Tokenlar", "adm:tokens")
    .text("📥 To'lov so'rovlari", "adm:payments")
    .row()
    .text("🎛 Dvigatel rejimi", "adm:engine")
    .text("💰 Balans boshqaruvi", "adm:user_bal")
    .row()
    .text("💵 Tarif va Karta", "adm:pricing")
    .text("🎟 Promokodlar", "adm:promos")
    .row()
    .text("👥 Guruhlar rejimi", "adm:groups")
    .text("📚 Maxsus lug'at", "adm:vocab")
    .row()
    .text("🔗 CRM Integratsiya", "adm:crm")
    .text("🏷 Brend nomi", "adm:set:aiBrandName")
    .row()
    .text("📢 Rassilka", "adm:broadcast")
    .text("🔐 Parolni yangilash", "adm:set:adminPassword")
    .row()
    .text("🚪 Chiqish", "adm:logout");

  if (botUsername) {
    kb.row().url("➕ Botni guruhga qo'shish", `https://t.me/${botUsername}?startgroup=true`);
  }
  return kb;
}

async function buildAdminHomeText() {
  const s = getAdminSettings();
  const usersMap = await getAllUsersMap();
  const pending = await getPendingTopups();
  const totalUsers = Object.keys(usersMap).length;
  const usage = getApiUsageReport();
  const curTok = usage.currentKey.totalTokens.toLocaleString("uz-UZ");
  const curUzs = formatUzsAmount(usage.currentKey.totalUzs);

  return (
    `🛠 <b>${escapeHtml(config.aiBrandName)} — Admin Boshqaruv Paneli</b>\n\n` +
    `👥 <b>Foydalanuvchilar:</b> <code>${totalUsers} ta</code>\n` +
    `📥 <b>Kutilayotgan to'lovlar:</b> <code>${pending.length} ta</code>\n` +
    `💸 <b>Joriy API sarfi:</b> <code>${curTok} token</code> · <b>${escapeHtml(curUzs)}</b>\n` +
    `🎛 <b>Faol STT rejimi:</b> <code>${escapeHtml(config.sttProvider.toUpperCase())}</code>\n` +
    `💵 <b>Tarif:</b> <code>1 daqiqa = ${s.pricePerMinute.toLocaleString("uz-UZ")} so'm</code> (Bonus: <code>${s.starterBalance.toLocaleString("uz-UZ")} so'm</code>)\n` +
    `👥 <b>Guruhlarda ishlash:</b> <code>${s.groupsEnabled ? "Yoqiq ✅" : "O'chiq ❌"}</code>\n\n` +
    "👇 <i>Boshqarish uchun kerakli bo'limni tanlang:</i>"
  );
}

function buildCostsDashboardView() {
  const rep = getApiUsageReport();
  const ck = rep.currentKey;
  const td = rep.today;
  const tot = rep.total;
  const rateStr = rep.rates.usdToUzsRate.toLocaleString("uz-UZ");

  const gemB = ck.bucket.gemini;
  const grqB = ck.bucket.groq;
  const ttsB = ck.bucket.tts;

  const profitSign = tot.netProfitUzs >= 0 ? "🟢 +" : "🔴 ";
  const profitFormatted =
    tot.netProfitUzs > 0
      ? `+${formatUzsAmount(tot.netProfitUzs)}`
      : formatUzsAmount(tot.netProfitUzs);

  const html =
    `💸 <b>API Tokenlar Sarfi va Harajatlar (UZS)</b>\n` +
    `💱 Hisob kursi: <code>1$ = ${rateStr} so'm</code>\n\n` +
    `🔑 <b>Joriy ulangan API tokenlar bo'yicha:</b>\n` +
    `• Jami tokenlar: <code>${ck.totalTokens.toLocaleString("uz-UZ")} ta</code>\n` +
    `  ├ Kirish (Input): <code>${ck.inputTokens.toLocaleString("uz-UZ")} ta</code>\n` +
    `  └ Chiqish (Output): <code>${ck.outputTokens.toLocaleString("uz-UZ")} ta</code>\n` +
    `• Qayta ishlangan audio: <code>${formatAudioMinutes(ck.totalAudioSeconds)}</code> (<code>${ck.totalRequests} ta</code> so'rov)\n` +
    `• <b>Joriy token xarajati:</b> <b>${escapeHtml(formatUzsAmount(ck.totalUzs))}</b> (<code>${formatUsdAmount(ck.totalUsd)}</code>)\n\n` +
    `🔍 <b>Ulangan API kalitlar kesimida:</b>\n` +
    `1️⃣ <b>Google Audio/Text AI</b> (<code>${escapeHtml(maskSecretToken(config.geminiApiKey))}</code>)\n` +
    `   • Token: <code>${gemB.totalTokens.toLocaleString("uz-UZ")} ta</code> <i>(Audio: ${gemB.inputAudioTokens.toLocaleString("uz-UZ")} | Matn: ${gemB.inputTextTokens.toLocaleString("uz-UZ")} | Javob: ${gemB.outputTokens.toLocaleString("uz-UZ")})</i>\n` +
    `   • Audio vaqti: <code>${formatAudioMinutes(gemB.audioSeconds)}</code> · So'rov: <code>${gemB.requests} ta</code>\n` +
    `   • Xarajat: <b>${escapeHtml(formatUzsAmount(ck.geminiUzs))}</b> (<code>${formatUsdAmount(ck.geminiUsd)}</code>)\n\n` +
    `2️⃣ <b>Groq LPU — Whisper + Llama</b> (<code>${escapeHtml(maskSecretToken(config.groqApiKey))}</code>)\n` +
    `   • LLM Token: <code>${grqB.llmTotalTokens.toLocaleString("uz-UZ")} ta</code> <i>(Kirish: ${grqB.llmInputTokens.toLocaleString("uz-UZ")} | Javob: ${grqB.llmOutputTokens.toLocaleString("uz-UZ")})</i>\n` +
    `   • Whisper STT: <code>${formatAudioMinutes(ck.groqSttSeconds)}</code> · Oqimlar: <code>${grqB.sttRequests} ta</code>\n` +
    `   • Xarajat: <b>${escapeHtml(formatUzsAmount(ck.groqUzs))}</b> (<code>${formatUsdAmount(ck.groqUsd)}</code>)\n\n` +
    `3️⃣ <b>TTS Ovozlashtirish:</b> <code>${ttsB.characters.toLocaleString("uz-UZ")} belgi</code> (<code>${ttsB.requests} ta</code>) — <b>0 so'm (Bepul)</b>\n\n` +
    `📅 <b>Bugun (${rep.todayKey}):</b> <code>${td.totalTokens.toLocaleString("uz-UZ")} token</code> → <b>${escapeHtml(formatUzsAmount(td.totalUzs))}</b> (<code>${formatUsdAmount(td.totalUsd)}</code>)\n` +
    `📊 <b>Umumiy (Barcha vaqt):</b> <code>${tot.totalTokens.toLocaleString("uz-UZ")} token</code> → <b>${escapeHtml(formatUzsAmount(tot.totalUzs))}</b> (<code>${formatUsdAmount(tot.totalUsd)}</code>)\n\n` +
    `💹 <b>Foyda tahlili (Umumiy):</b>\n` +
    `• Mijozlardan yechilgan: <code>${formatUzsAmount(tot.billedUzs)}</code> (<code>${tot.bucket.revenue.billedJobs} ta</code> ish)\n` +
    `• API xarajati: <code>${formatUzsAmount(tot.totalUzs)}</code>\n` +
    `• Sof qoldiq: ${profitSign.slice(0, 2)} <b>${escapeHtml(profitFormatted)}</b>`;

  const kb = new InlineKeyboard()
    .text("🔄 Yangilash", "adm:costs")
    .text("🏦 MB jonli kursi", "adm:costs_cbu")
    .row()
    .text("💱 Dollar kursini kiritish", "adm:set:usdToUzsRate")
    .text("⚙️ API tariflari ($)", "adm:costs_rates")
    .row()
    .text("♻️ Joriy token hisobini 0 qilish", "adm:costs_reset_key")
    .row()
    .text("🗑 Barcha tarixni 0 qilish", "adm:costs_reset_all")
    .row()
    .text("🔑 API Tokenlar", "adm:tokens")
    .text("⬅️ Orqaga", "adm:home");

  return { html, kb };
}

function buildApiRatesView() {
  const rep = getApiUsageReport();
  const r = rep.rates;

  const html =
    `⚙️ <b>API Provider Tariflari (USD hisobida)</b>\n\n` +
    `• <b>Dollar kursi:</b> <code>1$ = ${r.usdToUzsRate.toLocaleString("uz-UZ")} so'm</code>\n\n` +
    `<b>1. Google Gemini Audio/Text AI (1 000 000 token narxi):</b>\n` +
    `• Audio kirish (Input Audio): <code>$${r.geminiAudioInputPer1M}</code> / 1M token\n` +
    `• Matn kirish (Input Text): <code>$${r.geminiTextInputPer1M}</code> / 1M token\n` +
    `• Javob chiqish (Output): <code>$${r.geminiOutputPer1M}</code> / 1M token\n\n` +
    `<b>2. Groq LPU (Llama + Whisper):</b>\n` +
    `• Llama 70B kirish: <code>$${r.groqLlmInputPer1M}</code> / 1M token\n` +
    `• Llama 70B chiqish: <code>$${r.groqLlmOutputPer1M}</code> / 1M token\n` +
    `• Whisper Large-v3: <code>$${r.groqWhisperV3PerHour}</code> / 1 soat audio\n` +
    `• Whisper v3-Turbo: <code>$${r.groqWhisperTurboPerHour}</code> / 1 soat audio\n\n` +
    "<i>Agar sizning API tarif rejangiz boshqacha bo'lsa, quyidagi tugmalar orqali o'zgartirishingiz mumkin:</i>";

  const kb = new InlineKeyboard()
    .text(`Google Audio ($${r.geminiAudioInputPer1M}/1M)`, "adm:set:geminiAudioInputPer1M")
    .text(`Google Matn ($${r.geminiTextInputPer1M}/1M)`, "adm:set:geminiTextInputPer1M")
    .row()
    .text(`Google Chiqish ($${r.geminiOutputPer1M}/1M)`, "adm:set:geminiOutputPer1M")
    .row()
    .text(`Groq Kirish ($${r.groqLlmInputPer1M}/1M)`, "adm:set:groqLlmInputPer1M")
    .text(`Groq Chiqish ($${r.groqLlmOutputPer1M}/1M)`, "adm:set:groqLlmOutputPer1M")
    .row()
    .text(`Whisper v3 ($${r.groqWhisperV3PerHour}/soat)`, "adm:set:groqWhisperV3PerHour")
    .text(`Whisper Turbo ($${r.groqWhisperTurboPerHour}/soat)`, "adm:set:groqWhisperTurboPerHour")
    .row()
    .text("↩️ Standart rasmiy narxlarni tiklash", "adm:costs_rates_default")
    .row()
    .text("⬅️ Harajatlarga qaytish", "adm:costs");

  return { html, kb };
}

async function safeEditOrReply(ctx, html, kb) {
  if (ctx.callbackQuery?.message) {
    try {
      await ctx.editMessageText(html, { parse_mode: "HTML", reply_markup: kb });
      return;
    } catch {}
  }
  await ctx.reply(html, { parse_mode: "HTML", reply_markup: kb });
}

async function buildCrmListView() {
  const crms = await listCrms();
  const kb = new InlineKeyboard();

  const lines = crms.map((c, idx) => {
    const typeLabel = CRM_TYPE_LABELS[c.type] || c.type;
    const autoBadge = c.autoSync ? "🟢 Avto" : "⚪️ Qo'lda";
    kb.text(`${idx + 1}. ${c.name.slice(0, 22)} (${autoBadge})`, `adm:crm_view:${c.id}`).row();
    return (
      `<b>${idx + 1}. ${escapeHtml(c.name)}</b> — <i>${escapeHtml(typeLabel)}</i>\n` +
      `   • URL: <code>${escapeHtml(c.baseUrl)}</code>\n` +
      `   • Kalit: <code>${escapeHtml(maskSecretToken(c.apiKey))}</code> | Rejim: <b>${autoBadge}</b>\n` +
      `   • Matnga aylantirilgan: <code>${Number(c.totalTranscribed || 0)} ta</code>\n` +
      `   • Holat: <i>${escapeHtml(c.lastSyncStatus || "Hali sinxronlanmagan")}</i>`
    );
  });

  kb.text("➕ Yangi CRM ulash", "adm:crm_add")
    .text("🌐 Webhook API", "adm:crm_webhook")
    .row()
    .text("📜 So'nggi transkriptlar", "adm:crm_history")
    .text("⬅️ Orqaga", "adm:home");

  const html =
    `🔗 <b>CRM Integratsiyalar (${crms.length} ta)</b>\n\n` +
    (lines.length
      ? lines.join("\n\n")
      : "<i>Hozircha birorta CRM ulanmagan.\n\n«➕ Yangi CRM ulash» tugmasini bosib amoCRM/Kommo, Bitrix24 yoki istalgan REST API CRM ni ulashingiz mumkin.</i>");

  return { html, kb };
}

async function buildCrmCardView(crmId) {
  const crm = await getCrmById(crmId);
  if (!crm) return null;

  const typeLabel = CRM_TYPE_LABELS[crm.type] || crm.type;
  const html =
    `🔗 <b>${escapeHtml(crm.name)}</b>\n\n` +
    `• Turi: <code>${escapeHtml(typeLabel)}</code>\n` +
    `• URL: <code>${escapeHtml(crm.baseUrl)}</code>\n` +
    `• API kalit: <code>${escapeHtml(maskSecretToken(crm.apiKey))}</code>\n` +
    `• Avto-sinxron: <b>${crm.autoSync ? "Yoqiq ✅ (har 5 daqiqada)" : "O'chiq ⏸"}</b>\n` +
    `• Matnga aylantirilgan: <code>${Number(crm.totalTranscribed || 0)} ta</code>\n` +
    `• Oxirgi sinxron: <code>${escapeHtml(crm.lastSyncAt ? crm.lastSyncAt.slice(0, 19).replace("T", " ") : "—")}</code>\n` +
    `• Holat: <i>${escapeHtml(crm.lastSyncStatus || "Hali sinxronlanmagan")}</i>`;

  const kb = new InlineKeyboard()
    .text("🔄 Audiolarni tortib matn qilish", `adm:crm_sync:${crm.id}`)
    .row()
    .text("🧪 Ulanishni tekshirish", `adm:crm_test:${crm.id}`)
    .text(crm.autoSync ? "⏸ Avto o'chirish" : "▶️ Avto yoqish", `adm:crm_toggle:${crm.id}`)
    .row()
    .text("🗑 O'chirish", `adm:crm_del:${crm.id}`)
    .text("⬅️ CRM ro'yxati", "adm:crm");

  return { html, kb };
}

export function registerAdminHandlers(bot, { onCrmTranscript = null } = {}) {
  // 1. /admin buyrug'i — Parol so'rash yoki Panelni ochish
  bot.command("admin", async (ctx) => {
    if (ctx.chat.type !== "private") {
      await ctx.reply("🔒 Admin panel faqat botning shaxsiy chatida ishlaydi.");
      return;
    }

    if (isAdminLoggedIn(ctx.from.id)) {
      ADMIN_WAIT_INPUT.delete(ctx.chat.id);
      const html = await buildAdminHomeText();
      await ctx.reply(html, {
        parse_mode: "HTML",
        reply_markup: buildAdminHomeKeyboard(ctx.me?.username),
      });
      return;
    }

    const att = LOGIN_ATTEMPTS.get(ctx.from.id);
    if (att && att.lockUntil > Date.now()) {
      const leftSec = Math.ceil((att.lockUntil - Date.now()) / 1000);
      await ctx.reply(`⏳ Ko'p noto'g'ri urinish! Iltimos, ${leftSec} soniyadan keyin urinib ko'ring.`);
      return;
    }

    ADMIN_WAIT_INPUT.set(ctx.chat.id, { action: "login" });
    const cancelKb = new InlineKeyboard().text("❌ Bekor qilish", "adm:cancel_login");
    await ctx.reply(
      "🔐 <b>Admin panelga kirish</b>\n\n" +
        "Maxfiy parolni yozib yuboring:\n" +
        "<i>(Xavfsizlik uchun yozgan parolingiz chatdan avtomatik o'chiriladi)</i>",
      { parse_mode: "HTML", reply_markup: cancelKb }
    );
  });

  bot.callbackQuery("adm:cancel_login", async (ctx) => {
    ADMIN_WAIT_INPUT.delete(ctx.chat.id);
    await ctx.answerCallbackQuery({ text: "Bekor qilindi" });
    await ctx.editMessageText("🔒 Admin panelga kirish bekor qilindi.").catch(() => {});
  });

  // 2. Admin matn kiritish (login paroli, yangi API token, dollar kursi, balans, rassilka va h.k.)
  bot.on("message:text", async (ctx, next) => {
    if (ctx.chat.type !== "private") return next();
    const wait = ADMIN_WAIT_INPUT.get(ctx.chat.id);
    if (!wait) return next();

    const text = (ctx.msg.text || "").trim();
    if (text.startsWith("/")) {
      ADMIN_WAIT_INPUT.delete(ctx.chat.id);
      return next();
    }

    // A) PAROL TEKSHIRISH:
    if (wait.action === "login") {
      // Parol chatda ko'rinib qolmasligi uchun darhol o'chiramiz!
      await ctx.api.deleteMessage(ctx.chat.id, ctx.msg.message_id).catch(() => {});

      const realPass = getAdminSettings().adminPassword;
      if (text === realPass) {
        LOGIN_ATTEMPTS.delete(ctx.from.id);
        ADMIN_WAIT_INPUT.delete(ctx.chat.id);
        ADMIN_SESSIONS.set(ctx.from.id, Date.now());

        const html = await buildAdminHomeText();
        await ctx.reply("✅ <b>Muvaffaqiyatli kirdingiz!</b>\n\n" + html, {
          parse_mode: "HTML",
          reply_markup: buildAdminHomeKeyboard(ctx.me?.username),
        });
      } else {
        const cur = LOGIN_ATTEMPTS.get(ctx.from.id) || { count: 0, lockUntil: 0 };
        cur.count += 1;
        if (cur.count >= 5) {
          cur.lockUntil = Date.now() + 120_000;
          cur.count = 0;
          ADMIN_WAIT_INPUT.delete(ctx.chat.id);
          LOGIN_ATTEMPTS.set(ctx.from.id, cur);
          await ctx.reply("⛔️ 5 marta xato parol kiritildi. Kirish 2 daqiqaga bloklandi.");
        } else {
          LOGIN_ATTEMPTS.set(ctx.from.id, cur);
          await ctx.reply(
            `❌ <b>Parol noto'g'ri!</b> Qaytadan kiriting (${5 - cur.count} ta urinish qoldi):`,
            {
              parse_mode: "HTML",
              reply_markup: new InlineKeyboard().text("❌ Bekor qilish", "adm:cancel_login"),
            }
          );
        }
      }
      return;
    }

    if (!isAdminLoggedIn(ctx.from.id)) {
      ADMIN_WAIT_INPUT.delete(ctx.chat.id);
      return next();
    }

    const backKb = new InlineKeyboard().text("⬅️ Admin panelga qaytish", "adm:home");

    // B) API TOKEN, KURS, TARIF, BREND NOMI YOKI PAROLNI YANGILASH:
    if (wait.action.startsWith("set:")) {
      const field = wait.action.slice(4);
      ADMIN_WAIT_INPUT.delete(ctx.chat.id);

      // Maxfiy token va parol xabarlarini chat tarixidan darhol o'chiramiz!
      if (["groqApiKey", "geminiApiKey", "hfToken", "adminPassword"].includes(field)) {
        await ctx.api.deleteMessage(ctx.chat.id, ctx.msg.message_id).catch(() => {});
      }

      if (field === "pricePerMinute" || field === "starterBalance") {
        const num = Number(text.replace(/[^\d]/g, ""));
        if (Number.isNaN(num)) {
          await ctx.reply("⚠️ Iltimos, faqat raqam kiriting!", { reply_markup: backKb });
          return;
        }
        await updateAdminSettings({ [field]: num });
        await ctx.reply(
          `✅ Yangilandi: <b>${field === "pricePerMinute" ? "1 daqiqa narxi" : "Boshlang'ich bonus"}</b> = <code>${num.toLocaleString("uz-UZ")} so'm</code>`,
          { parse_mode: "HTML", reply_markup: backKb }
        );
        return;
      }

      if (FLOAT_RATE_FIELDS.has(field)) {
        const normalized = text.replace(/\s+/g, "").replace(",", ".").replace(/[^0-9.]/g, "");
        const num = Number(normalized);
        if (Number.isNaN(num) || (field === "usdToUzsRate" && num <= 0) || num < 0) {
          await ctx.reply("⚠️ Iltimos, to'g'ri musbat son kiriting (masalan: <code>12900</code> yoki <code>0.30</code>)!", {
            parse_mode: "HTML",
            reply_markup: new InlineKeyboard().text("⬅️ Harajatlarga qaytish", "adm:costs"),
          });
          return;
        }
        await updateAdminSettings({ [field]: num });
        const targetBack = field === "usdToUzsRate" ? "adm:costs" : "adm:costs_rates";
        const unitLabel =
          field === "usdToUzsRate" ? `1$ = ${num.toLocaleString("uz-UZ")} so'm` : `$${num}`;
        await ctx.reply(`✅ Saqlandi: <code>${escapeHtml(unitLabel)}</code>`, {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard()
            .text("💸 API Harajatlarni ko'rish", targetBack)
            .row()
            .text("⬅️ Admin panel", "adm:home"),
        });
        return;
      }

      await updateAdminSettings({ [field]: text });

      // Yangi API token ulanganda o'sha kalitning "Joriy token" hisoblagichini yangidan (0 dan) boshlaymiz:
      let resetNote = "";
      if (field === "geminiApiKey") {
        await resetCurrentKeyUsage("gemini");
        resetNote = "\n♻️ <i>Yangi Google API kaliti uchun joriy token hisoblagichi 0 dan boshlandi.</i>";
      } else if (field === "groqApiKey") {
        await resetCurrentKeyUsage("groq");
        resetNote = "\n♻️ <i>Yangi Groq LPU kaliti uchun joriy token hisoblagichi 0 dan boshlandi.</i>";
      }

      const displayVal = ["groqApiKey", "geminiApiKey", "hfToken", "adminPassword"].includes(field)
        ? maskSecretToken(text)
        : text;

      const replyKb = new InlineKeyboard();
      if (["groqApiKey", "geminiApiKey", "geminiModel", "hfToken"].includes(field)) {
        replyKb.text("💸 API Harajatlar", "adm:costs").text("🔑 API Tokenlar", "adm:tokens").row();
      }
      replyKb.text("⬅️ Admin panelga qaytish", "adm:home");

      await ctx.reply(
        `✅ <b>Muvaffaqiyatli saqlandi va serverni o'chirmasdan ishga tushdi!</b>\n` +
          `• Maydon: <code>${escapeHtml(field)}</code>\n` +
          `• Qiymat: <code>${escapeHtml(displayVal)}</code>${resetNote}`,
        { parse_mode: "HTML", reply_markup: replyKb }
      );
      return;
    }

    // C) FOYDALANUVCHINI QIDIRIB TOPISH (BALANS UCHUN):
    if (wait.action === "find_user") {
      const found = await findUserByQuery(text);
      if (!found) {
        await ctx.reply(
          "⚠️ Bunday foydalanuvchi topilmadi. Telegram ID, @username yoki telefon raqamini tekshirib qayta yozing:",
          { reply_markup: backKb }
        );
        return;
      }

      ADMIN_WAIT_INPUT.set(ctx.chat.id, { action: "edit_bal", targetUserId: found.userId });
      await ctx.reply(
        `👤 <b>Foydalanuvchi topildi:</b>\n\n` +
          `• ID: <code>${escapeHtml(found.userId)}</code>\n` +
          `• Ism: <b>${escapeHtml(found.user.name)}</b>\n` +
          (found.user.username ? `• Username: @${escapeHtml(found.user.username)}\n` : "") +
          (found.user.phone ? `• Telefon: <code>${escapeHtml(found.user.phone)}</code>\n` : "") +
          `• Joriy balans: <code>${(found.user.balance ?? 0).toLocaleString("uz-UZ")} so'm</code>\n\n` +
          "💰 <b>Qancha summa qo'shamiz yoki belgilaymiz?</b>\n" +
          "• Qo'shish uchun: <code>50000</code> yoki <code>+50000</code>\n" +
          "• Ayirish uchun: <code>-10000</code>\n" +
          "• Aniq balans o'rnatish uchun: <code>=100000</code>",
        { parse_mode: "HTML", reply_markup: backKb }
      );
      return;
    }

    // D) TOPILGAN FOYDALANUVCHI BALANSINI O'ZGARTIRISH:
    if (wait.action === "edit_bal" && wait.targetUserId) {
      ADMIN_WAIT_INPUT.delete(ctx.chat.id);
      const raw = text.replace(/\s+/g, "");
      let updatedUser;
      let deltaLabel = "";

      if (raw.startsWith("=")) {
        const exact = Math.max(0, Number(raw.slice(1).replace(/[^\d]/g, "")) || 0);
        updatedUser = await updateUser(wait.targetUserId, { balance: exact });
        deltaLabel = `=${exact.toLocaleString("uz-UZ")} so'm`;
      } else {
        const delta = Number(raw);
        if (Number.isNaN(delta) || delta === 0) {
          await ctx.reply("⚠️ Noto'g'ri summa kiritildi.", { reply_markup: backKb });
          return;
        }
        updatedUser = await addUserBalance(wait.targetUserId, delta, "Admin tomonidan o'zgartirildi");
        deltaLabel = `${delta > 0 ? "+" : ""}${delta.toLocaleString("uz-UZ")} so'm`;

        if (delta > 0) {
          await ctx.api
            .sendMessage(
              wait.targetUserId,
              `🎉 <b>Hisobingiz to'ldirildi!</b>\n` +
                `➕ Qo'shildi: <code>${delta.toLocaleString("uz-UZ")} so'm</code>\n` +
                `💳 Joriy balans: <code>${(updatedUser.balance ?? 0).toLocaleString("uz-UZ")} so'm</code>`,
              { parse_mode: "HTML" }
            )
            .catch(() => {});
        }
      }

      await ctx.reply(
        `✅ <b>Balans yangilandi (${deltaLabel})!</b>\n` +
          `👤 Foydalanuvchi: <b>${escapeHtml(updatedUser.name)}</b> (<code>${wait.targetUserId}</code>)\n` +
          `💳 Yangi balans: <code>${(updatedUser.balance ?? 0).toLocaleString("uz-UZ")} so'm</code>`,
        { parse_mode: "HTML", reply_markup: backKb }
      );
      return;
    }

    // E) MAXSUS LUG'ATGA SO'Z QO'SHISH:
    if (wait.action === "add_vocab") {
      ADMIN_WAIT_INPUT.delete(ctx.chat.id);
      const list = await addCustomVocabWords(text);
      await ctx.reply(
        `✅ <b>Maxsus lug'atga qo'shildi!</b> (Jami: ${list.length} ta)\n<code>${escapeHtml(list.join(", "))}</code>`,
        { parse_mode: "HTML", reply_markup: backKb }
      );
      return;
    }

    // E2) YANGI PROMOKOD YARATISH:
    if (wait.action === "add_promo") {
      ADMIN_WAIT_INPUT.delete(ctx.chat.id);
      const parts = text.trim().split(/[\s,:=-]+/);
      const code = (parts[0] || "").toUpperCase();
      const amount = Number((parts[1] || "").replace(/[^\d]/g, ""));
      if (!code || !amount) {
        await ctx.reply("⚠️ Format: <code>KOD 10000</code> (masalan: <code>BONUS10K 10000</code>)", {
          parse_mode: "HTML",
          reply_markup: backKb,
        });
        return;
      }
      const curPromos = { ...(getAdminSettings().promoCodes || {}), [code]: amount };
      await updateAdminSettings({ promoCodes: curPromos });
      await ctx.reply(
        `✅ Promokod yaratildi: <code>${escapeHtml(code)}</code> — <b>${amount.toLocaleString("uz-UZ")} so'm</b>`,
        { parse_mode: "HTML", reply_markup: backKb }
      );
      return;
    }

    // E3) CRM ULASH WIZARD:
    if (wait.action === "crm_name") {
      const next = { ...wait, action: "crm_url", name: text.slice(0, 60) };
      ADMIN_WAIT_INPUT.set(ctx.chat.id, next);
      const urlHint =
        next.type === "amocrm"
          ? "Masalan: <code>https://kompaniya.amocrm.ru</code> yoki <code>https://kompaniya.kommo.com</code>"
          : next.type === "bitrix24"
          ? "Bitrix24 kiruvchi webhook URL manzilini yuboring:\nMasalan: <code>https://kompaniya.bitrix24.uz/rest/1/xxxxxx/</code>"
          : "Audio ro'yxatini JSON qaytaradigan API URL manzilini yuboring:\nMasalan: <code>https://crm.example.com/api/calls</code>";
      await ctx.reply(`🌐 <b>CRM URL manzilini yuboring:</b>\n${urlHint}`, {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().text("❌ Bekor qilish", "adm:crm"),
      });
      return;
    }

    if (wait.action === "crm_url") {
      const next = { ...wait, action: "crm_key", baseUrl: text };
      ADMIN_WAIT_INPUT.set(ctx.chat.id, next);
      const keyHint =
        next.type === "bitrix24"
          ? "Agar webhook URL ichida kalit allaqachon bo'lsa, <code>yo'q</code> deb yozing, aks holda Bearer tokenni yuboring:"
          : "CRM API kalitini (Access Token / Bearer token) yuboring:\n<i>(Xavfsizlik uchun xabar chatdan avtomatik o'chiriladi)</i>";
      await ctx.reply(`🔑 <b>CRM API kaliti:</b>\n${keyHint}`, {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().text("❌ Bekor qilish", "adm:crm"),
      });
      return;
    }

    if (wait.action === "crm_key") {
      ADMIN_WAIT_INPUT.delete(ctx.chat.id);
      await ctx.api.deleteMessage(ctx.chat.id, ctx.msg.message_id).catch(() => {});
      const apiKey = /^yo'?q$|^none$|^-$/i.test(text) ? "" : text;
      try {
        const crm = await addCrm({
          name: wait.name,
          type: wait.type,
          baseUrl: wait.baseUrl,
          apiKey,
          notifyChatId: ctx.chat.id,
          autoSync: false,
        });
        const card = await buildCrmCardView(crm.id);
        await ctx.reply(
          `✅ <b>CRM muvaffaqiyatli qo'shildi!</b>\n\n${card.html}`,
          { parse_mode: "HTML", reply_markup: card.kb }
        );
      } catch (err) {
        await ctx.reply(`⚠️ <b>CRM qo'shishda xato:</b> ${escapeHtml(err.message)}`, {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard().text("⬅️ CRM ro'yxati", "adm:crm"),
        });
      }
      return;
    }

    // F) OMMAVIY XABAR (RASSILKA):
    if (wait.action === "broadcast") {
      ADMIN_WAIT_INPUT.delete(ctx.chat.id);
      const usersMap = await getAllUsersMap();
      const ids = Object.keys(usersMap);
      const prog = await ctx.reply(`📢 <b>Xabar yuborilmoqda: 0 / ${ids.length}...</b>`, {
        parse_mode: "HTML",
      });

      let sent = 0;
      let failed = 0;
      for (const uid of ids) {
        try {
          await ctx.api.sendMessage(uid, text);
          sent++;
        } catch {
          failed++;
        }
      }

      await ctx.api
        .editMessageText(
          ctx.chat.id,
          prog.message_id,
          `✅ <b>Ommaviy xabar yakunlandi!</b>\n\n• Yetkazildi: <code>${sent} ta</code>\n• Yetib bormadi: <code>${failed} ta</code>`,
          { parse_mode: "HTML", reply_markup: backKb }
        )
        .catch(() => {});
      return;
    }

    return next();
  });

  // 3. Admin Inline Callback Tugmalari
  bot.callbackQuery(/^adm:(.+)$/, async (ctx) => {
    const data = ctx.match[1];
    if (data === "cancel_login") return;

    if (!isAdminLoggedIn(ctx.from.id)) {
      await ctx.answerCallbackQuery({
        text: "🔒 Sessiya tugagan. /admin buyrug'i orqali parolni kiriting.",
        show_alert: true,
      });
      return;
    }

    ADMIN_WAIT_INPUT.delete(ctx.chat.id);
    const backKb = new InlineKeyboard().text("⬅️ Orqaga", "adm:home");

    if (data === "home") {
      await ctx.answerCallbackQuery();
      const html = await buildAdminHomeText();
      await safeEditOrReply(ctx, html, buildAdminHomeKeyboard(ctx.me?.username));
      return;
    }

    if (data === "logout") {
      ADMIN_SESSIONS.delete(ctx.from.id);
      await ctx.answerCallbackQuery({ text: "🔒 Admin paneldan chiqdingiz" });
      await safeEditOrReply(ctx, "🔒 <b>Admin sessiyasi yopildi.</b> Qayta kirish uchun: /admin");
      return;
    }

    // ====================================================
    // 💸 API HARAJATLAR VA TOKEN SARFI BO'LIMI (UZS & USD)
    // ====================================================
    if (data === "costs") {
      await ctx.answerCallbackQuery();
      const { html, kb } = buildCostsDashboardView();
      await safeEditOrReply(ctx, html, kb);
      return;
    }

    if (data === "costs_cbu") {
      try {
        const live = await fetchLiveCbuUsdRate();
        await updateAdminSettings({ usdToUzsRate: live.rate });
        await ctx.answerCallbackQuery({
          text: `✅ MB kursi: 1$ = ${live.rate.toLocaleString("uz-UZ")} so'm`,
        });
      } catch {
        await ctx.answerCallbackQuery({
          text: "⚠️ MB saytiga ulanib bo'lmadi. Kursni qo'lda kiritishingiz mumkin.",
          show_alert: true,
        });
      }
      const { html, kb } = buildCostsDashboardView();
      await safeEditOrReply(ctx, html, kb);
      return;
    }

    if (data === "costs_rates") {
      await ctx.answerCallbackQuery();
      const { html, kb } = buildApiRatesView();
      await safeEditOrReply(ctx, html, kb);
      return;
    }

    if (data === "costs_rates_default") {
      await updateAdminSettings({ ...DEFAULT_API_PRICING_USD });
      await ctx.answerCallbackQuery({ text: "✅ Rasmiy standart API tariflari tiklandi!" });
      const { html, kb } = buildApiRatesView();
      await safeEditOrReply(ctx, html, kb);
      return;
    }

    if (data === "costs_reset_key") {
      await resetCurrentKeyUsage("all");
      await ctx.answerCallbackQuery({ text: "♻️ Joriy token hisoblagichi 0 qilindi!" });
      const { html, kb } = buildCostsDashboardView();
      await safeEditOrReply(ctx, html, kb);
      return;
    }

    if (data === "costs_reset_all") {
      await ctx.answerCallbackQuery();
      const confirmKb = new InlineKeyboard()
        .text("✅ Ha, barchasini 0 qilish", "adm:costs_reset_all_ok")
        .row()
        .text("❌ Yo'q, orqaga", "adm:costs");
      await safeEditOrReply(
        ctx,
        "⚠️ <b>Barcha vaqtdagi API token va xarajatlar tarixini 0 qilmoqchimisiz?</b>\n\n" +
          "<i>(Agar faqat yangi ulangan kalitni 0 dan hisoblamoqchi bo'lsangiz, «♻️ Joriy token hisobini 0 qilish» tugmasidan foydalaning)</i>",
        confirmKb
      );
      return;
    }

    if (data === "costs_reset_all_ok") {
      await resetAllApiUsage();
      await ctx.answerCallbackQuery({ text: "🗑 Barcha hisoblagichlar 0 qilindi!" });
      const { html, kb } = buildCostsDashboardView();
      await safeEditOrReply(ctx, html, kb);
      return;
    }

    if (data === "stats") {
      await ctx.answerCallbackQuery();
      const usersMap = await getAllUsersMap();
      const entries = Object.entries(usersMap);
      const todayPrefix = new Date().toISOString().slice(0, 10);
      let todayNew = 0;
      let totalTx = 0;
      let totalBal = 0;

      for (const [, u] of entries) {
        if (String(u.createdAt || "").startsWith(todayPrefix)) todayNew++;
        totalTx += Number(u.totalTranscriptions || (u.lastCharge ? 1 : 0));
        totalBal += Number(u.balance || 0);
      }

      const usage = getApiUsageReport();

      const recent = entries
        .sort((a, b) => String(b[1].updatedAt || "").localeCompare(String(a[1].updatedAt || "")))
        .slice(0, 8)
        .map(
          ([id, u], idx) =>
            `${idx + 1}. <b>${escapeHtml(u.name || "Foydalanuvchi")}</b> ` +
            (u.username ? `(@${escapeHtml(u.username)}) ` : "") +
            `— <code>${(u.balance ?? 0).toLocaleString("uz-UZ")} so'm</code> [ID: <code>${id}</code>]`
        )
        .join("\n");

      const html =
        `📊 <b>Bot Statistikasi</b>\n\n` +
        `• Jami foydalanuvchilar: <code>${entries.length} ta</code>\n` +
        `• Bugun qo'shilganlar: <code>${todayNew} ta</code>\n` +
        `• O'qilgan media fayllar: <code>${totalTx} ta</code>\n` +
        `• Umumiy balanslar yig'indisi: <code>${totalBal.toLocaleString("uz-UZ")} so'm</code>\n` +
        `• Jami ishlatilgan tokenlar: <code>${usage.total.totalTokens.toLocaleString("uz-UZ")} ta</code> (<b>${escapeHtml(formatUzsAmount(usage.total.totalUzs))}</b>)\n\n` +
        `🕒 <b>So'nggi faol foydalanuvchilar:</b>\n${recent || "<i>Hali yo'q</i>"}`;

      const kb = new InlineKeyboard()
        .text("💸 Batafsil API Harajatlar", "adm:costs")
        .row()
        .text("⬅️ Orqaga", "adm:home");

      await safeEditOrReply(ctx, html, kb);
      return;
    }

    if (data === "tokens") {
      await ctx.answerCallbackQuery();
      const rep = getApiUsageReport();
      const ck = rep.currentKey;

      const kb = new InlineKeyboard()
        .text("💸 API Harajatlar (Token va So'mda)", "adm:costs")
        .row()
        .text("🔄 LPU Kalitni almashtirish (Groq)", "adm:set:groqApiKey")
        .row()
        .text("🔄 Audio AI Kalitni almashtirish (Google)", "adm:set:geminiApiKey")
        .row()
        .text("🔄 Audio AI Model nomini o'zgartirish", "adm:set:geminiModel")
        .row()
        .text("🔄 HF Model Tokenni almashtirish", "adm:set:hfToken")
        .row()
        .text("⬅️ Orqaga", "adm:home");

      const html =
        `🔑 <b>API Tokenlar Boshqaruvi (Hot-Swap)</b>\n\n` +
        `• <b>Audio AI kaliti (Google):</b> <code>${escapeHtml(maskSecretToken(config.geminiApiKey))}</code>\n` +
        `  └ Sarf: <code>${ck.bucket.gemini.totalTokens.toLocaleString("uz-UZ")} token</code> · <b>${escapeHtml(formatUzsAmount(ck.geminiUzs))}</b>\n` +
        `• <b>Audio AI modeli:</b> <code>${escapeHtml(config.geminiModel)}</code>\n\n` +
        `• <b>LPU STT/Tarjima kaliti (Groq):</b> <code>${escapeHtml(maskSecretToken(config.groqApiKey))}</code>\n` +
        `  └ Sarf: <code>${ck.bucket.groq.llmTotalTokens.toLocaleString("uz-UZ")} token</code> + <code>${formatAudioMinutes(ck.groqSttSeconds)}</code> · <b>${escapeHtml(formatUzsAmount(ck.groqUzs))}</b>\n\n` +
        `• <b>HF Model tokeni:</b> <code>${escapeHtml(maskSecretToken(config.hfToken))}</code>\n\n` +
        "<i>Yangi token kiritsangiz, serverni qayta yoqmasdan darhol ishlay boshlaydi, xabar chatdan avtomatik o'chiriladi va o'sha kalit hisoblagichi 0 dan boshlanadi.</i>";

      await safeEditOrReply(ctx, html, kb);
      return;
    }

    if (data === "engine") {
      await ctx.answerCallbackQuery();
      const cur = config.sttProvider;
      const kb = new InlineKeyboard()
        .text(`${cur === "auto" ? "✅ " : ""}⚡ Avto (Eng yuqori aniqlik + zaxira)`, "adm:eng_set:auto")
        .row()
        .text(`${cur === "gemini" ? "✅ " : ""}🎙 Yuqori Sheva Rejimi (Audio AI)`, "adm:eng_set:gemini")
        .row()
        .text(`${cur === "groq" ? "✅ " : ""}🚀 Tezkor LPU Rejimi (1.5s)`, "adm:eng_set:groq")
        .row()
        .text(`${cur === "kamol" ? "✅ " : ""}🧠 Shaxsiy Lokal Model`, "adm:eng_set:kamol")
        .row()
        .text("⬅️ Orqaga", "adm:home");

      await safeEditOrReply(
        ctx,
        `🎛 <b>Ovoz tanish dvigateli (Joriy: ${escapeHtml(cur.toUpperCase())})</b>\n\n` +
          "<i>Mijozlarga qaysi dvigatel tanlangani umuman ko'rinmaydi — faqat brend nomingiz chiqadi.</i>",
        kb
      );
      return;
    }

    if (data.startsWith("eng_set:")) {
      const nextEng = data.split(":")[1];
      await updateAdminSettings({ sttProvider: nextEng });
      await ctx.answerCallbackQuery({ text: `Rejim: ${nextEng.toUpperCase()}` });
      const kb = new InlineKeyboard()
        .text(`${nextEng === "auto" ? "✅ " : ""}⚡ Avto (Eng yuqori aniqlik + zaxira)`, "adm:eng_set:auto")
        .row()
        .text(`${nextEng === "gemini" ? "✅ " : ""}🎙 Yuqori Sheva Rejimi (Audio AI)`, "adm:eng_set:gemini")
        .row()
        .text(`${nextEng === "groq" ? "✅ " : ""}🚀 Tezkor LPU Rejimi (1.5s)`, "adm:eng_set:groq")
        .row()
        .text(`${nextEng === "kamol" ? "✅ " : ""}🧠 Shaxsiy Lokal Model`, "adm:eng_set:kamol")
        .row()
        .text("⬅️ Orqaga", "adm:home");

      await safeEditOrReply(
        ctx,
        `🎛 <b>Ovoz tanish dvigateli yangilandi: ${escapeHtml(nextEng.toUpperCase())} ✅</b>`,
        kb
      );
      return;
    }

    if (data === "payments") {
      await ctx.answerCallbackQuery();
      const pending = await getPendingTopups();
      if (!pending.length) {
        await safeEditOrReply(ctx, "📥 <b>Hozirda tasdiqlanmagan to'lov so'rovlari yo'q.</b>", backKb);
        return;
      }

      const kb = new InlineKeyboard();
      const lines = pending.slice(0, 8).map((item, i) => {
        const amt = Number(item.pendingTopup.amount || 0);
        kb.text(`✅ #${i + 1} (+${(amt / 1000).toFixed(0)}k)`, `adm:pay_ok:${item.userId}`)
          .text(`❌ #${i + 1} Rad`, `adm:pay_no:${item.userId}`)
          .row();
        return (
          `<b>#${i + 1}. ${escapeHtml(item.name)}</b> ${item.username ? `(@${escapeHtml(item.username)})` : ""}\n` +
          `• ID: <code>${item.userId}</code> | Summa: <b>${amt.toLocaleString("uz-UZ")} so'm</b>\n` +
          `• Chek/Izoh: <code>${escapeHtml(String(item.pendingTopup.proof || "").slice(0, 120))}</code>`
        );
      });
      kb.text("⬅️ Orqaga", "adm:home");

      await safeEditOrReply(
        ctx,
        `📥 <b>Kutilayotgan to'lov so'rovlari (${pending.length} ta):</b>\n\n${lines.join("\n\n")}`,
        kb
      );
      return;
    }

    if (data.startsWith("pay_ok:") || data.startsWith("pay_no:")) {
      const [act, uid] = data.split(":");
      const usersMap = await getAllUsersMap();
      const target = usersMap[uid];
      if (!target?.pendingTopup || target.pendingTopup.status !== "pending") {
        await ctx.answerCallbackQuery({ text: "Bu so'rov allaqachon ko'rib chiqilgan", show_alert: true });
        return;
      }

      const amt = Number(target.pendingTopup.amount || 0);
      if (act === "pay_ok") {
        const updated = await addUserBalance(uid, amt, "To'lov tasdiqlandi");
        await updateUser(uid, {
          pendingTopup: { ...target.pendingTopup, status: "approved", resolvedAt: new Date().toISOString() },
        });
        await ctx.api
          .sendMessage(
            uid,
            `🎉 <b>To'lovingiz tasdiqlandi!</b>\n` +
              `➕ Qo'shildi: <code>${amt.toLocaleString("uz-UZ")} so'm</code>\n` +
              `💳 Joriy balans: <code>${(updated.balance ?? 0).toLocaleString("uz-UZ")} so'm</code>`,
            { parse_mode: "HTML" }
          )
          .catch(() => {});
        await ctx.answerCallbackQuery({ text: "✅ To'lov tasdiqlandi!" });
      } else {
        await updateUser(uid, {
          pendingTopup: { ...target.pendingTopup, status: "rejected", resolvedAt: new Date().toISOString() },
        });
        await ctx.api
          .sendMessage(
            uid,
            `⚠️ <b>${amt.toLocaleString("uz-UZ")} so'mlik to'lov so'rovingiz tasdiqlanmadi.</b> Iltimos, chekni qayta tekshirib yuboring.`,
            { parse_mode: "HTML" }
          )
          .catch(() => {});
        await ctx.answerCallbackQuery({ text: "❌ So'rov rad etildi" });
      }

      const left = await getPendingTopups();
      await safeEditOrReply(
        ctx,
        `✅ Bajarildi! Qolgan to'lov so'rovlari: <code>${left.length} ta</code>`,
        new InlineKeyboard()
          .text("📥 Ro'yxatga qaytish", "adm:payments")
          .row()
          .text("⬅️ Admin panel", "adm:home")
      );
      return;
    }

    if (data === "user_bal") {
      await ctx.answerCallbackQuery();
      ADMIN_WAIT_INPUT.set(ctx.chat.id, { action: "find_user" });
      await safeEditOrReply(
        ctx,
        "💰 <b>Foydalanuvchi balansini boshqarish</b>\n\n" +
          "Foydalanuvchining <b>Telegram ID</b> raqami, <b>@username</b> yoki <b>telefon raqamini</b> yozib yuboring:",
        backKb
      );
      return;
    }

    if (data === "pricing") {
      await ctx.answerCallbackQuery();
      const s = getAdminSettings();
      const kb = new InlineKeyboard()
        .text("💵 1 daqiqa narxini o'zgartirish", "adm:set:pricePerMinute")
        .row()
        .text("🎁 Boshlang'ich bonusni o'zgartirish", "adm:set:starterBalance")
        .row()
        .text("💳 To'lov karta rekvizitini kiritish", "adm:set:paymentCardInfo")
        .row()
        .text("⬅️ Orqaga", "adm:home");

      await safeEditOrReply(
        ctx,
        `💵 <b>Tarif, Bonus va To'lov Kartasi</b>\n\n` +
          `• 1 daqiqa narxi: <code>${s.pricePerMinute.toLocaleString("uz-UZ")} so'm</code> <i>(0 qilsangiz bepul bo'ladi)</i>\n` +
          `• Yangi a'zo bonusi: <code>${s.starterBalance.toLocaleString("uz-UZ")} so'm</code>\n` +
          `• To'lov kartasi: <code>${escapeHtml(s.paymentCardInfo || "Hali kiritilmagan")}</code>`,
        kb
      );
      return;
    }

    if (data === "groups") {
      await ctx.answerCallbackQuery();
      const s = getAdminSettings();
      const kb = new InlineKeyboard()
        .text(
          `Guruhlarda ishlash: ${s.groupsEnabled ? "Yoqiq ✅" : "O'chiq ❌"}`,
          "adm:grp_toggle:groupsEnabled"
        )
        .row()
        .text(
          `Voice avto-o'qish: ${s.groupAutoVoice ? "Yoqiq ✅" : "Faqat /matn bilan"}`,
          "adm:grp_toggle:groupAutoVoice"
        )
        .row();
      if (ctx.me?.username) {
        kb.url("➕ Botni guruhga qo'shish", `https://t.me/${ctx.me.username}?startgroup=true`).row();
      }
      kb.text("⬅️ Orqaga", "adm:home");

      await safeEditOrReply(
        ctx,
        `👥 <b>Telegram Guruhlarda Ishlash Sozlamalari</b>\n\n` +
          `• Guruh rejimi: <code>${s.groupsEnabled ? "Faol ✅" : "O'chiq ❌"}</code>\n` +
          `• Ovozli xabarlar: <code>${s.groupAutoVoice ? "Avtomatik matnga o'giriladi ✅" : "Faqat /matn deb reply qilinganda"}</code>\n\n` +
          "<i>Eslatma: Guruhda bot ovozli xabarlarni o'qiy olishi uchun guruhda unga Admin huquqini bering yoki @BotFather da Group Privacy -> Turn Off qiling. Katta video/audiolarga guruhda reply qilib /matn yozilsa ham o'qiydi!</i>",
        kb
      );
      return;
    }

    if (data.startsWith("grp_toggle:")) {
      const field = data.split(":")[1];
      const s = getAdminSettings();
      const nextVal = !s[field];
      await updateAdminSettings({ [field]: nextVal });
      await ctx.answerCallbackQuery({ text: "Saqlandi ✅" });
      const updated = getAdminSettings();
      const kb = new InlineKeyboard()
        .text(
          `Guruhlarda ishlash: ${updated.groupsEnabled ? "Yoqiq ✅" : "O'chiq ❌"}`,
          "adm:grp_toggle:groupsEnabled"
        )
        .row()
        .text(
          `Voice avto-o'qish: ${updated.groupAutoVoice ? "Yoqiq ✅" : "Faqat /matn bilan"}`,
          "adm:grp_toggle:groupAutoVoice"
        )
        .row();
      if (ctx.me?.username) {
        kb.url("➕ Botni guruhga qo'shish", `https://t.me/${ctx.me.username}?startgroup=true`).row();
      }
      kb.text("⬅️ Orqaga", "adm:home");

      await safeEditOrReply(
        ctx,
        `👥 <b>Guruh sozlamalari yangilandi!</b>\n\n` +
          `• Guruh rejimi: <code>${updated.groupsEnabled ? "Faol ✅" : "O'chiq ❌"}</code>\n` +
          `• Ovozli xabarlar: <code>${updated.groupAutoVoice ? "Avtomatik matnga o'giriladi ✅" : "Faqat /matn deb reply qilinganda"}</code>`,
        kb
      );
      return;
    }

    if (data === "promos") {
      await ctx.answerCallbackQuery();
      const promos = getAdminSettings().promoCodes || {};
      const lines = Object.entries(promos).map(
        ([k, v]) => `• <code>${escapeHtml(k)}</code> — <b>${Number(v).toLocaleString("uz-UZ")} so'm</b>`
      );
      const kb = new InlineKeyboard()
        .text("➕ Yangi promokod", "adm:promo_add")
        .text("🗑 Tozalash", "adm:promo_clear")
        .row()
        .text("⬅️ Orqaga", "adm:home");
      await safeEditOrReply(
        ctx,
        `🎟 <b>Faol promokodlar:</b>\n\n${lines.join("\n") || "<i>Hozircha yo'q</i>"}`,
        kb
      );
      return;
    }

    if (data === "promo_add") {
      await ctx.answerCallbackQuery();
      ADMIN_WAIT_INPUT.set(ctx.chat.id, { action: "add_promo" });
      await safeEditOrReply(
        ctx,
        "🎟 <b>Yangi promokod va summani yozing:</b>\nMasalan: <code>BONUS10K 10000</code>",
        backKb
      );
      return;
    }

    if (data === "promo_clear") {
      await updateAdminSettings({ promoCodes: {} });
      await ctx.answerCallbackQuery({ text: "Tozalandi" });
      await safeEditOrReply(ctx, "🗑 Barcha promokodlar o'chirildi.", backKb);
      return;
    }

    if (data === "vocab") {
      await ctx.answerCallbackQuery();
      const words = await getCustomVocab();
      const kb = new InlineKeyboard()
        .text("➕ Yangi so'z/sheva qo'shish", "adm:vocab_add")
        .text("🗑 Tozalash", "adm:vocab_clear")
        .row()
        .text("⬅️ Orqaga", "adm:home");

      await safeEditOrReply(
        ctx,
        `📚 <b>Maxsus Lug'at va Sheva Atamalari (${words.length} ta):</b>\n\n` +
          (words.length ? `<code>${escapeHtml(words.join(", "))}</code>` : "<i>Bo'sh</i>"),
        kb
      );
      return;
    }

    if (data === "vocab_add") {
      await ctx.answerCallbackQuery();
      ADMIN_WAIT_INPUT.set(ctx.chat.id, { action: "add_vocab" });
      await safeEditOrReply(
        ctx,
        "➕ <b>Yangi ismlar, atamalar yoki sheva so'zlarini vergul bilan yozib yuboring:</b>\nMasalan: <code>Propeer, Aliyev, cho'chimang</code>",
        backKb
      );
      return;
    }

    if (data === "vocab_clear") {
      await clearCustomVocab();
      await ctx.answerCallbackQuery({ text: "Lug'at tozalandi" });
      await safeEditOrReply(ctx, "🗑 <b>Maxsus lug'at tozalandi.</b>", backKb);
      return;
    }

    if (data === "crm") {
      await ctx.answerCallbackQuery();
      const { html, kb } = await buildCrmListView();
      await safeEditOrReply(ctx, html, kb);
      return;
    }

    if (data === "crm_add") {
      await ctx.answerCallbackQuery();
      const kb = new InlineKeyboard()
        .text("amoCRM / Kommo", "adm:crm_type:amocrm")
        .row()
        .text("Bitrix24", "adm:crm_type:bitrix24")
        .row()
        .text("Universal REST API", "adm:crm_type:custom")
        .row()
        .text("⬅️ Orqaga", "adm:crm");
      await safeEditOrReply(
        ctx,
        "➕ <b>Qaysi CRM turini ulamoqchisiz?</b>\n\n" +
          "• <b>amoCRM / Kommo:</b> Qo'ng'iroq yozuvlarini API token orqali tortadi.\n" +
          "• <b>Bitrix24:</b> Incoming webhook URL orqali qo'ng'iroq audiolarini tortadi.\n" +
          "• <b>Universal REST API:</b> JSON massivda <code>audio_url</code> qaytaradigan istalgan CRM.",
        kb
      );
      return;
    }

    if (data.startsWith("crm_type:")) {
      const type = data.split(":")[1];
      await ctx.answerCallbackQuery();
      ADMIN_WAIT_INPUT.set(ctx.chat.id, { action: "crm_name", type });
      await safeEditOrReply(
        ctx,
        `📝 <b>CRM nomini kiriting</b> (<i>${escapeHtml(CRM_TYPE_LABELS[type] || type)}</i>):\nMasalan: <code>Asosiy Sales CRM</code>`,
        new InlineKeyboard().text("❌ Bekor qilish", "adm:crm")
      );
      return;
    }

    if (data.startsWith("crm_view:")) {
      const id = data.split(":")[1];
      const card = await buildCrmCardView(id);
      if (!card) {
        await ctx.answerCallbackQuery({ text: "CRM topilmadi", show_alert: true });
        return;
      }
      await ctx.answerCallbackQuery();
      await safeEditOrReply(ctx, card.html, card.kb);
      return;
    }

    if (data.startsWith("crm_test:")) {
      const id = data.split(":")[1];
      const crm = await getCrmById(id);
      if (!crm) {
        await ctx.answerCallbackQuery({ text: "CRM topilmadi", show_alert: true });
        return;
      }
      await ctx.answerCallbackQuery({ text: "Tekshirilmoqda..." });
      const res = await testCrmConnection(crm);
      await updateCrm(id, { lastSyncStatus: res.message }).catch(() => {});
      const card = await buildCrmCardView(id);
      await safeEditOrReply(
        ctx,
        `${res.ok ? "✅" : "⚠️"} <b>Tekshiruv natijasi:</b> ${escapeHtml(res.message)}\n\n${card.html}`,
        card.kb
      );
      return;
    }

    if (data.startsWith("crm_sync:")) {
      const id = data.split(":")[1];
      const crm = await getCrmById(id);
      if (!crm) {
        await ctx.answerCallbackQuery({ text: "CRM topilmadi", show_alert: true });
        return;
      }
      await ctx.answerCallbackQuery({ text: "Audiolar tortilmoqda..." });
      await safeEditOrReply(
        ctx,
        `⏳ <b>${escapeHtml(crm.name)}</b> dan audiolar tortib matnga aylantirilmoqda...\n<i>(Iltimos, kuting)</i>`,
        new InlineKeyboard().text("⬅️ CRM ro'yxati", "adm:crm")
      );
      try {
        const result = await syncCrmCalls(crm, {
          force: false,
          limit: 5,
          onTranscript: async (tr) => {
            if (typeof onCrmTranscript === "function") {
              await onCrmTranscript({ ...tr, notifyChatId: ctx.chat.id });
            }
          },
        });
        const card = await buildCrmCardView(id);
        const errNote = result.errors.length
          ? `\n⚠️ Xatolar: <code>${escapeHtml(result.errors.slice(0, 3).join("; ").slice(0, 250))}</code>`
          : "";
        await safeEditOrReply(
          ctx,
          `🔄 <b>Sinxronizatsiya yakunlandi!</b>\n` +
            `• Topilgan audiolar: <code>${result.found} ta</code>\n` +
            `• Matnga aylantirilgan: <code>${result.processed} ta</code>${errNote}\n\n${card.html}`,
          card.kb
        );
      } catch (err) {
        const card = await buildCrmCardView(id);
        await safeEditOrReply(
          ctx,
          `⚠️ <b>Sinxronizatsiya xatosi:</b> ${escapeHtml(err.message)}\n\n${card.html}`,
          card.kb
        );
      }
      return;
    }

    if (data.startsWith("crm_toggle:")) {
      const id = data.split(":")[1];
      const crm = await getCrmById(id);
      if (!crm) {
        await ctx.answerCallbackQuery({ text: "CRM topilmadi", show_alert: true });
        return;
      }
      await updateCrm(id, { autoSync: !crm.autoSync, notifyChatId: String(ctx.chat.id) });
      await ctx.answerCallbackQuery({
        text: !crm.autoSync ? "Avto-sinxron yoqildi ✅" : "Avto-sinxron o'chirildi",
      });
      const card = await buildCrmCardView(id);
      await safeEditOrReply(ctx, card.html, card.kb);
      return;
    }

    if (data.startsWith("crm_del:")) {
      const id = data.split(":")[1];
      await deleteCrm(id);
      await ctx.answerCallbackQuery({ text: "CRM o'chirildi" });
      const { html, kb } = await buildCrmListView();
      await safeEditOrReply(ctx, html, kb);
      return;
    }

    if (data === "crm_webhook" || data === "crm_webhook_regen") {
      const secret =
        data === "crm_webhook_regen" ? await rotateCrmWebhookSecret() : await getCrmWebhookSecret();
      await ctx.answerCallbackQuery({
        text: data === "crm_webhook_regen" ? "Yangi kalit yaratildi ✅" : undefined,
      });
      const base = (process.env.RENDER_EXTERNAL_URL || process.env.WEBHOOK_BASE_URL || `http://localhost:${process.env.PORT || 7860}`)
        .trim()
        .replace(/\/+$/, "");
      const endpoint = `${base}/api/crm/webhook`;
      const html =
        `🌐 <b>CRM Webhook API (Push rejimi)</b>\n\n` +
        `Istalgan CRM ushbu manzilga audio havola yuborib, matn olishi mumkin:\n\n` +
        `• <b>URL:</b> <code>${escapeHtml(endpoint)}</code>\n` +
        `• <b>Method:</b> <code>POST</code>\n` +
        `• <b>Header:</b> <code>X-API-Key: ${escapeHtml(secret)}</code>\n\n` +
        `<b>JSON namuna:</b>\n` +
        `<code>{"audio_url":"https://site.com/call.mp3","source":"MyCRM","call_id":"101","notify_chat_id":${ctx.chat.id}}</code>`;
      const kb = new InlineKeyboard()
        .text("♻️ Kalitni yangilash", "adm:crm_webhook_regen")
        .row()
        .text("⬅️ CRM ro'yxati", "adm:crm");
      await safeEditOrReply(ctx, html, kb);
      return;
    }

    if (data === "crm_history") {
      await ctx.answerCallbackQuery();
      const history = await getCrmHistory(8);
      const lines = history.map(
        (h, i) =>
          `<b>${i + 1}. ${escapeHtml(h.source)}</b> (<code>${escapeHtml(h.callId)}</code>)\n` +
          (h.phone ? `   • Tel: <code>${escapeHtml(h.phone)}</code>\n` : "") +
          `   • <i>${escapeHtml(String(h.preview || "").slice(0, 180))}</i>`
      );
      await safeEditOrReply(
        ctx,
        `📜 <b>So'nggi CRM transkriptlar (${history.length} ta):</b>\n\n${lines.join("\n\n") || "<i>Hozircha yo'q</i>"}`,
        new InlineKeyboard().text("⬅️ CRM ro'yxati", "adm:crm")
      );
      return;
    }

    if (data === "broadcast") {
      await ctx.answerCallbackQuery();
      ADMIN_WAIT_INPUT.set(ctx.chat.id, { action: "broadcast" });
      await safeEditOrReply(
        ctx,
        "📢 <b>Ommaviy xabar (Rassilka)</b>\n\nBarcha foydalanuvchilarga yuboriladigan xabar matnini yozing:",
        backKb
      );
      return;
    }

    if (data.startsWith("set:")) {
      const field = data.slice(4);
      await ctx.answerCallbackQuery();
      ADMIN_WAIT_INPUT.set(ctx.chat.id, { action: `set:${field}` });

      const prompts = {
        groqApiKey: "🔑 Yangi <b>LPU (Groq gsk_...)</b> API kalitini yuboring:",
        geminiApiKey: "🔑 Yangi <b>Audio AI (Google AQ... yoki AIza...)</b> API kalitini yuboring:",
        geminiModel: "🧠 Yangi <b>Audio AI model</b> nomini yuboring (masalan: <code>gemini-4-hydrogen</code> yoki <code>gemini-2.5-flash</code>):",
        hfToken: "🔑 Yangi <b>HF (hf_...)</b> tokenni yuboring:",
        aiBrandName: "🏷 Bot uchun yangi <b>Brend nomini</b> yozing (masalan: <code>Aliyev AI</code>):",
        adminPassword: "🔐 Admin panel uchun yangi <b>maxfiy parolni</b> yozing:",
        pricePerMinute: "💵 1 daqiqa audio narxini so'mda kiriting (masalan: <code>285</code> yoki bepul qilish uchun <code>0</code>):",
        starterBalance: "🎁 Yangi foydalanuvchilarga beriladigan boshlang'ich bonus balansni kiriting (masalan: <code>6000</code>):",
        paymentCardInfo: "💳 Mijozlar pul o'tkazadigan <b>Karta raqami va Ism-familiyani</b> kiriting (masalan: <code>8600 1234 5678 9012 — Aliyev A.</code>):",
        usdToUzsRate: "💱 <b>1 AQSh dollari ($)</b> necha so'm bo'lishini kiriting (masalan: <code>12900</code>):",
        geminiAudioInputPer1M: "⚙️ Google Gemini <b>1M Audio kirish tokeni</b> narxini USD ($) da kiriting (standart: <code>1.00</code>):",
        geminiTextInputPer1M: "⚙️ Google Gemini <b>1M Matn kirish tokeni</b> narxini USD ($) da kiriting (standart: <code>0.30</code>):",
        geminiOutputPer1M: "⚙️ Google Gemini <b>1M Javob (Output) tokeni</b> narxini USD ($) da kiriting (standart: <code>2.50</code>):",
        groqLlmInputPer1M: "⚙️ Groq Llama 70B <b>1M kirish tokeni</b> narxini USD ($) da kiriting (standart: <code>0.59</code>):",
        groqLlmOutputPer1M: "⚙️ Groq Llama 70B <b>1M chiqish tokeni</b> narxini USD ($) da kiriting (standart: <code>0.79</code>):",
        groqWhisperV3PerHour: "⚙️ Groq Whisper Large-v3 <b>1 soatlik audio</b> narxini USD ($) da kiriting (standart: <code>0.111</code>):",
        groqWhisperTurboPerHour: "⚙️ Groq Whisper v3-Turbo <b>1 soatlik audio</b> narxini USD ($) da kiriting (standart: <code>0.04</code>):",
      };

      const targetBack = FLOAT_RATE_FIELDS.has(field)
        ? new InlineKeyboard().text("⬅️ Harajatlarga qaytish", field === "usdToUzsRate" ? "adm:costs" : "adm:costs_rates")
        : backKb;

      await safeEditOrReply(ctx, prompts[field] || `Yangi qiymatni kiriting (${field}):`, targetBack);
    }
  });
}
