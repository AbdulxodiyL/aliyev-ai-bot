import assert from "node:assert/strict";
import test from "node:test";

import {
  sanitizePublicError,
  getGeminiModelCandidates,
} from "../src/aiTextService.js";

test("never leaks Gemini, Groq, Whisper, HuggingFace, or API keys in public errors", () => {
  const leaks = [
    new Error('Gemini API (404): {"error":{"message":"models/gemini-4-hydrogen is not found"}}'),
    new Error("Groq whisper-large-v3 (401): Invalid API Key gsk_12345"),
    new Error("Google key AQ.Ab8RN6Jo60sv error"),
    new Error("Hugging Face 402: hf_abc123 quota exceeded"),
    new Error("Kaggle ONNX eksport xatosi"),
  ];

  for (const err of leaks) {
    const publicMsg = sanitizePublicError(err);
    assert.doesNotMatch(
      publicMsg,
      /gemini|groq|whisper|hugging|kaggle|onnx|gsk_|hf_|AQ\.|hydrogen|404|401|402/i
    );
  }
});

test("builds fallback candidate list keeping primary model first", () => {
  const cands = getGeminiModelCandidates("gemini-4-hydrogen");
  assert.equal(cands[0], "gemini-4-hydrogen");
  assert.ok(cands.includes("gemini-3.5-flash-lite"));
  assert.ok(cands.includes("gemini-3-flash-preview"));
});
