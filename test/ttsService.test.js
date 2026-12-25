import test from "node:test";
import assert from "node:assert/strict";

import {
  mapVoiceToGemini,
  mapVoiceToEdge,
  cleanTextForSpeech,
  splitTextForTts,
  pcm16ToWav,
  getTtsModelCandidates,
} from "../src/ttsService.js";

test("maps legacy and gemini voice IDs accurately", () => {
  assert.equal(mapVoiceToGemini("uz-UZ-SardorNeural"), "Orus");
  assert.equal(mapVoiceToGemini("uz-UZ-MadinaNeural"), "Aoede");
  assert.equal(mapVoiceToGemini("gemini:Kore"), "Kore");
  assert.equal(mapVoiceToGemini("gemini:Charon"), "Charon");
  assert.equal(mapVoiceToGemini("ru-RU-DmitryNeural"), "Charon");
  assert.equal(mapVoiceToGemini("en-US-GuyNeural"), "Puck");

  assert.equal(mapVoiceToEdge("gemini:Kore"), "uz-UZ-MadinaNeural");
  assert.equal(mapVoiceToEdge("gemini:Charon"), "uz-UZ-SardorNeural");
  assert.equal(mapVoiceToEdge("uz-UZ-MadinaNeural"), "uz-UZ-MadinaNeural");
});

test("cleans markdown and URLs while preserving Uzbek speech punctuation", () => {
  const raw = "Salom! https://example.com *Aliyev* AI o‘zbekcha — zo‘r ishlayapti.";
  const cleaned = cleanTextForSpeech(raw);
  assert.equal(cleaned, "Salom! Aliyev AI o'zbekcha — zo'r ishlayapti.");
});

test("splits long TTS text at sentence boundaries", () => {
  const s = "Birinchi gap. Ikkinchi gap. Uchinchi gap. To'rtinchi gap.";
  const chunks = splitTextForTts(s, 30);
  assert.ok(chunks.length >= 2);
  assert.equal(chunks.join(" "), s);
});

test("pcm16ToWav wraps raw PCM in a valid RIFF WAVE header", () => {
  const pcm = Buffer.alloc(4800, 0);
  const wav = pcm16ToWav(pcm, 24000, 1);
  assert.equal(wav.length, 44 + 4800);
  assert.equal(wav.slice(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.slice(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), 4800);
});

test("getTtsModelCandidates keeps preferred model first with fallbacks", () => {
  const list = getTtsModelCandidates("gemini-3.8-flash-tts");
  assert.equal(list[0], "gemini-3.8-flash-tts");
  assert.ok(list.includes("gemini-3.8-flash-lite-tts"));
  assert.ok(list.includes("gemini-3.1-flash-tts-preview"));
});
