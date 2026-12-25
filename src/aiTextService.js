import { config } from "./config.js";
import { recordGroqLlmUsage, recordGeminiUsage } from "./apiUsageStore.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function getGeminiModelCandidates(preferredModel) {
  const m = String(preferredModel || config.geminiModel || "").trim();
  const list = [];
  if (m) list.push(m);
  for (const fb of ["gemini-3.5-flash-lite", "gemini-3-flash-preview"]) {
    if (!list.includes(fb)) list.push(fb);
  }
  return list;
}

export function hasValidGeminiApiKey() {
  const k = String(config.geminiApiKey || "").trim();
  return k.length > 15 && (k.startsWith("AIza") || k.startsWith("AQ."));
}

/**
 * Mijoz va foydalanuvchilarga HECH QACHON ichki AI provayder nomlari
 * (Gemini, Groq, Whisper, Llama, HuggingFace, Kaggle, ONNX, API Key) ko'rinmasligini kafolatlaydi!
 */
export function sanitizePublicError(err) {
  const raw = String(err?.message || err || "Noma'lum xatolik").trim();

  if (/audioda aniq inson nutqi topilmadi/i.test(raw)) {
    return "Audioda aniq ovoz eshitilmadi. Iltimos, mikrofonga yaqinroq gapirib qayta yuboring.";
  }
  if (/fayl hajmi 2 gb/i.test(raw)) {
    return "Fayl hajmi 2 GB dan katta. Telegram maksimal 2 GB gacha ruxsat beradi.";
  }
  if (/yuklab bo'lmadi|file_path|mtproto/i.test(raw)) {
    return "Media faylni yuklab olishda uzilish bo'ldi. Iltimos, qayta yuborib ko'ring.";
  }
  if (/audio ishlov xatosi|ffmpeg/i.test(raw)) {
    return "Ushbu audio/video formatini o'qib bo'lmadi. Iltimos, MP3, OGG, M4A yoki MP4 formatda yuboring.";
  }
  if (/429|rate.?limit|quota/i.test(raw)) {
    return "Serverda so'rovlar ko'paydi. Iltimos, bir necha soniyadan so'ng qayta urinib ko'ring.";
  }

  const hasInternalLeak =
    /gemini|groq|whisper|llama|openai|hugging\s*face|hf_|gsk_|AQ\.|AIza|kaggle|onnx|googleapis|generativelanguage|api[_\s-]?key|400|401|402|403|404|500|503|\{[\s\S]*\}/i.test(
      raw
    );

  if (hasInternalLeak) {
    return "So'rovni qayta ishlashda vaqtinchalik xatolik yuz berdi. Iltimos, qaytadan urinib ko'ring.";
  }

  return raw.slice(0, 260);
}

async function fetchFastRetry(url, buildOptionsFn, maxRetries = 2, timeoutMs = 20_000) {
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
        const waitMs = retryHeader > 0 ? Math.min(5000, retryHeader * 1000) : (attempt + 1) * 1200;
        await sleep(waitMs);
        continue;
      }
      return resp;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await sleep((attempt + 1) * 800);
      }
    }
  }
  throw lastErr || new Error("Server bilan aloqa uzildi");
}

/**
 * TEZKOR WHITE-LABEL MATN AI (Tarjima, Xulosa, Savol-javob uchun ~0.8 soniya!):
 * 1) Tezkor LPU dvigatel (llama-3.3-70b-versatile)
 * 2) Zaxirada Google AI (gemini-4-hydrogen / gemini-2.5-flash)
 */
export async function generateAiText(
  userPrompt,
  systemPrompt = `Sen "${config.aiBrandName}" sun'iy intellekt yordamchisisan. Aniq, tabiiy va ravon javob ber.`
) {
  if (config.groqApiKey) {
    try {
      const resp = await fetchFastRetry(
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
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
            max_tokens: 4096,
            temperature: 0.15,
          }),
        })
      );

      if (resp.ok) {
        const data = await resp.json();
        const out = data?.choices?.[0]?.message?.content?.trim();
        await recordGroqLlmUsage(data, {
          promptChars: systemPrompt.length + userPrompt.length,
          outputChars: (out || "").length,
        }).catch(() => {});
        if (out) return out;
      }
    } catch (err) {
      console.warn("[AI Text] LPU dvigatel ogohlantirishi:", err.message);
    }
  }

  if (hasValidGeminiApiKey()) {
    for (const model of getGeminiModelCandidates(config.geminiModel)) {
      try {
        const url =
          `https://generativelanguage.googleapis.com/v1beta/models/` +
          `${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;

        const resp = await fetchFastRetry(url, () => ({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ parts: [{ text: userPrompt }] }],
            generationConfig: { temperature: 0.15, maxOutputTokens: 4096 },
          }),
        }));

        if (resp.status === 404) continue;
        if (resp.ok) {
          const data = await resp.json();
          const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
          await recordGeminiUsage(data, {
            isAudio: false,
            promptChars: systemPrompt.length + userPrompt.length,
            outputChars: (text || "").length,
            audioSeconds: 0,
          }).catch(() => {});
          if (text) return text;
        }
      } catch {}
    }
  }

  throw new Error("Matn xizmati vaqtincha band. Birozdan so'ng qayta urinib ko'ring.");
}
