import fs from "node:fs/promises";
import path from "node:path";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";

import { config } from "./config.js";
import { convertToTelegramVoiceOgg } from "./audioUtils.js";
import { hasValidGeminiApiKey } from "./aiTextService.js";
import { recordGeminiUsage, recordTtsUsage } from "./apiUsageStore.js";

const DEFAULT_TTS_MODELS = [
  "gemini-3.8-flash-tts",
  "gemini-3.8-flash-lite-tts",
  "gemini-3.1-flash-tts-preview",
];

export function getTtsModelCandidates(preferred = config.geminiTtsModel) {
  const list = [];
  const p = String(preferred || "").trim();
  if (p) list.push(p);
  for (const m of DEFAULT_TTS_MODELS) {
    if (!list.includes(m)) list.push(m);
  }
  return list;
}

export function mapVoiceToGemini(voiceName = "") {
  const v = String(voiceName || "").trim();
  if (v.startsWith("gemini:")) {
    return v.slice("gemini:".length).trim() || "Orus";
  }
  const low = v.toLowerCase();
  if (low.includes("madina") || low.includes("female")) return "Aoede";
  if (low.includes("dmitry") || low.includes("ru-ru")) return "Charon";
  if (low.includes("guy") || low.includes("en-us")) return "Puck";
  if (low.includes("ahmet") || low.includes("tr-tr")) return "Orus";
  return "Orus";
}

export function mapVoiceToEdge(voiceName = "") {
  const v = String(voiceName || "").trim();
  if (!v || v.startsWith("gemini:")) {
    const low = v.toLowerCase();
    if (low.includes("kore") || low.includes("aoede")) return "uz-UZ-MadinaNeural";
    return "uz-UZ-SardorNeural";
  }
  return v;
}

export function cleanTextForSpeech(text = "", maxLen = 4800) {
  return String(text || "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_`#~<>]/g, " ")
    .replace(/[‘’ʻʼ`]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function splitTextForTts(text = "", maxChunkChars = 1600) {
  const clean = String(text || "").trim();
  if (!clean) return [];
  if (clean.length <= maxChunkChars) return [clean];

  const chunks = [];
  let remaining = clean;
  while (remaining.length > maxChunkChars) {
    const slice = remaining.slice(0, maxChunkChars);
    let cut = Math.max(
      slice.lastIndexOf(". "),
      slice.lastIndexOf("! "),
      slice.lastIndexOf("? "),
      slice.lastIndexOf("; "),
      slice.lastIndexOf("\n")
    );
    if (cut < Math.floor(maxChunkChars * 0.45)) {
      cut = slice.lastIndexOf(" ");
    }
    if (cut <= 0) cut = maxChunkChars;
    else cut += 1;

    const part = remaining.slice(0, cut).trim();
    if (part) chunks.push(part);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export function pcm16ToWav(pcmBuffer, sampleRate = 24000, channels = 1) {
  const bitDepth = 16;
  const byteRate = sampleRate * channels * (bitDepth / 8);
  const blockAlign = channels * (bitDepth / 8);
  const dataSize = pcmBuffer.length;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20);  // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBuffer]);
}

function extractPcmFromAudioBuffer(buf, mimeType = "") {
  if (buf.length >= 44 && buf.slice(0, 4).toString("ascii") === "RIFF") {
    const sampleRate = buf.readUInt32LE(24) || 24000;
    const channels = buf.readUInt16LE(22) || 1;
    // "data" subchunkni topamiz (ba'zan metadata subchunk bo'ladi)
    let offset = 12;
    while (offset + 8 <= buf.length) {
      const id = buf.slice(offset, offset + 4).toString("ascii");
      const size = buf.readUInt32LE(offset + 4);
      if (id === "data") {
        return {
          pcm: buf.slice(offset + 8, Math.min(buf.length, offset + 8 + size)),
          sampleRate,
          channels,
        };
      }
      offset += 8 + size;
    }
    return { pcm: buf.slice(44), sampleRate, channels };
  }

  const rateMatch = String(mimeType || "").match(/rate=(\d+)/i);
  const chMatch = String(mimeType || "").match(/channels=(\d+)/i);
  return {
    pcm: buf,
    sampleRate: rateMatch ? Number(rateMatch[1]) : 24000,
    channels: chMatch ? Number(chMatch[1]) : 1,
  };
}

async function synthesizeChunkWithGemini(chunkText, geminiVoice, modelCandidates, timeoutMs = 20_000) {
  let lastErr = null;
  for (const model of modelCandidates) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;

      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: chunkText }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: geminiVoice },
              },
            },
          },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (resp.status === 404) {
        lastErr = new Error(`TTS model ${model} topilmadi (404)`);
        continue;
      }
      if (!resp.ok) {
        lastErr = new Error(`TTS HTTP ${resp.status}`);
        continue;
      }

      const data = await resp.json();
      const part = data?.candidates?.[0]?.content?.parts?.find((p) => p?.inlineData?.data)?.inlineData;
      if (!part?.data) {
        lastErr = new Error(`TTS audio javobi bo'sh (${model})`);
        continue;
      }

      await recordGeminiUsage(data, {
        isAudio: false,
        promptChars: chunkText.length,
        outputChars: 0,
        audioSeconds: 0,
      }).catch(() => {});

      const rawBuf = Buffer.from(part.data, "base64");
      return extractPcmFromAudioBuffer(rawBuf, part.mimeType || "");
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("Tabiiy ovoz sintezi ishlamadi");
}

/**
 * Tabiiy inson ovozi (Gemini Neural TTS — Orus / Aoede / Kore / Charon / Puck).
 * Agar kalit bo'lmasa yoki xato bersa, avtomatik Edge TTS (96kbps) ga o'tadi.
 */
export async function synthesizeNaturalVoiceNote(text, voiceName, outDir, ratePct = 0) {
  const cleanForSpeech = cleanTextForSpeech(text) || "Matn bo'sh.";
  const oggPath = path.join(outDir, "voice_out.ogg");

  if (hasValidGeminiApiKey()) {
    try {
      const geminiVoice = mapVoiceToGemini(voiceName);
      const candidates = getTtsModelCandidates();
      const chunks = splitTextForTts(cleanForSpeech, 1600);
      const pcmParts = [];
      let sampleRate = 24000;
      let channels = 1;

      for (const chunk of chunks) {
        const res = await synthesizeChunkWithGemini(chunk, geminiVoice, candidates);
        if (pcmParts.length === 0) {
          sampleRate = res.sampleRate;
          channels = res.channels;
        }
        pcmParts.push(res.pcm);
      }

      const wavBuf = pcm16ToWav(Buffer.concat(pcmParts), sampleRate, channels);
      const wavPath = path.join(outDir, "natural_tts.wav");
      await fs.writeFile(wavPath, wavBuf);
      await recordTtsUsage(cleanForSpeech.length).catch(() => {});

      // Tezlik (0.8x - 1.2x) va 48kbps Opus Audio sifati bilan Telegram voice'ga o'tkazamiz
      return await convertToTelegramVoiceOgg(wavPath, oggPath, { ratePct });
    } catch (err) {
      console.warn("[TTS] Tabiiy AI ovoz zaxiraga o'tdi:", err.message);
    }
  }

  // Zaxira: Edge TTS (96kbps MP3 -> 48kbps Opus Audio)
  const tts = new MsEdgeTTS();
  await tts.setMetadata(
    mapVoiceToEdge(voiceName),
    OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3
  );
  const opts = ratePct ? { rate: `${ratePct > 0 ? "+" : ""}${ratePct}%` } : undefined;
  const { audioFilePath } = await tts.toFile(outDir, cleanForSpeech, opts);
  await recordTtsUsage(cleanForSpeech.length).catch(() => {});
  return convertToTelegramVoiceOgg(audioFilePath, oggPath, { ratePct: 0 });
}
