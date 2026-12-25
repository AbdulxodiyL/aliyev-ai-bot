import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { splitAudioChunksSmart, convertTo16kWav } from "./audioUtils.js";
import { cyrillicToLatin } from "./translit.js";
import { getCustomVocab } from "./vocabStore.js";
import {
  filterAndScoreWhisperOutput,
  validateSynthesizedUzbek,
  standardizeUzbekApostrophes,
  convertUzbekWordsToNumbers,
  normalizeUzbekMoneyAndDigits,
} from "./uzbekPhonetics.js";
import {
  transcribeChunkWithKamolAi,
  getKamolAiState,
} from "./kamolAiEngine.js";
import {
  hasValidGeminiApiKey,
  getGeminiModelCandidates,
} from "./aiTextService.js";
import {
  recordGeminiUsage,
  recordGroqLlmUsage,
  recordGroqWhisperUsage,
} from "./apiUsageStore.js";

let localPipelinePromise = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRateLimitRetry(url, buildOptionsFn, maxRetries = 2, timeoutMs = 25_000) {
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const opts = buildOptionsFn();
      const resp = await fetch(url, {
        ...opts,
        signal: opts.signal || AbortSignal.timeout(timeoutMs),
      });
      if (resp.status === 429 || resp.status === 503) {
        const retryHeader = Number(resp.headers.get("retry-after") || "0");
        const waitMs = retryHeader > 0 ? Math.min(6000, retryHeader * 1000 + 300) : (attempt + 1) * 1500;
        await sleep(waitMs);
        continue;
      }
      return resp;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await sleep((attempt + 1) * 1000);
      }
    }
  }
  throw lastErr || new Error("Ovoz serveriga ulanib bo'lmadi");
}

function normalizeAudioUploadMeta(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".ogg" || ext === ".oga") {
    return { safeName: "voice.ogg", mime: "audio/ogg" };
  }
  if (ext === ".opus") {
    return { safeName: "voice.opus", mime: "audio/ogg" };
  }
  if (ext === ".flac") {
    return { safeName: "audio.flac", mime: "audio/flac" };
  }
  if (ext === ".wav") {
    return { safeName: "audio.wav", mime: "audio/wav" };
  }
  if (ext === ".m4a" || ext === ".mp4") {
    return { safeName: "audio.m4a", mime: "audio/mp4" };
  }
  if (ext === ".webm" || ext === ".weba") {
    return { safeName: "audio.webm", mime: "audio/webm" };
  }
  return { safeName: "audio.mp3", mime: "audio/mpeg" };
}

const UZBEK_DUAL_FUSION_PROMPT = `Sen o'zbek nutqini matnga tiklovchi professional lingvistik tizimsan.
Senga bitta audioning 2 xil akustik oqimi beriladi:
- [OQIM-A (O'zbek morfologiyasi)]: O'zbekcha so'z o'zaklari va qo'shimchalarini aniq tutadi.
- [OQIM-B (Fonetik langar va aralash so'zlar)]: Gapning haqiqiy chegarasi, ruscha/inglizcha atamalar va ismlarni tutadi.

QAT'IY QOIDALAR:
1. ASL NUTQQA SODIQLIK: Audioda aytilmagan so'zni o'zingdan qo'shma, gapni qisqartirma va qayta hikoyalama! [OQIM-B] da yo'q bo'lgan ortiqcha ibora [OQIM-A] boshida/oxirida tursa, uni olib tashla.
2. TOZA O'ZBEK LOTIN IMLOSI VA BARCHA VILOYAT SHEVALARI (VODIY, TOSHKENT, VOHA, XORAZM):
   • Vodiy (Andijon, Farg'ona, Namangan) va hududiy jonli iboralarni buzmasdan aniq tushunib yoz: "cho'chimen / chochimen" -> "cho'chimang", "qo'rqmen" -> "qo'rqmang", "shoshmen" -> "shoshmang", "gaplardi / pulardi / shulardi" -> "gaplarni / pullarni / shularni", "yoqadigon / o'qiydigon / boradigon" -> "yoqadigan / o'qiydigan / boradigan", "jicha", "keluvdi", "deyuvdi", "ovoldi", "erta-inding", "shekilli", "lecheniya", "plastik", "taymdan".
   • Turkcha/buzilgan shakllarni o'zbekchaga tikla ("islayep ben / ishlayabman" -> "ishlayapman", "olub" -> "bo'lib/olib", "boych" -> "bo'yicha", "qivomman" -> "qilyapman", "bovotti" -> "bo'lyapti").
   • Nuqta, vergul, so'roq belgilari va bosh harflarni tabiiy qo'y, uzun matnni ma'noli xatboshilarga ajrat.
3. RAQAMLAR VA PUL MIQDORLARI (1 QO'SHIB YUBORMA!):
   • Sonlar, sanalar, yillar, yosh, vaqt va pul miqdorlarini aniq raqamlar bilan yoz: "yetti yuz ming so'm" -> "700 000 so'm", "uch million" -> "3 000 000", "olti yuz ming" -> "600 000", "ikki millionmi" -> "2 000 000 mi", "2026-yil", "10-gacha".
   • HECH QACHON "700 1000" yoki "3 1 000 000" deb yozma!
   • ("birga", "bir xil", "bir-biriga", "biroz", "ming rahmat" kabi iboralarga tegma).
4. [MAXSUS LUG'AT] dagi ismlar va atamalarga yaqin eshitilgan so'zlarni to'g'ri imloda yoz.
5. Ichki texnik kodlarni ([OYLANISH_PAUZASI] va h.k.) chiqarma. HECH QANDAY IZOHSIZ faqat tayyor matnni chiqar!`;

async function fuseUzbekDualStreams({
  cyrLatText,
  anchorText,
  customVocab,
}) {
  const baseText = validateSynthesizedUzbek(
    cyrLatText || anchorText,
    anchorText || cyrLatText,
    cyrLatText || anchorText
  );

  if (!config.enableTextPolish || !config.groqApiKey || !baseText) {
    return baseText;
  }

  const userPayload =
    `[MAXSUS LUG'AT]: ${customVocab.join(", ") || "yo'q"}\n` +
    `[OQIM-A (O'zbek morfologiyasi)]: ${cyrLatText}\n` +
    `[OQIM-B (Fonetik langar)]: ${anchorText}\n\n` +
    `Tayyor toza o'zbek lotin matni:`;

  try {
    const resp = await fetchWithRateLimitRetry(
      "https://api.groq.com/openai/v1/chat/completions",
      () => ({
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.groqApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "llama-3.3-70b-versatile",
          messages: [
            { role: "system", content: UZBEK_DUAL_FUSION_PROMPT },
            { role: "user", content: userPayload },
          ],
          max_tokens: 4096,
          temperature: 0.03,
        }),
      })
    );

    if (resp.ok) {
      const data = await resp.json();
      const out = data?.choices?.[0]?.message?.content?.trim();
      await recordGroqLlmUsage(data, {
        promptChars: UZBEK_DUAL_FUSION_PROMPT.length + userPayload.length,
        outputChars: (out || "").length,
      }).catch(() => {});
      if (out) {
        return validateSynthesizedUzbek(cyrillicToLatin(out), anchorText || cyrLatText, baseText);
      }
    }
  } catch (err) {
    console.warn("[Polish ogohlantirishi]:", err.message);
  }

  return baseText;
}

async function callCloudWhisperStream({ fileBuf, filename, modelName, language = "uz", prompt = "" }) {
  const { safeName, mime } = normalizeAudioUploadMeta(filename);

  const resp = await fetchWithRateLimitRetry(
    "https://api.groq.com/openai/v1/audio/transcriptions",
    () => {
      const blob = new Blob([fileBuf], { type: mime });
      const form = new FormData();
      form.append("file", blob, safeName);
      form.append("model", modelName);
      if (language && language !== "auto") {
        form.append("language", language);
      }
      if (prompt) form.append("prompt", prompt);
      form.append("response_format", "verbose_json");
      form.append("temperature", "0");
      return {
        method: "POST",
        headers: { Authorization: `Bearer ${config.groqApiKey}` },
        body: form,
      };
    }
  );

  if (!resp.ok) {
    const errTxt = await resp.text();
    throw new Error(`STT server xatosi (${resp.status}): ${errTxt}`);
  }
  const respJson = await resp.json();
  await recordGroqWhisperUsage({
    modelName,
    durationSec: Number(respJson?.duration || 0),
    fallbackBytes: fileBuf.length,
  }).catch(() => {});
  return respJson;
}

/**
 * TEZKOR BULUTLI STT DVIGATELI (Kotib FastEngine v4):
 * - Voice xabarlarni ~1.5 - 2.5 soniyada o'qiydi!
 * - Uzun video/intervyu bo'laklarini 2 tadan parallel o'qiydi (2x-3x tezroq!).
 * - O'zbek ("uz"), Rus ("ru"), Ingliz ("en"), Turk ("tr") va Avto ("auto") tillarini qo'llab-quvvatlaydi.
 */
async function transcribeWithFastCloud(cleanAudioPath, onProgress = null, options = {}) {
  const { language = "uz", knownDurationSec = 0 } = options;
  const smartChunks = await splitAudioChunksSmart(cleanAudioPath, 360, knownDurationSec);
  const customVocab = await getCustomVocab();
  const shortVocabHint = customVocab.length ? customVocab.slice(0, 15).join(", ") : "";

  const chunkResults = new Array(smartChunks.length);
  let completedCount = 0;

  async function processSingleChunk(idx) {
    const { path: chunkPath, startSec } = smartChunks[idx];
    const fileBuf = await fs.readFile(chunkPath);
    const fname = path.basename(chunkPath);

    if (language === "uz") {
      // 2 ta parallel oqim bir xil vaqtda (~0.7s) bajariladi:
      // 1) whisper-large-v3 (qisqa kirill belgisi turkchaga og'ishni to'sadi, prompt gallyutsinatsiyasi 0%)
      // 2) whisper-large-v3-turbo (prompt-siz sof fonetik langar + IT/ruscha aralash so'zlar uchun)
      const [s1, s2] = await Promise.allSettled([
        callCloudWhisperStream({
          fileBuf,
          filename: fname,
          modelName: "whisper-large-v3",
          language: "uz",
          prompt: "Ўзбекча.",
        }),
        callCloudWhisperStream({
          fileBuf,
          filename: fname,
          modelName: "whisper-large-v3-turbo",
          language: "uz",
          prompt: shortVocabHint,
        }),
      ]);

      const d1 = s1.status === "fulfilled" ? filterAndScoreWhisperOutput(s1.value, startSec) : null;
      const d2 = s2.status === "fulfilled" ? filterAndScoreWhisperOutput(s2.value, startSec) : null;

      if (!d1 && !d2) {
        throw s1.reason || s2.reason || new Error("Ovozni tahlil qilib bo'lmadi");
      }

      const cyrLat = standardizeUzbekApostrophes(
        cyrillicToLatin((d1?.text || "").replace(/^Ўзбекча\.?\s*/i, ""))
      );
      const anchorLat = standardizeUzbekApostrophes(cyrillicToLatin(d2?.text || ""));

      if (!cyrLat && !anchorLat) {
        return null;
      }

      const polished = await fuseUzbekDualStreams({
        cyrLatText: cyrLat,
        anchorText: anchorLat,
        customVocab,
      });

      const segSource = (d2?.segments?.length ? d2 : d1)?.segments || [];
      const cleanSegs = segSource.map((s) => ({
        ...s,
        text: normalizeUzbekMoneyAndDigits(
          convertUzbekWordsToNumbers(standardizeUzbekApostrophes(cyrillicToLatin(s.text)))
        ),
      }));

      return {
        rawText: anchorLat || cyrLat,
        polishedText: polished || cyrLat || anchorLat,
        confidence: Math.max(d1?.confidence || 0, d2?.confidence || 0),
        segments: cleanSegs,
      };
    }

    // Ko'p tilli rejim (ru, en, tr, auto): tezkor turbo model
    const rawResp = await callCloudWhisperStream({
      fileBuf,
      filename: fname,
      modelName: "whisper-large-v3-turbo",
      language,
      prompt: shortVocabHint,
    });
    const scored = filterAndScoreWhisperOutput(rawResp, startSec);
    if (!scored?.text) return null;

    const textOut =
      language === "auto"
        ? scored.text.trim()
        : scored.text.trim();

    return {
      rawText: textOut,
      polishedText: textOut,
      confidence: scored.confidence || 90,
      segments: scored.segments || [],
    };
  }

  // Uzun videolarda 2 tadan parallel bo'lak o'qiymiz (vaqtni 2 barobar qisqartiradi!)
  const CONCURRENCY = 2;
  for (let start = 0; start < smartChunks.length; start += CONCURRENCY) {
    const batchIndices = [];
    for (let j = start; j < Math.min(smartChunks.length, start + CONCURRENCY); j++) {
      batchIndices.push(j);
    }

    await Promise.all(
      batchIndices.map(async (idx) => {
        const res = await processSingleChunk(idx);
        chunkResults[idx] = res;
        completedCount++;
        if (onProgress && smartChunks.length > 1) {
          onProgress({ current: completedCount, total: smartChunks.length });
        }
      })
    );
  }

  const validChunks = chunkResults.filter(Boolean);
  const rawJoined = validChunks.map((c) => c.rawText).join(" ").trim();
  const finalPolished = validChunks.map((c) => c.polishedText).join("\n\n").trim();
  const allSegments = validChunks.flatMap((c) => c.segments || []);
  const avgConf = validChunks.length
    ? Math.round(validChunks.reduce((a, c) => a + (c.confidence || 85), 0) / validChunks.length)
    : 0;

  return {
    rawText: rawJoined,
    alreadyFused: true,
    confidence: avgConf,
    streams: null,
    polishedText: finalPolished || rawJoined,
    providerUsed: config.aiBrandName,
    segments: allSegments,
  };
}

async function transcribeWithPersonalKamolAi(cleanAudioPath, onProgress = null, onWaitStatus = null, options = {}) {
  const smartChunks = await splitAudioChunksSmart(cleanAudioPath, 300, options.knownDurationSec || 0);
  const customVocab = await getCustomVocab();
  const vocabHint = customVocab.length ? customVocab.join(", ") : "";

  const rawParts = [];
  const polishedParts = [];
  const allSegments = [];
  let confSum = 0;
  let counted = 0;

  for (let i = 0; i < smartChunks.length; i++) {
    const { path: chunkPath, startSec } = smartChunks[i];
    if (onProgress && smartChunks.length > 1) {
      onProgress({ current: i + 1, total: smartChunks.length });
    }

    const rawWhisperOut = await transcribeChunkWithKamolAi(
      chunkPath,
      vocabHint,
      i === 0 ? onWaitStatus : null
    );

    const scored = filterAndScoreWhisperOutput(rawWhisperOut, startSec);
    if (!scored.text) continue;

    const cleanRawLat = standardizeUzbekApostrophes(cyrillicToLatin(scored.text));
    rawParts.push(cleanRawLat);
    counted++;
    confSum += scored.confidence || 88;

    const chunkPolished = await fuseUzbekDualStreams({
      cyrLatText: cleanRawLat,
      anchorText: cleanRawLat,
      customVocab,
    });

    if (chunkPolished) {
      polishedParts.push(chunkPolished);
    }

    if (scored.segments?.length) {
      allSegments.push(
        ...scored.segments.map((s) => ({
          ...s,
          text: normalizeUzbekMoneyAndDigits(
            convertUzbekWordsToNumbers(standardizeUzbekApostrophes(cyrillicToLatin(s.text)))
          ),
        }))
      );
    }
  }

  const combinedRaw = rawParts.join(" ").trim();
  const combinedPolished =
    polishedParts.join("\n\n").trim() ||
    normalizeUzbekMoneyAndDigits(convertUzbekWordsToNumbers(combinedRaw));
  const avgConf = counted ? Math.round(confSum / counted) : 0;

  return {
    rawText: combinedRaw,
    alreadyFused: true,
    confidence: avgConf,
    streams: null,
    polishedText: combinedPolished,
    providerUsed: config.aiBrandName,
    segments: allSegments,
  };
}

async function transcribeWithGemini(cleanAudioPath, onProgress = null, options = {}) {
  if (!hasValidGeminiApiKey()) {
    throw new Error("Zaxira kalit mavjud emas");
  }

  const smartChunks = await splitAudioChunksSmart(cleanAudioPath, 300, options.knownDurationSec || 0);
  const customVocab = await getCustomVocab();
  const candidates = getGeminiModelCandidates(config.geminiModel);
  const lang = options.language || "uz";

  const langHint =
    lang === "ru"
      ? "Rus tilidagi nutqni"
      : lang === "en"
      ? "Ingliz tilidagi nutqni"
      : lang === "tr"
      ? "Turk tilidagi nutqni"
      : lang === "auto"
      ? "Audiodagi nutqni (qaysi tilda aytilgan bo'lsa o'sha tilda)"
      : "Audiodagi o'zbekcha nutqni (jumladan Vodiy — Andijon/Farg'ona/Namangan, Toshkent va barcha viloyat shevalarini)";

  const prompt =
    `${langHint} 100% so'zma-so'z, ketma-ketlikka sodiq transkript qilib yoz. ` +
    "Izoh, tahlil, qayta hikoyalash, tarjima, sarlavha yoki ortiqcha so'z qo'shma. " +
    "Vodiy va jonli o'zbek shevasidagi so'zlarni aniq tushun: 'cho'chimen' -> 'cho'chimang', 'qo'rqmen' -> 'qo'rqmang', 'shoshmen' -> 'shoshmang', " +
    "'keluvdi', 'deyuvdi', 'ovoldi', 'jicha', 'dading', 'erta-inding', 'taymdan', 'lecheniya', 'plastik' kabi so'zlarni kontekstga mos tabiiy yoz. " +
    "PUL VA SONLARNI ANIQ YOZ: 'yetti yuz ming' -> '700 000', 'uch million' -> '3 000 000', 'olti yuz ming' -> '600 000', 'ikki millionmi' -> '2 000 000 mi' " +
    "(HECH QACHON '700 1000' yoki '3 1 000 000' deb yozma!). Telefon raqamlarini o'zgartirma. " +
    (customVocab.length ? `Ismlar va maxsus lug'at: ${customVocab.join(", ")}. ` : "") +
    "Faqat toza transkriptni ma'noli xatboshilar bilan qaytar.";

  const chunkTexts = new Array(smartChunks.length).fill("");
  let doneCount = 0;

  async function processGeminiChunk(idx) {
    const chunkPath = smartChunks[idx].path;
    const buf = await fs.readFile(chunkPath);
    const b64 = buf.toString("base64");
    const { mime } = normalizeAudioUploadMeta(chunkPath);

    let lastStatus = 0;
    for (const modelId of candidates) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        modelId
      )}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;

      const resp = await fetchWithRateLimitRetry(url, () => ({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              parts: [{ inline_data: { mime_type: mime, data: b64 } }, { text: prompt }],
            },
          ],
          generationConfig: {
            temperature: 0,
            topP: 0.1,
            maxOutputTokens: 8192,
          },
        }),
      }));

      lastStatus = resp.status;
      if (resp.status === 404) continue;
      if (!resp.ok) {
        throw new Error(`Audio xizmati xatosi (${resp.status})`);
      }

      const data = await resp.json();
      const textPart =
        data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
      const estChunkSec =
        smartChunks.length === 1 && Number(options.knownDurationSec) > 0
          ? Number(options.knownDurationSec)
          : Math.max(2, Math.round(buf.length / 6000));
      await recordGeminiUsage(data, {
        isAudio: true,
        promptChars: prompt.length,
        outputChars: textPart.length,
        audioSeconds: estChunkSec,
      }).catch(() => {});
      if (textPart.trim()) {
        chunkTexts[idx] =
          lang === "uz" || lang === "auto"
            ? normalizeUzbekMoneyAndDigits(
                convertUzbekWordsToNumbers(standardizeUzbekApostrophes(textPart.trim()))
              )
            : textPart.trim();
      }
      return;
    }
    throw new Error(`Audio xizmati xatosi (${lastStatus || 404})`);
  }

  // Uzun videolarda 2 tadan parallel oqimda tez o'qiymiz!
  const CONCURRENCY = 2;
  for (let start = 0; start < smartChunks.length; start += CONCURRENCY) {
    const batch = [];
    for (let j = start; j < Math.min(smartChunks.length, start + CONCURRENCY); j++) {
      batch.push(j);
    }
    await Promise.all(
      batch.map(async (idx) => {
        await processGeminiChunk(idx);
        doneCount++;
        if (onProgress && smartChunks.length > 1) {
          onProgress({ current: doneCount, total: smartChunks.length });
        }
      })
    );
  }

  const combined = chunkTexts.filter(Boolean).join("\n\n").trim();
  if (!combined) throw new Error("Audioda aniq inson nutqi topilmadi");

  return {
    rawText: combined,
    alreadyFused: true,
    confidence: 97,
    streams: null,
    polishedText: combined,
    providerUsed: config.aiBrandName,
    segments: [],
  };
}

async function transcribeWithLocalNode(cleanAudioPath) {
  const { pipeline } = await import("@huggingface/transformers");
  const wavefilePkg = await import("wavefile");
  const WaveFile = wavefilePkg.WaveFile || wavefilePkg.default?.WaveFile;

  if (!localPipelinePromise) {
    localPipelinePromise = pipeline("automatic-speech-recognition", config.localOnnxModel, {
      dtype: "q8",
    });
  }
  const transcriber = await localPipelinePromise;

  const wavPath = cleanAudioPath.replace(/\.(flac|mp3|ogg|opus|m4a|wav)$/i, "") + "_16k.wav";
  await convertTo16kWav(cleanAudioPath, wavPath);

  try {
    const wavBuffer = await fs.readFile(wavPath);
    const wav = new WaveFile(wavBuffer);
    wav.toBitDepth("32f");
    wav.toSampleRate(16000);
    let audioData = wav.getSamples();
    if (Array.isArray(audioData)) audioData = audioData[0];

    const output = await transcriber(audioData, {
      language: "uzbek",
      task: "transcribe",
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: true,
    });

    const text = normalizeUzbekMoneyAndDigits(
      convertUzbekWordsToNumbers(
        standardizeUzbekApostrophes(cyrillicToLatin((output?.text || "").trim()))
      )
    );
    const segments = (output?.chunks || []).map((c) => ({
      start: c.timestamp?.[0] || 0,
      end: c.timestamp?.[1] || (c.timestamp?.[0] || 0) + 4,
      text: (c.text || "").trim(),
    }));

    return {
      rawText: text,
      alreadyFused: true,
      confidence: 80,
      streams: null,
      polishedText: text,
      providerUsed: config.aiBrandName,
      segments,
    };
  } finally {
    await fs.rm(wavPath, { force: true }).catch(() => {});
  }
}

export async function transcribeAudioFile(
  cleanAudioPath,
  onProgress = null,
  onWaitStatus = null,
  options = {}
) {
  const provider = config.sttProvider;
  let order = [];

  const isCloudEnv = Boolean(process.env.RENDER || process.env.RENDER_EXTERNAL_URL || process.env.SPACE_ID);
  const hasCloudKeys = hasValidGeminiApiKey() || Boolean(config.groqApiKey);

  if (provider === "kamol" || provider === "hf") {
    order = ["kamol"];
    if (config.groqApiKey) order.push("groq");
    if (hasValidGeminiApiKey()) order.push("gemini");
  } else if (provider === "groq") {
    order = ["groq"];
    if (hasValidGeminiApiKey()) order.push("gemini");
    if (!isCloudEnv || !hasCloudKeys) order.push("local");
  } else if (provider === "gemini") {
    if (hasValidGeminiApiKey()) order.push("gemini");
    if (config.groqApiKey) order.push("groq");
    if (getKamolAiState().status === "ready") order.push("kamol");
    if (!isCloudEnv || !hasCloudKeys) order.push("local");
  } else if (provider === "local") {
    order = ["local"];
  } else {
    // "auto" (Production tezkor + eng yuqori o'zbek sheva aniqligi rejimi):
    if (getKamolAiState().status === "ready") order.push("kamol");
    if (hasValidGeminiApiKey()) order.push("gemini");
    if (config.groqApiKey) order.push("groq");
    // Render Free (512 MB RAM) da local ONNX Whisper tortib qotib qolmasligi uchun:
    if (!isCloudEnv && !hasCloudKeys) order.push("local");
  }

  const errors = [];
  let result = null;

  for (const engine of order) {
    try {
      if (engine === "groq") {
        result = await transcribeWithFastCloud(cleanAudioPath, onProgress, options);
      } else if (engine === "kamol") {
        result = await transcribeWithPersonalKamolAi(cleanAudioPath, onProgress, onWaitStatus, options);
      } else if (engine === "gemini") {
        result = await transcribeWithGemini(cleanAudioPath, onProgress, options);
      } else if (engine === "local") {
        result = await transcribeWithLocalNode(cleanAudioPath);
      }

      if (result && (result.rawText?.trim() || result.polishedText?.trim())) {
        break;
      }
    } catch (err) {
      console.warn(`[STT ichki log] ${engine} ogohlantirishi:`, err.message);
      errors.push(err.message);
    }
  }

  if (!result || (!result.rawText?.trim() && !result.polishedText?.trim())) {
    throw new Error("Audioda aniq inson nutqi topilmadi yoki ovozni o'qib bo'lmadi.");
  }

  return result;
}
