import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, ".env") });

const SPACE_NAME = "kamol-aka-ai-bot";

const SECRET_KEYS_TO_SYNC = [
  "AI_BRAND_NAME",
  "BOT_TOKEN",
  "STT_PROVIDER",
  "HF_TOKEN",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "HF_STT_MODEL",
  "LOCAL_ONNX_MODEL",
  "ENABLE_TEXT_POLISH",
  "TELEGRAM_API_ID",
  "TELEGRAM_API_HASH",
  "KAGGLE_USERNAME",
  "KAGGLE_KEY",
];

// Faqat toza dastur kodlari yuklanadi (maxfiy .env va kaggle.json aslo kodga qo'shilmaydi!)
const FILES_TO_DEPLOY = [
  "Dockerfile",
  "package.json",
  "src/config.js",
  "src/audioUtils.js",
  "src/uzbekPhonetics.js",
  "src/translit.js",
  "src/vocabStore.js",
  "src/exporters.js",
  "src/mtprotoDownloader.js",
  "src/taskQueue.js",
  "src/healthServer.js",
  "src/sttEngine.js",
  "src/bot.js",
  "training/kaggle_auto_launcher.js",
  "training/kaggle_train_script.py",
];

function buildSpaceReadme(brandName) {
  return `---
title: ${brandName} AI Bot
emoji: 🎙️
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 7860
pinned: false
---

# 🎙️ ${brandName} AI — 24/7 Cloud Telegram Bot Server

O'zbek tilidagi 2 GB gacha audio va videolarni toza matnga aylantiruvchi sun'iy intellekt serveri.
`;
}

async function setSpaceSecret(spaceRepoId, hfToken, key, value) {
  if (!value) return;
  const resp = await fetch(`https://huggingface.co/api/spaces/${spaceRepoId}/secrets`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${hfToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ key, value: String(value) }),
  });
  if (!resp.ok) {
    const errTxt = await resp.text();
    console.warn(`⚠️ Secret (${key}) yozishda eslatma (${resp.status}): ${errTxt.slice(0, 140)}`);
  }
}

async function main() {
  const hfToken = (process.env.HF_TOKEN || "").trim();
  const brandName = (process.env.AI_BRAND_NAME || "Kamol Aka").trim();

  if (!hfToken) {
    throw new Error(".env faylida HF_TOKEN topilmadi!");
  }

  console.log("🔑 [1/4] Hugging Face akkauntingiz tekshirilmoqda...");
  const whoResp = await fetch("https://huggingface.co/api/whoami-v2", {
    headers: { Authorization: `Bearer ${hfToken}` },
  });
  if (!whoResp.ok) {
    throw new Error(`HF_TOKEN xato (${whoResp.status})`);
  }
  const who = await whoResp.json();
  const username = who.name;
  const spaceRepoId = `${username}/${SPACE_NAME}`;

  console.log(`☁️  [2/4] 24/7 Docker Cloud Server yaratilmoqda: ${spaceRepoId} ...`);
  const createResp = await fetch("https://huggingface.co/api/repos/create", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${hfToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: SPACE_NAME,
      type: "space",
      sdk: "docker",
      private: false,
    }),
  });

  if (!createResp.ok && createResp.status !== 409) {
    const errTxt = await createResp.text();
    throw new Error(`Space yaratishda xato (${createResp.status}): ${errTxt}`);
  }

  console.log("🔒 [3/4] Maxfiy kalitlar shifrlangan Space Secrets xazinasiga joylanmoqda...");
  for (const key of SECRET_KEYS_TO_SYNC) {
    const val = (process.env[key] || "").trim();
    if (val) {
      await setSpaceSecret(spaceRepoId, hfToken, key, val);
    }
  }

  console.log("📦 [4/4] Bot kodlari va Dockerfile bulut serverga yuklanmoqda...");
  const ndjsonLines = [
    JSON.stringify({
      key: "header",
      value: { summary: `Deploy 24/7 ${brandName} AI Telegram Bot Server` },
    }),
    JSON.stringify({
      key: "file",
      value: {
        content: buildSpaceReadme(brandName),
        path: "README.md",
        encoding: "utf-8",
      },
    }),
  ];

  for (const relPath of FILES_TO_DEPLOY) {
    const absPath = path.join(__dirname, relPath);
    const content = await fs.readFile(absPath, "utf-8");
    ndjsonLines.push(
      JSON.stringify({
        key: "file",
        value: {
          content,
          path: relPath.replace(/\\/g, "/"),
          encoding: "utf-8",
        },
      })
    );
  }

  const commitResp = await fetch(
    `https://huggingface.co/api/spaces/${spaceRepoId}/commit/main`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hfToken}`,
        "Content-Type": "application/x-ndjson",
      },
      body: ndjsonLines.join("\n"),
    }
  );

  if (!commitResp.ok) {
    const errTxt = await commitResp.text();
    throw new Error(`Kodlarni yuklashda xato (${commitResp.status}): ${errTxt}`);
  }

  const spaceUrl = `https://huggingface.co/spaces/${spaceRepoId}`;
  const directAppUrl = `https://${username.toLowerCase()}-${SPACE_NAME}.hf.space`;

  console.log("\n==============================================================");
  console.log("🎉 MUVAFFAQIYATLI! 24/7 BULUT SERVERINGIZ ISHGA TUSHDI!");
  console.log("==============================================================");
  console.log(`☁️  Server boshqaruv paneli: ${spaceUrl}`);
  console.log(`🌐 Jonli status veb-sahifasi: ${directAppUrl}`);
  console.log("\n⚠️ MUHIM ESLATMA:");
  console.log("   Taxminan 1.5 - 2 daqiqada bulutdagi Docker server 'Running' bo'ladi.");
  console.log("   To'qnashuv (409 Conflict) bo'lmasligi uchun noutbukingizdagi lokal botni");
  console.log("   to'xtatib, noutbukingizni bemalol o'chirib qo'yishingiz mumkin —");
  console.log("   bot endi 24/7 kechayu kunduz bulutda o'zi ishlaydi!");
  console.log("==============================================================\n");
}

main().catch((err) => {
  console.error("❌ Deploy xatosi:", err.message);
  process.exit(1);
});
