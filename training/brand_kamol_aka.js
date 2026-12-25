import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "../.env") });

const HF_TOKEN = (process.env.HF_TOKEN || "").trim();
const OLD_REPO = "uzbek-kotib-whisper-v1";
const NEW_REPO = "kamol-aka-uzbek-ai-v1";

const MODEL_CARD_MD = `---
language:
- uz
license: apache-2.0
library_name: transformers
tags:
- whisper
- automatic-speech-recognition
- uzbek
- kamol-aka
- speech-to-text
pipeline_tag: automatic-speech-recognition
---

# 🎙️ Kamol Aka AI (v1.0) — O'zbek Nutqini Matnga Aylantiruvchi Sun'iy Intellekt

**Kamol Aka AI** — o'zbek tilidagi audio, ovozli xabarlar, suhbatlar va kinolarni yuqori aniqlikda toza o'zbek lotin matniga aylantirish (Speech-to-Text / ASR) uchun maxsus o'qitilgan sun'iy intellekt modeli.

- **Muallif:** Abdulxodiy
- **Asosiy arxitektura:** Whisper Large-v3-Turbo (Fine-tuned for Uzbek)
- **Til:** O'zbek tili (\`uz\`)
- **Qo'llab-quvvatlanadigan formatlar:** PyTorch / Transformers & Faster-Whisper (\`faster_whisper_int8\`)
`;

async function main() {
  if (!HF_TOKEN) {
    throw new Error(".env faylida HF_TOKEN topilmadi!");
  }

  const whoResp = await fetch("https://huggingface.co/api/whoami-v2", {
    headers: { Authorization: `Bearer ${HF_TOKEN}` },
  });
  if (!whoResp.ok) {
    throw new Error(`Hugging Face ulanish xatosi (${whoResp.status})`);
  }
  const who = await whoResp.json();
  const user = who.name;

  const oldFull = `${user}/${OLD_REPO}`;
  const newFull = `${user}/${NEW_REPO}`;

  console.log(`🔍 Hugging Face profilingiz tekshirilmoqda: ${user}`);

  // Agar eski nomdagi repo mavjud bo'lsa, uni Kamol Aka nomiga o'zgartiramiz
  const moveResp = await fetch("https://huggingface.co/api/repos/move", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${HF_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      fromRepo: oldFull,
      toRepo: newFull,
      type: "model",
    }),
  });

  if (moveResp.ok) {
    console.log(`✅ Model nomi rasman o'zgartirildi: ${oldFull} -> ${newFull}`);
  } else {
    // Agar yangi repo hali yo'q bo'lsa yaratib qo'yamiz
    await fetch("https://huggingface.co/api/repos/create", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${HF_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: NEW_REPO,
        type: "model",
        private: false,
      }),
    }).catch(() => {});
  }

  // Rasmiy "Kamol Aka AI" Model Card (README.md) pasportini yuklaymiz
  const uploadUrl = `https://huggingface.co/api/models/${newFull}/commit/main`;
  const commitBody =
    JSON.stringify({
      key: "header",
      value: { summary: "Add official Kamol Aka AI Model Card" },
    }) +
    "\n" +
    JSON.stringify({
      key: "file",
      value: {
        content: MODEL_CARD_MD,
        path: "README.md",
        encoding: "utf-8",
      },
    });

  const commitResp = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${HF_TOKEN}`,
      "Content-Type": "application/x-ndjson",
    },
    body: commitBody,
  });

  if (commitResp.ok) {
    console.log(`🎉 Rasmiy "Kamol Aka AI" pasporti o'rnatildi!`);
    console.log(`🔗 Model sahifasi: https://huggingface.co/${newFull}`);
  } else {
    console.log(`ℹ️ Model sahifasi: https://huggingface.co/${newFull}`);
  }
}

main().catch((err) => {
  console.error("❌ Xato:", err.message);
  process.exit(1);
});
