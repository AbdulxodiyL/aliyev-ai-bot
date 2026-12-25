import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIO_DIR = path.join(__dirname, "testset", "audio");
const SENTENCES = path.join(__dirname, "sentences_uz.txt");
const REFS_OUT = path.join(__dirname, "testset", "references.json");
const CUSTOM_REFS = path.join(__dirname, "testset", "custom_references.json");
const AUDIO_EXTS = new Set([".mp3", ".wav", ".ogg", ".oga", ".m4a", ".aac", ".flac", ".opus", ".mp4", ".webm"]);

async function main() {
  await fs.mkdir(AUDIO_DIR, { recursive: true });

  const sentenceLines = (await fs.readFile(SENTENCES, "utf-8"))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [tag, ...rest] = l.split("|");
      return { tag: tag.trim(), text: rest.join("|").trim() };
    });

  let custom = [];
  try {
    custom = JSON.parse(await fs.readFile(CUSTOM_REFS, "utf-8"));
  } catch {}

  const files = (await fs.readdir(AUDIO_DIR)).filter((f) => AUDIO_EXTS.has(path.extname(f).toLowerCase())).sort();
  const refs = [];
  const unmatched = [];

  for (const f of files) {
    const custom1 = custom.find((c) => c.file === f);
    if (custom1) {
      refs.push({ file: f, tag: custom1.tag || "custom", text: custom1.text });
      continue;
    }
    const m = path.parse(f).name.match(/^(\d+)/);
    const idx = m ? parseInt(m[1], 10) : 0;
    if (idx >= 1 && idx <= sentenceLines.length) {
      refs.push({ file: f, tag: sentenceLines[idx - 1].tag, text: sentenceLines[idx - 1].text });
    } else {
      unmatched.push(f);
    }
  }

  await fs.writeFile(REFS_OUT, JSON.stringify(refs, null, 2), "utf-8");

  const have = new Set(refs.map((r) => r.text));
  const missing = sentenceLines
    .map((s, i) => ({ n: i + 1, ...s }))
    .filter((s) => !have.has(s.text));

  console.log(`✅ ${refs.length} ta audio matn bilan bog'landi -> eval/testset/references.json`);
  if (unmatched.length) {
    console.log(`⚠ Raqamga mos kelmagan fayllar (nomi 001.m4a kabi bo'lsin yoki custom_references.json ga yozing): ${unmatched.join(", ")}`);
  }
  console.log(`ℹ Hali yozilmagan gaplar: ${missing.length} ta (jami ${sentenceLines.length})`);
  if (missing.length && refs.length < 20) {
    console.log("   Birinchi yozilmaganlari:");
    for (const s of missing.slice(0, 5)) console.log(`   ${String(s.n).padStart(3, "0")}  [${s.tag}] ${s.text}`);
  }
  if (refs.length < 20) {
    console.log("⚠ Ishonchli natija uchun kamida 20–30 ta gap yozing (hammasi — 52 ta).");
  }
}

main().catch((e) => {
  console.error("❌", e.message);
  process.exit(1);
});
