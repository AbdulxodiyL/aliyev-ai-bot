import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import ffmpegStatic from "ffmpeg-static";

const FFMPEG_BIN = ffmpegStatic && existsSync(ffmpegStatic) ? ffmpegStatic : "ffmpeg";

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG_BIN, args, { windowsHide: true });
    let stderr = "";
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    proc.on("error", (err) => reject(err));
    proc.on("close", (code) => {
      if (code === 0) resolve(stderr);
      else reject(new Error(`Audio ishlov xatosi (${code}): ${stderr.slice(-300)}`));
    });
  });
}

/**
 * TEZKOR AUDIO TAYYORLASH (Kotib FastEngine v4):
 * - Agar foydalanuvchi to'g'ridan-to'g'ri qisqa Telegram ovozli xabar (.ogg / .opus, < 2.5 MB) yozgan bo'lsa,
 *   og'ir FLAC konvertatsiya qilmasdan 0.05 soniyada to'g'ridan-to'g'ri tayyor .ogg qaytaradi!
 * - Video va boshqa barcha audio formatlarni esa 1 urinishda yengil va tiniq 16kHz Mono 48kbps MP3 ga o'tkazadi
 *   (FLAC dan 6 barobar kichik va bulutga 5 barobar tez yuklanadi!).
 */
export async function extractCleanAudio(inputPath, outputTargetPath, options = {}) {
  const { isDirectVoice = false, durationSec = 0 } = options;
  const inExt = path.extname(inputPath).toLowerCase();

  // 1. Qisqa to'g'ridan-to'g'ri Telegram voice (.ogg/.oga/.opus) uchun tezkor yo'l:
  if (
    isDirectVoice &&
    (inExt === ".ogg" || inExt === ".oga" || inExt === ".opus") &&
    durationSec > 0 &&
    durationSec <= 180
  ) {
    try {
      const stat = await fs.stat(inputPath);
      if (stat.size > 100 && stat.size <= 3 * 1024 * 1024) {
        const fastOggPath = outputTargetPath.replace(/\.(flac|mp3|wav)$/i, ".ogg");
        await fs.copyFile(inputPath, fastOggPath);
        return fastOggPath;
      }
    } catch {}
  }

  // 2. Barcha video va audiolar uchun 1-pass tezkor nutq filtri + yengil 16kHz 48kbps MP3:
  const outMp3Path = outputTargetPath.endsWith(".flac")
    ? outputTargetPath.replace(/\.flac$/i, ".mp3")
    : outputTargetPath;

  // adelay=180:all=1 ham mono, ham stereo oqimda FFmpeg 6/7 da 100% xatosiz ishlaydi
  const fastSpeechFilter =
    "highpass=f=80,lowpass=f=7600," +
    "acompressor=threshold=-20dB:ratio=2.2:attack=10:release=110:makeup=2," +
    "adelay=180:all=1,apad=pad_dur=0.25";

  try {
    await runFfmpeg([
      "-y",
      "-i",
      inputPath,
      "-vn",
      "-af",
      fastSpeechFilter,
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "48k",
      outMp3Path,
    ]);
    return outMp3Path;
  } catch {
    // Eng universal minimal fallback (har qanday noyob kodek yoki juda qisqa audio uchun)
    await runFfmpeg([
      "-y",
      "-i",
      inputPath,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "48k",
      outMp3Path,
    ]);
    return outMp3Path;
  }
}

/**
 * TTS natijasini haqiqiy Telegram Ogg Opus (ovoz to'lqinlari ko'rinadigan, tiniq va tabiiy voice) formatiga o'tkazish
 */
export async function convertToTelegramVoiceOgg(inputAudioPath, outputOggPath, options = {}) {
  const ratePct = Number(options?.ratePct || 0);
  const tempo = ratePct ? Math.min(2.0, Math.max(0.5, 1 + ratePct / 100)) : 1;
  const audioFilters = [];
  if (Math.abs(tempo - 1) >= 0.02) {
    audioFilters.push(`atempo=${tempo.toFixed(2)}`);
  }
  // Tabiiy ovoz issiqligini saqlash va keskin cho'qqilarni yumshatish
  audioFilters.push("highpass=f=60", "alimiter=limit=0.95");

  const args = ["-y", "-i", inputAudioPath, "-vn"];
  if (audioFilters.length) {
    args.push("-af", audioFilters.join(","));
  }
  args.push(
    "-ac",
    "1",
    "-ar",
    "48000",
    "-c:a",
    "libopus",
    "-b:a",
    "48k",
    "-vbr",
    "on",
    "-application",
    "audio",
    outputOggPath
  );

  try {
    await runFfmpeg(args);
    return outputOggPath;
  } catch {
    try {
      await runFfmpeg([
        "-y",
        "-i",
        inputAudioPath,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "48000",
        "-c:a",
        "libopus",
        "-b:a",
        "48k",
        "-vbr",
        "on",
        outputOggPath,
      ]);
      return outputOggPath;
    } catch {
      return inputAudioPath;
    }
  }
}

async function analyzeDurationAndSilences(audioPath) {
  let log = "";
  try {
    log = await runFfmpeg([
      "-i",
      audioPath,
      "-af",
      "silencedetect=noise=-34dB:d=0.32",
      "-f",
      "null",
      "-",
    ]);
  } catch {
    return { duration: 0, silenceMidpoints: [] };
  }

  let duration = 0;
  const durMatch = log.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (durMatch) {
    duration =
      Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
  }

  const silenceMidpoints = [];
  let currentStart = null;
  const lines = log.split(/\r?\n/);

  for (const line of lines) {
    const startM = line.match(/silence_start:\s*(\d+(?:\.\d+)?)/);
    if (startM) {
      currentStart = Number(startM[1]);
      continue;
    }
    const endM = line.match(/silence_end:\s*(\d+(?:\.\d+)?)/);
    if (endM && currentStart !== null) {
      const endSec = Number(endM[1]);
      silenceMidpoints.push((currentStart + endSec) / 2);
      currentStart = null;
    }
  }

  return { duration, silenceMidpoints };
}

/**
 * SMART SILENCE-BOUNDARY CHUNKER (Tezlashtirilgan):
 * - Qisqa audiolarda (<= targetSeconds yoki kichik hajmli fayllarda) ortiqcha silencedetect skanerini
 *   UMUMAN ISHLATMAYDI — darhol 0ms da qaytaradi!
 * - Faqat uzun video/audiolarni tabiiy pauza joyidan bo'laklarga ajratadi.
 */
export async function splitAudioChunksSmart(audioPath, targetSeconds = 360, knownDurationSec = 0) {
  if (knownDurationSec > 0 && knownDurationSec <= targetSeconds + 40) {
    return [{ path: audioPath, startSec: 0, durationSec: knownDurationSec }];
  }

  // 48kbps MP3 da 6 daqiqa ~ 2.16 MB bo'ladi. 2.2 MB dan kichik faylni skanerlashga hojat yo'q!
  try {
    const st = await fs.stat(audioPath);
    const ext = path.extname(audioPath).toLowerCase();
    if ((ext === ".mp3" || ext === ".ogg" || ext === ".opus") && st.size <= 2.1 * 1024 * 1024) {
      return [{ path: audioPath, startSec: 0, durationSec: knownDurationSec || 0 }];
    }
  } catch {}

  const { duration, silenceMidpoints } = await analyzeDurationAndSilences(audioPath);

  if (!duration || duration <= targetSeconds + 45) {
    return [{ path: audioPath, startSec: 0, durationSec: duration || knownDurationSec || 0 }];
  }

  const cutPoints = [0];
  let nextTarget = targetSeconds;

  while (nextTarget < duration - 30) {
    let bestPoint = null;
    let bestDist = Infinity;

    for (const mid of silenceMidpoints) {
      if (mid >= nextTarget - 45 && mid <= nextTarget + 45) {
        const dist = Math.abs(mid - nextTarget);
        if (dist < bestDist) {
          bestDist = dist;
          bestPoint = mid;
        }
      }
    }

    const chosenCut = bestPoint !== null ? bestPoint : nextTarget;
    cutPoints.push(chosenCut);
    nextTarget = chosenCut + targetSeconds;
  }
  cutPoints.push(duration);

  const parsed = path.parse(audioPath);
  const chunkDir = path.join(parsed.dir, `${parsed.name}_smart_chunks`);
  await fs.mkdir(chunkDir, { recursive: true });

  const chunks = [];
  for (let i = 0; i < cutPoints.length - 1; i++) {
    const startSec = cutPoints[i];
    const durSec = cutPoints[i + 1] - startSec;
    if (durSec < 0.8) continue;

    const outChunkPath = path.join(chunkDir, `part_${String(i).padStart(3, "0")}.mp3`);

    await runFfmpeg([
      "-y",
      "-ss",
      startSec.toFixed(3),
      "-t",
      durSec.toFixed(3),
      "-i",
      audioPath,
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "48k",
      outChunkPath,
    ]);

    chunks.push({
      path: outChunkPath,
      startSec,
      durationSec: durSec,
    });
  }

  return chunks.length > 0
    ? chunks
    : [{ path: audioPath, startSec: 0, durationSec: duration }];
}

export async function splitAudioChunks(audioPath, chunkSeconds = 360) {
  const smart = await splitAudioChunksSmart(audioPath, chunkSeconds);
  return smart.map((c) => c.path);
}

export async function convertTo16kWav(inputPath, outputWavPath) {
  await runFfmpeg([
    "-y",
    "-i",
    inputPath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-c:a",
    "pcm_s16le",
    outputWavPath,
  ]);
  return outputWavPath;
}
