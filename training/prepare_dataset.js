import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import ffmpegStatic from "ffmpeg-static";
import { transcribeAudioFile } from "../src/sttEngine.js";

/**
 * KINO VA AUDIOLARNI KESIB, AVTOMATIK MATNLASHTIRIB DATASET YASOVCHI SKRIPT (100% BEPUL)
 * Ishlatish:
 *   1. 'training/raw_media/' papkasiga o'zbekcha kino (.mp4) yoki audiolarni (.mp3/.wav/.ogg) tashlang.
 *   2. Terminalda: node training/prepare_dataset.js
 *      - Agar yonida .srt subtitri bo'lsa -> 100% subtitr bo'yicha kesadi.
 *      - Agar .srt subtitri bo'lmasa -> 15 soniyalik bo'laklarga kesib, ClearVoice AI orqali
 *        har bir bo'lakning o'zbekcha gapini avtomatik yozib beradi!
 *   3. Hosil bo'lgan 'training/dataset/metadata.csv' ni tekshirib, 'training/dataset' papkasini
 *      'dataset.zip' qilib Google Colab yoki Kaggle'ga yuklaysiz!
 */

const FFMPEG_BIN = ffmpegStatic || "ffmpeg";
const RAW_DIR = path.resolve("training/raw_media");
const DATASET_DIR = path.resolve("training/dataset");
const CLIPS_DIR = path.join(DATASET_DIR, "clips");

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG_BIN, args, { windowsHide: true });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`FFmpeg code ${code}`))));
  });
}

function parseSrtTime(ts) {
  const clean = ts.trim().replace(",", ".");
  const [h, m, s] = clean.split(":");
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
}

function parseSrt(content) {
  const blocks = content.trim().split(/\r?\n\s*\r?\n/);
  const items = [];
  for (const b of blocks) {
    const lines = b.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const tIdx = lines[0].includes("-->") ? 0 : lines[1].includes("-->") ? 1 : -1;
    if (tIdx === -1) continue;
    const [startStr, endStr] = lines[tIdx].split("-->");
    const start = parseSrtTime(startStr);
    const end = parseSrtTime(endStr);
    const dur = end - start;
    const text = lines.slice(tIdx + 1).join(" ").replace(/<[^>]+>/g, "").trim();
    if (text && dur >= 1.0 && dur <= 29.0) {
      items.push({ start, dur, text });
    }
  }
  return items;
}

function csvEscape(val) {
  const s = String(val).replace(/"/g, '""');
  return `"${s}"`;
}

async function main() {
  await fs.mkdir(RAW_DIR, { recursive: true });
  await fs.mkdir(CLIPS_DIR, { recursive: true });

  const allFiles = await fs.readdir(RAW_DIR);
  const mediaExts = new Set([".mp4", ".mkv", ".mov", ".mp3", ".wav", ".m4a", ".ogg"]);
  const mediaFiles = allFiles.filter((f) => mediaExts.has(path.extname(f).toLowerCase()));

  if (mediaFiles.length === 0) {
    console.log(`[!] '${RAW_DIR}' papkasi bo'sh!`);
    console.log("U yerga o'zbekcha kinolar (.mp4) yoki audiolarni (.mp3) tashlab qaytadan ishga tushiring.");
    return;
  }

  const rows = ["file_name,sentence"];

  for (const file of mediaFiles) {
    const fullPath = path.join(RAW_DIR, file);
    const stem = path.parse(file).name;
    const safePrefix = stem.replace(/[^a-zA-Z0-9_]/g, "_");
    const srtPath = path.join(RAW_DIR, `${stem}.srt`);

    let hasSrt = false;
    try {
      await fs.access(srtPath);
      hasSrt = true;
    } catch {}

    if (hasSrt) {
      console.log(`[+] Subtitr topildi: ${file} + ${stem}.srt`);
      const srtContent = await fs.readFile(srtPath, "utf-8");
      const entries = parseSrt(srtContent);
      for (let i = 0; i < entries.length; i++) {
        const { start, dur, text } = entries[i];
        const clipName = `${safePrefix}_${String(i).padStart(4, "0")}.flac`;
        const clipPath = path.join(CLIPS_DIR, clipName);
        await runFfmpeg([
          "-y", "-ss", start.toFixed(3), "-t", dur.toFixed(3),
          "-i", fullPath, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "flac", clipPath,
        ]);
        rows.push(`${csvEscape(`clips/${clipName}`)},${csvEscape(text)}`);
      }
    } else {
      console.log(`[*] Subtitr yo'q -> 15 soniyalik bo'laklarga kesib, AI orqali qoralama matn yozilmoqda: ${file}`);
      const pattern = path.join(CLIPS_DIR, `${safePrefix}_%04d.flac`);
      await runFfmpeg([
        "-y", "-i", fullPath, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "flac",
        "-f", "segment", "-segment_time", "15", pattern,
      ]);
      const clips = (await fs.readdir(CLIPS_DIR))
        .filter((c) => c.startsWith(`${safePrefix}_`) && c.endsWith(".flac"))
        .sort();

      for (const c of clips) {
        const clipFullPath = path.join(CLIPS_DIR, c);
        let autoText = "";
        try {
          const res = await transcribeAudioFile(clipFullPath);
          autoText = res.polishedText || res.rawText || "";
          console.log(`   ✔ ${c} -> ${autoText.slice(0, 70)}`);
        } catch (err) {
          console.warn(`   ⚠ ${c} xato: ${err.message}`);
        }
        if (autoText) {
          rows.push(`${csvEscape(`clips/${c}`)},${csvEscape(autoText)}`);
        }
      }
    }
  }

  const csvPath = path.join(DATASET_DIR, "metadata.csv");
  await fs.writeFile(csvPath, rows.join("\n") + "\n", "utf-8");
  console.log(`\n✅ Tayyor! Jami ${rows.length - 1} ta audio-matn juftligi yaratildi: ${csvPath}`);
  console.log("👉 Endi metadata.csv dagi gaplarni bir qator ko'zdan kechirib, 'training/dataset' papkasini 'dataset.zip' qiling!");
}

main();
