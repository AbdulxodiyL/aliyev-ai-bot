import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import readline from "node:readline";

import { config, ROOT_DIR } from "./config.js";
import { convertTo16kWav } from "./audioUtils.js";
import {
  pushTrainingKernel,
  getKernelStatusData,
  getKernelLogTail,
} from "../training/kaggle_auto_launcher.js";

const execFileAsync = promisify(execFile);
const MODELS_DIR = path.join(ROOT_DIR, "models");

const state = {
  status: "idle", // idle | booting | exporting_onnx | downloading | ready | error
  runtime: null, // "faster-whisper-int8" | "nodejs-onnx-q8"
  statusDetail: "Ishga tushirilmoqda...",
  error: null,
  initPromise: null,
  // faster-whisper worker
  pyProc: null,
  pendingReqs: new Map(),
  // nodejs onnx pipeline
  onnxTranscriber: null,
  readyListeners: [],
};

export function getKamolAiState() {
  return {
    status: state.status,
    runtime: state.runtime,
    modelRepo: config.hfSttModel,
    detail: state.statusDetail,
    error: state.error,
  };
}

export function onKamolAiReady(cb) {
  if (state.status === "ready") {
    cb(getKamolAiState());
  } else {
    state.readyListeners.push(cb);
  }
}

function notifyReady() {
  const snap = getKamolAiState();
  while (state.readyListeners.length > 0) {
    const fn = state.readyListeners.shift();
    try {
      fn(snap);
    } catch {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Windows'da haqiqiy Python 3.9–3.13 o'rnatilganligini tekshiradi
 * (Microsoft Store soxta python.exe stub'ini chetlab o'tadi!)
 */
async function detectWorkingPython() {
  const candidates = [
    { cmd: "python", prefixArgs: [] },
    { cmd: "py", prefixArgs: ["-3"] },
    { cmd: "python3", prefixArgs: [] },
  ];

  // Windows standart Python o'rnatilish joylarini ham tekshiramiz
  const localAppData = process.env.LOCALAPPDATA || "";
  if (localAppData) {
    for (const ver of ["Python312", "Python311", "Python313", "Python310", "Python39"]) {
      const p = path.join(localAppData, "Programs", "Python", ver, "python.exe");
      if (existsSync(p)) {
        candidates.unshift({ cmd: p, prefixArgs: [] });
      }
    }
  }

  for (const cand of candidates) {
    try {
      const { stdout } = await execFileAsync(
        cand.cmd,
        [...cand.prefixArgs, "-c", "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')"],
        { timeout: 6000, windowsHide: true }
      );
      const verStr = (stdout || "").trim();
      const [maj, min] = verStr.split(".").map(Number);
      if (maj === 3 && min >= 9 && min <= 13) {
        return { ...cand, version: verStr };
      }
    } catch {}
  }
  return null;
}

async function ensurePythonFasterWhisper(pyInfo) {
  try {
    await execFileAsync(
      pyInfo.cmd,
      [...pyInfo.prefixArgs, "-c", "import faster_whisper, huggingface_hub; print('OK')"],
      { timeout: 12000, windowsHide: true }
    );
    return true;
  } catch {
    console.log(
      `📦 [Kamol Aka AI] Python ${pyInfo.version} topildi! Tezkor C++ dvigateli (faster-whisper) 1 marta o'rnatilmoqda...`
    );
    state.statusDetail = "faster-whisper dvigateli o'rnatilmoqda (1 martalik)...";
    try {
      await execFileAsync(
        pyInfo.cmd,
        [
          ...pyInfo.prefixArgs,
          "-m",
          "pip",
          "install",
          "-q",
          "--disable-pip-version-check",
          "faster-whisper",
          "huggingface_hub",
        ],
        { timeout: 240_000, windowsHide: true }
      );
      await execFileAsync(
        pyInfo.cmd,
        [...pyInfo.prefixArgs, "-c", "import faster_whisper, huggingface_hub; print('OK')"],
        { timeout: 12000, windowsHide: true }
      );
      return true;
    } catch (err) {
      console.warn("[Kamol Aka AI] Python faster-whisper o'rnatilmadi, Pure Node.js ONNX rejimiga o'tiladi:", err.message);
      return false;
    }
  }
}

async function startFasterWhisperWorker(pyInfo) {
  await fs.mkdir(MODELS_DIR, { recursive: true });
  const workerScript = path.join(ROOT_DIR, "src", "kamol_faster_worker.py");

  state.status = "downloading";
  state.statusDetail = `Shaxsiy modelingiz (${config.hfSttModel}) yuklanmoqda...`;

  return new Promise((resolve, reject) => {
    const proc = spawn(pyInfo.cmd, [...pyInfo.prefixArgs, "-u", workerScript], {
      cwd: ROOT_DIR,
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
        KAMOL_HF_REPO: config.hfSttModel,
        HF_TOKEN: config.hfToken || "",
        KAMOL_MODELS_DIR: MODELS_DIR,
      },
    });

    state.pyProc = proc;
    let settled = false;

    const rlOut = readline.createInterface({ input: proc.stdout });
    const rlErr = readline.createInterface({ input: proc.stderr });

    rlErr.on("line", (line) => {
      const clean = line.trim();
      if (clean) {
        console.log(clean);
        state.statusDetail = clean.slice(0, 140);
      }
    });

    rlOut.on("line", (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }

      if (msg.type === "ready") {
        settled = true;
        state.status = "ready";
        state.runtime = `faster-whisper-int8 (${String(msg.device || "cpu").toUpperCase()})`;
        state.statusDetail = `Faol • ${config.hfSttModel}`;
        console.log(
          `✅ [Kamol Aka AI v2.0] SHAXSIY MODELINGIZ ISHGA TUSHDI: ${config.hfSttModel} [${state.runtime}]`
        );
        notifyReady();
        resolve(true);
      } else if (msg.type === "fatal") {
        if (!settled) {
          settled = true;
          reject(new Error(msg.error || "Worker fatal error"));
        }
      } else if (msg.type === "result" && msg.id) {
        const pending = state.pendingReqs.get(msg.id);
        if (pending) {
          state.pendingReqs.delete(msg.id);
          if (msg.ok) pending.resolve(msg);
          else pending.reject(new Error(msg.error || "Faster-Whisper xatosi"));
        }
      }
    });

    proc.on("exit", (code) => {
      state.pyProc = null;
      for (const [, pending] of state.pendingReqs) {
        pending.reject(new Error(`Kamol Aka AI worker to'xtadi (kod: ${code})`));
      }
      state.pendingReqs.clear();
      if (!settled) {
        settled = true;
        reject(new Error(`Worker chiqish kodi: ${code}`));
      } else if (state.status === "ready") {
        // Kutilmaganda yopilsa keyingi so'rovda qayta ochilishi uchun
        state.status = "idle";
        state.initPromise = null;
      }
    });
  });
}

async function checkHuggingFaceHasOnnx(repoId) {
  const headers = { Accept: "application/json" };
  if (config.hfToken) {
    headers.Authorization = `Bearer ${config.hfToken}`;
  }
  const resp = await fetch(`https://huggingface.co/api/models/${repoId}`, { headers });
  if (!resp.ok) return false;
  const data = await resp.json();
  const files = new Set((data.siblings || []).map((s) => s.rfilename));
  return (
    files.has("onnx/encoder_model_quantized.onnx") &&
    files.has("onnx/decoder_model_merged_quantized.onnx")
  );
}

async function ensureOnnxExportedToHuggingFace(repoId) {
  if (await checkHuggingFaceHasOnnx(repoId)) {
    return true;
  }

  state.status = "exporting_onnx";
  console.log(
    `⚙️ [Kamol Aka AI v2.0] Kompyuterda Python topilmadi — Shaxsiy modelingiz (${repoId}) 100% Pure Node.js (ONNX q8) formatiga tayyorlanmoqda...`
  );

  // Kaggle'da hozir ish ketayotgan yoki yo'qligini tekshiramiz
  let pushedNow = false;
  try {
    const st = await getKernelStatusData();
    const sLow = st.status.toLowerCase();
    if (!sLow.includes("running") && !sLow.includes("queued")) {
      await pushTrainingKernel("onnx");
      pushedNow = true;
    } else {
      console.log(`ℹ️ [Kamol Aka AI] Kaggle jarayoni allaqachon ketmoqda (${st.status}), tugashi kutilmoqda...`);
    }
  } catch (err) {
    throw new Error(`ONNX konvertatsiyasini Kaggle'da boshlab bo'lmadi: ${err.message}`);
  }

  if (pushedNow) {
    console.log(
      "⏳ [Kamol Aka AI v2.0] 1-martalik ONNX konvertatsiya boshlandi (~5-8 daqiqa, GPU soatingizni sarflamaydi!). Tayyor bo'lishi bilan avtomatik ulanadi..."
    );
  }

  const loopStartedAt = Date.now();
  let seenActive = false;

  for (let tick = 1; tick <= 90; tick++) {
    state.statusDetail = `Shaxsiy modelingiz Node.js ONNX formatiga o'girilmoqda (~5-8 daqiqa, tekshiruv #${tick})...`;
    await sleep(20_000);

    if (await checkHuggingFaceHasOnnx(repoId)) {
      console.log(`🎉 [Kamol Aka AI v2.0] ONNX fayllari Hugging Face'ga yuklandi: ${repoId}/onnx !`);
      return true;
    }

    try {
      const st = await getKernelStatusData();
      const sLow = st.status.toLowerCase();
      console.log(`   🔄 [ONNX Eksport Kuzatuvi] Kaggle holati: ${st.status}`);
      if (sLow.includes("running") || sLow.includes("queued")) seenActive = true;

      // Yangi ish yuborilgach birinchi daqiqalarda eski ishning "error" holati ko'rinib turishi mumkin — shuni e'tiborsiz qoldiramiz
      const elapsedSec = (Date.now() - loopStartedAt) / 1000;
      const isRealFailure = sLow.includes("error") || sLow.includes("cancel");
      if (isRealFailure && (seenActive || !pushedNow || elapsedSec > 150)) {
        const tail = await getKernelLogTail(25);
        console.error(`\n📜 Kaggle logining oxirgi qatorlari:\n${tail}\n`);
        throw new Error(`Kaggle ONNX eksport xatosi (${st.status}). Sabab:\n${tail.slice(-700)}`);
      }
    } catch (e) {
      if (String(e.message).includes("Kaggle ONNX eksport xatosi")) throw e;
    }
  }

  throw new Error("ONNX eksport vaqti tugadi. /train orqali Kaggle logini tekshiring.");
}

async function ensurePreprocessorConfig(repoId, onnxCacheDir) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repoId)) {
    throw new Error(`Hugging Face model ID noto'g'ri: ${repoId}`);
  }

  const modelDir = path.join(onnxCacheDir, ...repoId.split("/"));
  const preprocessorPath = path.join(modelDir, "preprocessor_config.json");
  try {
    await fs.access(preprocessorPath);
    return;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  const headers = {};
  if (config.hfToken) headers.Authorization = `Bearer ${config.hfToken}`;
  const resp = await fetch(`https://huggingface.co/${repoId}/resolve/main/processor_config.json`, {
    headers,
  });
  if (!resp.ok) {
    throw new Error(`Model processor_config.json faylini yuklab bo'lmadi (HTTP ${resp.status}).`);
  }

  const processorConfig = await resp.json();
  const featureExtractorConfig = processorConfig.feature_extractor || processorConfig;
  if (typeof featureExtractorConfig.feature_extractor_type !== "string") {
    throw new Error("Model processor_config.json faylida feature_extractor_type topilmadi.");
  }

  await fs.mkdir(modelDir, { recursive: true });
  await fs.writeFile(preprocessorPath, JSON.stringify(featureExtractorConfig, null, 2));
}

async function initPureNodeOnnxEngine() {
  const repoId = config.hfSttModel;
  await ensureOnnxExportedToHuggingFace(repoId);

  state.status = "downloading";
  state.statusDetail = `Shaxsiy modelingiz (${repoId}) Node.js xotirasiga yuklanmoqda...`;

  const onnxCacheDir = path.join(MODELS_DIR, "onnx_cache");
  await fs.mkdir(onnxCacheDir, { recursive: true });
  await ensurePreprocessorConfig(repoId, onnxCacheDir);

  const { pipeline, env } = await import("@huggingface/transformers");
  env.cacheDir = onnxCacheDir;
  if (config.hfToken) {
    process.env.HF_TOKEN = config.hfToken;
  }

  console.log(`📥 [Kamol Aka AI v2.0] Shaxsiy ONNX modelingiz yuklanmoqda: ${repoId} ...`);
  let lastLoggedFile = "";
  let lastLoggedPct = -10;

  state.onnxTranscriber = await pipeline("automatic-speech-recognition", repoId, {
    dtype: "q8",
    progress_callback: (p) => {
      if (p.status === "progress" && p.file && typeof p.progress === "number") {
        const pct = Math.floor(p.progress);
        state.statusDetail = `Model yuklanmoqda (${p.file}): ${pct}%`;
        if (p.file !== lastLoggedFile || pct >= lastLoggedPct + 10 || pct === 100) {
          lastLoggedFile = p.file;
          lastLoggedPct = pct;
          console.log(`   📥 [${repoId}] ${p.file}: ${pct}%`);
        }
      }
    },
  });

  state.status = "ready";
  state.runtime = "nodejs-onnx-q8 (Pure Node.js)";
  state.statusDetail = `Faol • ${repoId}`;
  console.log(`✅ [Kamol Aka AI v2.0] SHAXSIY MODELINGIZ ISHGA TUSHDI: ${repoId} [${state.runtime}]`);
  notifyReady();
  return true;
}

export function initPersonalKamolAi() {
  if (state.status === "ready") return Promise.resolve(true);
  if (state.initPromise) return state.initPromise;

  state.status = "booting";
  state.error = null;

  state.initPromise = (async () => {
    try {
      // 1-Yo'l: Kompyuterda Python 3 bor bo'lsa -> mavjud `faster_whisper_int8` ni DARHOL ishga tushiramiz!
      const pyInfo = await detectWorkingPython();
      if (pyInfo) {
        const hasFw = await ensurePythonFasterWhisper(pyInfo);
        if (hasFw) {
          try {
            await startFasterWhisperWorker(pyInfo);
            return true;
          } catch (fwErr) {
            console.warn(
              "[Kamol Aka AI] Faster-Whisper ishga tushmadi, Pure Node.js ONNX rejimiga o'tilmoqda:",
              fwErr.message
            );
          }
        }
      }

      // 2-Yo'l: 100% Pure Node.js (`@huggingface/transformers` + `onnxruntime-node`)
      await initPureNodeOnnxEngine();
      return true;
    } catch (err) {
      const friendly = `${err.message}\n\n(Botni qayta yoqsangiz, ONNX eksport qayta urinib ko'riladi.)`;
      state.status = "error";
      state.error = friendly;
      state.statusDetail = `Xato: ${err.message}`;
      // Har xabarda Kaggle'ga qayta yubormaslik uchun xatoni eslab qolamiz
      state.initPromise = Promise.reject(new Error(friendly));
      state.initPromise.catch(() => {});
      console.error("❌ [Kamol Aka AI v2.0] Modelni yuklashda xato:", friendly);
      throw new Error(friendly);
    }
  })();

  return state.initPromise;
}

/**
 * Bitta audio bo'lagini (chunk) sizning shaxsiy `Abdulxodiy/kamol-aka-uzbek-ai-v2`
 * modelingiz orqali o'qib, verbose_json ko'rinishida (text + segments) qaytaradi!
 */
export async function transcribeChunkWithKamolAi(audioPath, vocabHint = "", onWaitStatus = null) {
  if (state.status !== "ready") {
    const statusTimer = onWaitStatus
      ? setInterval(() => {
          onWaitStatus(getKamolAiState());
        }, 4000)
      : null;
    if (onWaitStatus) onWaitStatus(getKamolAiState());

    try {
      await initPersonalKamolAi();
    } finally {
      if (statusTimer) clearInterval(statusTimer);
    }
  }

  // A) Faster-Whisper C++ int8 worker orqali
  if (state.pyProc && state.runtime?.startsWith("faster-whisper")) {
    const reqId = crypto.randomBytes(6).toString("hex");
    return new Promise((resolve, reject) => {
      state.pendingReqs.set(reqId, { resolve, reject });
      const payload = JSON.stringify({
        id: reqId,
        audio_path: audioPath,
        vocab: vocabHint,
      });
      state.pyProc.stdin.write(payload + "\n");
    });
  }

  // B) Pure Node.js ONNX Runtime (`@huggingface/transformers`) orqali
  if (state.onnxTranscriber) {
    const wavefilePkg = await import("wavefile");
    const WaveFile = wavefilePkg.WaveFile || wavefilePkg.default?.WaveFile;

    const wavPath = audioPath.replace(/\.(flac|mp3|ogg|wav)$/i, "") + "_kamol16k.wav";
    await convertTo16kWav(audioPath, wavPath);

    try {
      const wavBuffer = await fs.readFile(wavPath);
      const wav = new WaveFile(wavBuffer);
      wav.toBitDepth("32f");
      wav.toSampleRate(16000);
      let audioData = wav.getSamples();
      if (Array.isArray(audioData)) audioData = audioData[0];

      const output = await state.onnxTranscriber(audioData, {
        language: "uzbek",
        task: "transcribe",
        chunk_length_s: 30,
        stride_length_s: 5,
        return_timestamps: true,
      });

      const rawText = (output?.text || "").trim();
      const segments = (output?.chunks || [])
        .map((c) => ({
          start: Number(c.timestamp?.[0] ?? 0),
          end: Number(c.timestamp?.[1] ?? (Number(c.timestamp?.[0] ?? 0) + 3.0)),
          text: (c.text || "").trim(),
          avg_logprob: -0.28,
          no_speech_prob: 0.04,
          compression_ratio: 1.2,
        }))
        .filter((s) => s.text.length > 0);

      return {
        text: rawText,
        segments,
      };
    } finally {
      await fs.rm(wavPath, { force: true }).catch(() => {});
    }
  }

  throw new Error("Kamol Aka AI v2.0 dvigateli tayyor emas.");
}
