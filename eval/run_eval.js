import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { config } from "../src/config.js";
import { extractCleanAudio } from "../src/audioUtils.js";
import { transcribeAudioFile } from "../src/sttEngine.js";
import { wer, cer, digitAccuracy } from "./wer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIO_DIR = path.join(__dirname, "testset", "audio");
const REFS = path.join(__dirname, "testset", "references.json");
const REPORT_DIR = path.join(__dirname, "reports");

function parseArgs() {
  const args = { engine: "", label: "", limit: 0 };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--engine") args.engine = (argv[++i] || "").toLowerCase();
    else if (argv[i] === "--label") args.label = argv[++i] || "";
    else if (argv[i] === "--limit") args.limit = Number(argv[++i] || 0);
  }
  return args;
}

const pct = (x) => (x * 100).toFixed(1) + "%";

async function main() {
  const args = parseArgs();
  if (args.engine) config.sttProvider = args.engine;
  const engine = config.sttProvider;

  let refs = [];
  try {
    refs = JSON.parse(await fs.readFile(REFS, "utf-8"));
  } catch {
    console.error("❌ references.json topilmadi. Avval: npm run eval:prepare");
    process.exit(1);
  }
  if (args.limit > 0) refs = refs.slice(0, args.limit);
  if (!refs.length) {
    console.error("❌ Test to'plami bo'sh. eval/testset/audio/ ichiga 001.m4a, 002.m4a ... qo'shing.");
    process.exit(1);
  }

  await fs.mkdir(REPORT_DIR, { recursive: true });
  const tmpDir = path.join(config.tempDir, "eval_tmp");
  await fs.mkdir(tmpDir, { recursive: true });

  console.log(`\n🧪 Kamol Aka AI o'lchov: dvigatel="${engine}", model="${config.hfSttModel}", gaplar=${refs.length}\n`);

  const rows = [];
  for (let i = 0; i < refs.length; i++) {
    const r = refs[i];
    const raw = path.join(AUDIO_DIR, r.file);
    const flac = path.join(tmpDir, `${path.parse(r.file).name}.flac`);
    process.stdout.write(`[${i + 1}/${refs.length}] ${r.file} ... `);
    try {
      await extractCleanAudio(raw, flac);
      const res = await transcribeAudioFile(flac);
      const hyp = res.polishedText || res.rawText || "";
      const w = wer(r.text, hyp);
      const c = cer(r.text, hyp);
      const d = digitAccuracy(r.text, hyp);
      rows.push({ ...r, hyp, w, c, d, ok: true });
      console.log(`WER ${pct(w.rate)}`);
    } catch (err) {
      rows.push({ ...r, hyp: "", ok: false, error: err.message });
      console.log(`XATO: ${err.message.split("\n")[0]}`);
    } finally {
      await fs.rm(flac, { force: true }).catch(() => {});
    }
  }

  const good = rows.filter((r) => r.ok);
  const sum = (arr, f) => arr.reduce((a, x) => a + f(x), 0);
  const totWerErr = sum(good, (r) => r.w.errors);
  const totWerN = sum(good, (r) => r.w.N);
  const totCerErr = sum(good, (r) => r.c.errors);
  const totCerN = sum(good, (r) => r.c.N);
  const digRows = good.filter((r) => r.d);
  const digTotal = sum(digRows, (r) => r.d.total);
  const digHit = sum(digRows, (r) => r.d.hit);

  const overall = {
    files: good.length,
    failed: rows.length - good.length,
    WER: totWerN ? totWerErr / totWerN : 0,
    CER: totCerN ? totCerErr / totCerN : 0,
    digitAccuracy: digTotal ? digHit / digTotal : null,
  };

  const byTag = {};
  for (const r of good) {
    const t = (byTag[r.tag] ||= { files: 0, err: 0, n: 0 });
    t.files++;
    t.err += r.w.errors;
    t.n += r.w.N;
  }

  console.log("\n================ NATIJA ================");
  console.log(`Fayllar: ${overall.files} (xato: ${overall.failed})`);
  console.log(`WER (so'z xatosi):      ${pct(overall.WER)}   <- past bo'lsa yaxshi`);
  console.log(`CER (harf xatosi):      ${pct(overall.CER)}`);
  if (overall.digitAccuracy !== null) console.log(`Raqam aniqligi:         ${pct(overall.digitAccuracy)}   <- yuqori bo'lsa yaxshi`);
  console.log("\nTur bo'yicha WER:");
  for (const [tag, t] of Object.entries(byTag)) {
    console.log(`  ${tag.padEnd(8)} ${pct(t.n ? t.err / t.n : 0).padStart(7)}   (${t.files} ta gap)`);
  }

  const worst = [...good].sort((a, b) => b.w.rate - a.w.rate).slice(0, 5);
  console.log("\nEng yomon 5 ta gap:");
  for (const r of worst) {
    console.log(`  ${r.file} [${r.tag}] WER ${pct(r.w.rate)}`);
    console.log(`    kutilgan: ${r.w.refNorm}`);
    console.log(`    eshitilgan: ${r.w.hypNorm}`);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const label = args.label || engine;
  const reportPath = path.join(REPORT_DIR, `${stamp}_${label.replace(/\W+/g, "_")}.json`);
  await fs.writeFile(
    reportPath,
    JSON.stringify(
      {
        date: new Date().toISOString(),
        label,
        engine,
        model: config.hfSttModel,
        overall,
        byTag: Object.fromEntries(Object.entries(byTag).map(([k, t]) => [k, { files: t.files, WER: t.n ? t.err / t.n : 0 }])),
        rows: rows.map((r) => ({
          file: r.file,
          tag: r.tag,
          ref: r.text,
          hyp: r.hyp,
          wer: r.w?.rate,
          cer: r.c?.rate,
          error: r.error,
        })),
      },
      null,
      2
    ),
    "utf-8"
  );

  const historyPath = path.join(REPORT_DIR, "history.csv");
  const header = "date,label,engine,model,files,WER,CER,digitAccuracy\n";
  let exists = true;
  try {
    await fs.access(historyPath);
  } catch {
    exists = false;
  }
  const line = [
    new Date().toISOString(),
    JSON.stringify(label),
    engine,
    config.hfSttModel,
    overall.files,
    (overall.WER * 100).toFixed(2),
    (overall.CER * 100).toFixed(2),
    overall.digitAccuracy === null ? "" : (overall.digitAccuracy * 100).toFixed(2),
  ].join(",");
  await fs.appendFile(historyPath, (exists ? "" : header) + line + "\n", "utf-8");

  console.log(`\n💾 Hisobot: ${reportPath}`);
  console.log(`📈 Tarix (har yaxshilanish bilan solishtirish uchun): ${historyPath}`);
  process.exit(0);
}

main().catch((e) => {
  console.error("❌", e);
  process.exit(1);
});
