import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { config } from "./config.js";

const require = createRequire(import.meta.url);

let clientPromise = null;

export function isMtprotoConfigured() {
  return Boolean(config.telegramApiId > 0 && config.telegramApiHash);
}

async function getMtprotoClient() {
  if (!isMtprotoConfigured()) {
    throw new Error(
      "2 GB gacha fayl yuklash uchun .env fayliga TELEGRAM_API_ID va TELEGRAM_API_HASH kiritilishi kerak."
    );
  }

  if (!clientPromise) {
    clientPromise = (async () => {
      const { TelegramClient, Api } = require("telegram");
      const { StringSession } = require("telegram/sessions");

      let savedSession = "";
      try {
        savedSession = (await fs.readFile(config.sessionFile, "utf-8")).trim();
      } catch {}

      const session = new StringSession(savedSession);
      const useCloudWss = Boolean(process.env.SPACE_ID || process.env.MTPROTO_USE_WSS === "true");
      const client = new TelegramClient(
        session,
        config.telegramApiId,
        config.telegramApiHash,
        {
          connectionRetries: 5,
          useWSS: useCloudWss,
        }
      );

      try {
        client.setLogLevel("warn");
      } catch {}

      await client.start({
        botAuthToken: config.botToken,
      });

      const newSessionStr = client.session.save();
      if (newSessionStr && newSessionStr !== savedSession) {
        await fs.writeFile(config.sessionFile, newSessionStr, "utf-8").catch(() => {});
      }

      console.log("✅ MTProto 2GB Downloader ulandi!");
      return { client, Api };
    })().catch((err) => {
      clientPromise = null;
      throw err;
    });
  }

  return clientPromise;
}

/**
 * 2 GB gacha bo'lgan har qanday Telegram video/audio/hujjatni
 * RAM'ni to'ldirmasdan to'g'ridan-to'g'ri diskka ko'chirib oladi.
 */
export async function downloadLargeMediaMtproto({
  chatId,
  messageId,
  destPath,
  expectedSize = 0,
  onProgress = null,
}) {
  const { client, Api } = await getMtprotoClient();

  let targetMsg = null;
  const chatIdStr = String(chatId);

  // 1. Shaxsiy chat va oddiy guruhlar uchun global MessageID orqali olish
  if (!chatIdStr.startsWith("-100")) {
    try {
      const res = await client.invoke(
        new Api.messages.GetMessages({
          id: [new Api.InputMessageID({ id: Number(messageId) })],
        })
      );
      if (res?.messages?.length && res.messages[0]?.media) {
        targetMsg = res.messages[0];
      }
    } catch {}
  }

  // 2. Supergruppa, kanal yoki zaxira usul
  if (!targetMsg) {
    const msgs = await client.getMessages(chatId, { ids: [Number(messageId)] });
    if (msgs?.length && msgs[0]?.media) {
      targetMsg = msgs[0];
    }
  }

  if (!targetMsg || !targetMsg.media) {
    throw new Error("MTProto orqali media xabarni topib bo'lmadi.");
  }

  let lastReportTime = 0;

  await client.downloadMedia(targetMsg, {
    outputFile: destPath,
    workers: 4,
    progressCallback: (downloaded, total) => {
      if (!onProgress) return;
      const now = Date.now();
      if (now - lastReportTime < 2500) return; // Telegram flood limitiga tushmaslik uchun har 2.5s da yangilash
      lastReportTime = now;

      const dlNum = Number(downloaded?.toString?.() ?? downloaded ?? 0);
      const totNum = Number(total?.toString?.() ?? total ?? 0) || expectedSize;
      if (totNum > 0) {
        const pct = Math.min(99, Math.round((dlNum / totNum) * 100));
        const dlMb = (dlNum / (1024 * 1024)).toFixed(1);
        const totMb = (totNum / (1024 * 1024)).toFixed(1);
        onProgress({ percent: pct, downloadedMb: dlMb, totalMb: totMb });
      }
    },
  });

  return destPath;
}
