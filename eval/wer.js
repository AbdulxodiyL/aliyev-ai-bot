import { cyrillicToLatin } from "../src/translit.js";
import { standardizeUzbekApostrophes, convertUzbekWordsToNumbers } from "../src/uzbekPhonetics.js";

const EMOJI_RE = /[\p{Extended_Pictographic}\uFE0F\u200D\u2753\u2757]/gu;
const MARKER_RE = /\[[^\]]*\]/g;

/**
 * Matnni solishtirish uchun bir xil ko'rinishga keltiradi:
 * kirill->lotin, apostrof birxillashtirish, emoji/belgilar olib tashlash, kichik harf.
 * Raqamlar (0-9) o'zgarishsiz qoladi.
 */
export function normalizeForWer(text, { numbersToDigits = false } = {}) {
  let t = String(text || "");
  t = t.replace(MARKER_RE, " ").replace(EMOJI_RE, " ");
  t = cyrillicToLatin(t);
  t = standardizeUzbekApostrophes(t).replace(/[‘’ʼʻ`´]/g, "'");
  if (numbersToDigits) t = convertUzbekWordsToNumbers(t);
  t = t.toLowerCase();
  t = t.replace(/[^\p{L}\p{N}'\-]+/gu, " ");
  t = t.replace(/(^|\s)[-']+/g, "$1").replace(/[-']+(\s|$)/g, "$1");
  return t.replace(/\s+/g, " ").trim();
}

/** Levenshtein + (S, D, I) hisoblash. */
export function editStats(refTokens, hypTokens) {
  const n = refTokens.length;
  const m = hypTokens.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = 0; i <= n; i++) dp[i][0] = i;
  for (let j = 0; j <= m; j++) dp[0][j] = j;

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = refTokens[i - 1] === hypTokens[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j - 1] + cost, dp[i - 1][j] + 1, dp[i][j - 1] + 1);
    }
  }

  let i = n;
  let j = m;
  let S = 0;
  let D = 0;
  let I = 0;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + (refTokens[i - 1] === hypTokens[j - 1] ? 0 : 1)) {
      if (refTokens[i - 1] !== hypTokens[j - 1]) S++;
      i--;
      j--;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      D++;
      i--;
    } else {
      I++;
      j--;
    }
  }
  return { S, D, I, N: n, errors: S + D + I };
}

export function wer(refText, hypText) {
  const ref = normalizeForWer(refText).split(" ").filter(Boolean);
  const hyp = normalizeForWer(hypText, { numbersToDigits: true }).split(" ").filter(Boolean);
  const st = editStats(ref, hyp);
  return { ...st, rate: st.N ? st.errors / st.N : hyp.length ? 1 : 0, refNorm: ref.join(" "), hypNorm: hyp.join(" ") };
}

export function cer(refText, hypText) {
  const ref = [...normalizeForWer(refText).replace(/\s+/g, " ")];
  const hyp = [...normalizeForWer(hypText, { numbersToDigits: true }).replace(/\s+/g, " ")];
  const st = editStats(ref, hyp);
  return { ...st, rate: st.N ? st.errors / st.N : hyp.length ? 1 : 0 };
}

/** Referensdagi raqamli so'zlar gipotezada aynan bor-yo'qligi. */
export function digitAccuracy(refText, hypText) {
  const refDigits = normalizeForWer(refText).split(" ").filter((w) => /\d/.test(w));
  if (refDigits.length === 0) return null;
  const hypPool = normalizeForWer(hypText, { numbersToDigits: true }).split(" ").filter(Boolean);
  let hit = 0;
  for (const d of refDigits) {
    const idx = hypPool.indexOf(d);
    if (idx >= 0) {
      hit++;
      hypPool.splice(idx, 1);
    }
  }
  return { total: refDigits.length, hit };
}
