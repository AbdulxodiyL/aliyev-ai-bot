import fs from "node:fs/promises";
import path from "node:path";
import { ROOT_DIR } from "./config.js";

const VOCAB_FILE = path.join(ROOT_DIR, "custom_vocab.json");

const DEFAULT_VOCAB = [
  "Aliyev AI",
  "Aliyev",
  "software engineer",
  "TTS",
  "STT",
  "Telegram bot",
  "Node.js",
  "AI",
];

export async function getCustomVocab() {
  try {
    const raw = await fs.readFile(VOCAB_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    await saveCustomVocab(DEFAULT_VOCAB);
  }
  return DEFAULT_VOCAB;
}

export async function saveCustomVocab(words) {
  const unique = [...new Set(words.map((w) => w.trim()).filter(Boolean))];
  await fs.writeFile(VOCAB_FILE, JSON.stringify(unique, null, 2), "utf-8");
  return unique;
}

export async function addCustomVocabWords(newWordsInput) {
  const current = await getCustomVocab();
  const incoming = newWordsInput
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return saveCustomVocab([...current, ...incoming]);
}

export async function clearCustomVocab() {
  await fs.writeFile(VOCAB_FILE, JSON.stringify([], null, 2), "utf-8");
  return [];
}
