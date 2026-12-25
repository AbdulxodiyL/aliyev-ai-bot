import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  setUsageStoreFileForTests,
  extractGeminiTokensFromResponse,
  recordGeminiUsage,
  recordGroqLlmUsage,
  recordGroqWhisperUsage,
  recordTtsUsage,
  recordCustomerBilledUzs,
  resetCurrentKeyUsage,
  calculateBucketCosts,
  getApiUsageReport,
  formatUzsAmount,
} from "../src/apiUsageStore.js";

test("extracts exact AUDIO and TEXT modalities from Gemini usageMetadata", () => {
  const sampleGeminiResp = {
    usageMetadata: {
      promptTokenCount: 2100,
      candidatesTokenCount: 250,
      totalTokenCount: 2350,
      promptTokensDetails: [
        { modality: "AUDIO", tokenCount: 1920 },
        { modality: "TEXT", tokenCount: 180 },
      ],
    },
  };

  const tok = extractGeminiTokensFromResponse(sampleGeminiResp, { isAudio: true });
  assert.equal(tok.inputAudioTokens, 1920);
  assert.equal(tok.inputTextTokens, 180);
  assert.equal(tok.outputTokens, 250);
  assert.equal(tok.totalTokens, 2350);
});

test("accumulates API tokens, converts USD to Uzbek So'm (UZS), and resets current key cleanly", async () => {
  const tmpFile = path.join(os.tmpdir(), `kotib_api_usage_test_${Date.now()}.json`);
  setUsageStoreFileForTests(tmpFile);

  try {
    // 1. Google Gemini Audio: 100 000 audio token ($0.10) + 50 000 text token ($0.015) + 20 000 output token ($0.05) = $0.165
    await recordGeminiUsage(
      {
        usageMetadata: {
          promptTokenCount: 150_000,
          candidatesTokenCount: 20_000,
          totalTokenCount: 170_000,
          promptTokensDetails: [
            { modality: "AUDIO", tokenCount: 100_000 },
            { modality: "TEXT", tokenCount: 50_000 },
          ],
        },
      },
      { isAudio: true, audioSeconds: 120 }
    );

    // 2. Groq Llama 70B: 10 000 input + 5 000 output = 15 000 token
    await recordGroqLlmUsage({
      usage: {
        prompt_tokens: 10_000,
        completion_tokens: 5_000,
        total_tokens: 15_000,
      },
    });

    // 3. Groq Whisper Turbo: 360 soniya (0.1 soat * $0.04 = $0.004)
    await recordGroqWhisperUsage({
      modelName: "whisper-large-v3-turbo",
      durationSec: 360,
    });

    // 4. TTS va Mijoz to'lovi (UZS):
    await recordTtsUsage(1250);
    await recordCustomerBilledUzs(5000);

    const rep = getApiUsageReport();
    assert.equal(rep.currentKey.totalTokens, 185_000);
    assert.equal(rep.total.totalTokens, 185_000);
    assert.equal(rep.currentKey.bucket.tts.characters, 1250);

    // 1$ = 13 000 so'm kurs bilan aniq UZS tekshiruvi:
    const customCalc = calculateBucketCosts(rep.currentKey.bucket, {
      usdToUzsRate: 13000,
      geminiAudioInputPer1M: 1.0,
      geminiTextInputPer1M: 0.3,
      geminiOutputPer1M: 2.5,
      groqLlmInputPer1M: 0.59,
      groqLlmOutputPer1M: 0.79,
      groqWhisperV3PerHour: 0.111,
      groqWhisperTurboPerHour: 0.04,
    });

    // Gemini: $0.10 + $0.015 + $0.05 = $0.165 -> 2 145 so'm
    assert.ok(Math.abs(customCalc.geminiUsd - 0.165) < 1e-9);
    assert.ok(Math.abs(customCalc.geminiUzs - 2145) < 1e-6);
    assert.ok(customCalc.totalUzs > 2300);
    assert.ok(customCalc.netProfitUzs > 2500);

    // 5. Yangi Google API token ulanganda faqat joriy Google hisoblagichi 0 bo'ladi, umumiy tarix saqlanadi:
    await resetCurrentKeyUsage("gemini");
    const afterReset = getApiUsageReport();
    assert.equal(afterReset.currentKey.bucket.gemini.totalTokens, 0);
    assert.equal(afterReset.currentKey.bucket.groq.llmTotalTokens, 15_000);
    assert.equal(afterReset.total.totalTokens, 185_000);

    assert.equal(formatUzsAmount(0), "0 so'm");
    assert.match(formatUzsAmount(14.52), /14,5 so'm/);
  } finally {
    setUsageStoreFileForTests(null);
    await fs.rm(tmpFile, { force: true }).catch(() => {});
  }
});
