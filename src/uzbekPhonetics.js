/**
 * O'ZBEK NUTQINI AKUSTIK FILTRLASH, EMOTSIYA/PAUZA DETEKTORI
 * VA SO'Z-SONLARNI RAQAMGA O'GIRISH ALGORITMI (uzbekPhonetics.js)
 */

const WHISPER_GHOST_PATTERNS = [
  /редактор субтитров/i,
  /корректор\s+[а-яё.]+/i,
  /продолжение следует/i,
  /субтитры сделал/i,
  /dimatorzok/i,
  /amara\.org/i,
  /thank you for watching/i,
  /thanks for watching/i,
  /please subscribe/i,
  /subtitrlar muallifi/i,
  /kanalga obuna bo['‘`ʼ]?ling va layk/i,
];

/**
 * Siklga tushib 4+ marta takrorlanib qolgan Whisper gallyutsinatsiyasini qisqartiradi
 * (Lekin 2-3 martalik tabiiy duduqlanishni saqlab qoladi, shunda duduqlanish emojisi 😅 ishlaydi!)
 */
export function collapseRepetitiveLoops(text) {
  if (!text) return "";
  return text
    .replace(/\b(\S+(?:\s+\S+){0,3})(?:[,.!?\s]+\1){4,}/gi, "$1")
    .replace(/(.)\1{7,}/g, "$1$1$1")
    .trim();
}

export function standardizeUzbekApostrophes(text) {
  if (!text) return "";
  return text
    .replace(/([OoGg])[‘`´ʼʻ']/g, "$1'")
    .replace(/([A-Za-z])[ʼʻ`´]/g, "$1'")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/**
 * O'ZBEKCHA SO'Z BILAN YOZILGAN BARCHA SONLARNI RAQAMGA (0-9) AYLANTIRUVCHI MORFOLOGIK PARSER!
 * Masalan:
 *   "yigirma beshta" -> "25 ta"
 *   "ikki ming yigirma oltinchi yil" -> "2026-yil"
 *   "uch yuz ellik ming" -> "350000"
 *   "birinchi qadam" -> "1-qadam"
 * ("birga", "biror", "bir-biriga", "biroz" kabi olmosh/ravishlarga tegmaydi!)
 */
const UZ_UNITS = {
  nol: 0,
  bir: 1,
  bitta: 1,
  ikki: 2,
  uch: 3,
  "to'rt": 4,
  tort: 4,
  besh: 5,
  olti: 6,
  yetti: 7,
  sakkiz: 8,
  "to'qqiz": 9,
  toqqiz: 9,
};

const UZ_TENS = {
  "o'n": 10,
  on: 10,
  yigirma: 20,
  "o'ttiz": 30,
  ottiz: 30,
  qirq: 40,
  ellik: 50,
  oltmish: 60,
  yetmish: 70,
  sakson: 80,
  "to'qson": 90,
  toqson: 90,
};

const UZ_MULTIPLIERS = {
  yuz: 100,
  ming: 1000,
  million: 1_000_000,
  milliard: 1_000_000_000,
};

// "bir" so'zi son emas, mavhum ibora bo'lib keladigan keyingi so'zlar:
const NON_NUMERIC_BIR_FOLLOWERS = new Set([
  "xil",
  "ga",
  "gina",
  "pas",
  "zum",
  "zumda",
  "oz",
  "necha",
  "nechta",
  "qancha",
  "qator",
  "ma'noda",
  "хил",
  "yo'la",
  "chetda",
  "tomondan",
  "vaqtning",
]);

const NON_NUMERIC_MING_FOLLOWERS = new Set([
  "rahmat",
  "bor",
  "afsus",
  "shukur",
  "qulluq",
  "la'nat",
  "lanat",
]);

function parseNumberToken(rawToken) {
  // Tinish belgilarini ajratib olamiz
  const leadMatch = rawToken.match(/^([("'«„]*)(.*?)([.,!?;:)"'»]*)$/);
  const prefix = leadMatch ? leadMatch[1] : "";
  const coreOrig = leadMatch ? leadMatch[2] : rawToken;
  const punctuation = leadMatch ? leadMatch[3] : "";

  const lower = standardizeUzbekApostrophes(coreOrig).toLowerCase();

  // Raqam ko'rinishida kelgan sonlar ("700", "3", "1.5", "2,5") — keyinidan "ming / million" kelsa ko'paytirish uchun!
  if (/^\d+(?:[.,]\d+)?$/.test(lower)) {
    return {
      value: Number(lower.replace(",", ".")),
      type: "digit",
      suffix: "",
      prefix,
      punctuation,
      rawCore: lower,
    };
  }

  // "bir-biriga", "bitta-bitta" kabi chiziqchali takrorlarga tegmaymiz
  if (lower.includes("-")) return null;

  if (lower === "bitta") {
    return { value: 1, type: "unit", suffix: " ta", prefix, punctuation, rawCore: lower };
  }

  let base = lower;
  let suffix = "";

  // Qo'shimchalarni tekshiramiz: -inchi/-nchi (tartib son), -ta (dona), va ko'paytiruvchilardagi kelishik/yuklamalar (-mi, -dan, -ga, -ni, -lik)
  const ordinalBase = ["nchi", "inchi"]
    .map((ending) => (base.endsWith(ending) ? base.slice(0, -ending.length) : ""))
    .find(
      (candidate) =>
        Object.prototype.hasOwnProperty.call(UZ_UNITS, candidate) ||
        Object.prototype.hasOwnProperty.call(UZ_TENS, candidate) ||
        Object.prototype.hasOwnProperty.call(UZ_MULTIPLIERS, candidate)
    );
  const countMatch = base.match(/^(.+?)(tadan|tasi|ta)$/);
  const multCaseMatch = base.match(
    /^(yuz|ming|million|milliard)(mi|dan|da|gacha|ga|ni|ning|lik|cha|lab)$/
  );

  if (ordinalBase) {
    base = ordinalBase;
    suffix = "-";
  } else if (countMatch) {
    base = countMatch[1];
    const sfx = countMatch[2];
    suffix = sfx === "ta" ? " ta" : ` ${sfx}`;
  } else if (multCaseMatch) {
    base = multCaseMatch[1];
    suffix = ` ${multCaseMatch[2]}`;
  }

  // "o'n" bilan "on" ni adashtirmaslik (faqat apostrofli "o'n" yoki ketma-ket son ichida)
  if (base === "on" && !suffix && coreOrig === "on") {
    return null;
  }

  if (Object.prototype.hasOwnProperty.call(UZ_UNITS, base)) {
    return { value: UZ_UNITS[base], type: "unit", suffix, prefix, punctuation, rawCore: base };
  }
  if (Object.prototype.hasOwnProperty.call(UZ_TENS, base)) {
    return { value: UZ_TENS[base], type: "ten", suffix, prefix, punctuation, rawCore: base };
  }
  if (Object.prototype.hasOwnProperty.call(UZ_MULTIPLIERS, base)) {
    return {
      value: UZ_MULTIPLIERS[base],
      type: "mult",
      suffix,
      prefix,
      punctuation,
      rawCore: base,
    };
  }

  return null;
}

export function convertUzbekWordsToNumbers(text) {
  if (!text) return "";

  const lines = text.split("\n");
  const convertedLines = lines.map((line) => {
    const tokens = line.split(/\s+/);
    if (tokens.length === 0) return line;

    const out = [];
    let i = 0;

    while (i < tokens.length) {
      const firstParsed = parseNumberToken(tokens[i]);
      if (!firstParsed) {
        out.push(tokens[i]);
        i++;
        continue;
      }

      const nextRawWord = (tokens[i + 1] || "")
        .toLowerCase()
        .replace(/[.,!?;:)"'»]+$/g, "");
      const secondParsed = i + 1 < tokens.length ? parseNumberToken(tokens[i + 1]) : null;

      // Raqam tokeni ("700", "90") FAQAT keyinidan "yuz / ming / million / milliard" kelsagina ko'paytiriladi!
      // Telefon raqamlari ("90 123 45 67") yoki oddiy raqamlarga tegmaymiz!
      if (firstParsed.type === "digit") {
        if (firstParsed.punctuation || !secondParsed || secondParsed.type !== "mult") {
          out.push(tokens[i]);
          i++;
          continue;
        }
      }

      // Maxsus holat: yakka "bir" so'zidan keyin "xil", "necha", "tomondan" kelsa -> son emas!
      if (
        firstParsed.rawCore === "bir" &&
        !firstParsed.suffix &&
        !secondParsed &&
        NON_NUMERIC_BIR_FOLLOWERS.has(nextRawWord)
      ) {
        out.push(tokens[i]);
        i++;
        continue;
      }

      // Maxsus holat: "ming rahmat", "ming bor uzr", "ming shukur" -> son emas!
      if (
        firstParsed.rawCore === "ming" &&
        !firstParsed.suffix &&
        !secondParsed &&
        NON_NUMERIC_MING_FOLLOWERS.has(nextRawWord)
      ) {
        out.push(tokens[i]);
        i++;
        continue;
      }

      // Ketma-ket kelgan murakkab son zanjirini yig'amiz (masalan: "700 ming" -> 700000, "ikki ming yigirma oltinchi" -> 2026-)
      const chain = [firstParsed];
      let j = i + 1;
      while (!chain[chain.length - 1].punctuation && !chain[chain.length - 1].suffix && j < tokens.length) {
        const nxt = parseNumberToken(tokens[j]);
        if (!nxt) break;
        // Ikkita alohida raqam ("90" va "123") bir-biriga qo'shilib ketmasligi uchun:
        if (nxt.type === "digit" && chain[chain.length - 1].type !== "mult") break;
        chain.push(nxt);
        j++;
      }

      // Zanjir qiymatini hisoblash:
      let total = 0;
      let currentGroup = 0;

      for (const item of chain) {
        if (item.type === "mult") {
          if (item.value === 100) {
            currentGroup = (currentGroup === 0 ? 1 : currentGroup) * 100;
          } else {
            // ming, million, milliard
            currentGroup = (currentGroup === 0 ? 1 : currentGroup) * item.value;
            total += currentGroup;
            currentGroup = 0;
          }
        } else {
          currentGroup += item.value;
        }
      }
      total = Math.round(total + currentGroup);

      const first = chain[0];
      const last = chain[chain.length - 1];

      // Agar tartib son "-" bilan tugasa va keyingi so'z "yil", "qadam", "o'rin", "sinf", "qism" kabi so'z bo'lsa ulab yozamiz ("2026-yil")
      if (last.suffix === "-" && j < tokens.length && !last.punctuation) {
        out.push(`${first.prefix}${total}-${tokens[j]}`);
        i = j + 1;
      } else {
        out.push(`${first.prefix}${total}${last.suffix}${last.punctuation}`);
        i = j;
      }
    }

    return out.join(" ");
  });

  return convertedLines.join("\n");
}

/**
 * Aralash STT natijasida paydo bo'lgan katta raqamlarni o'zbekcha pul
 * formatiga keltiradi va Vodiy/hududiy sheva so'zlarini tabiiy tekislaydi.
 */
export function normalizeUzbekMoneyAndDigits(text) {
  if (!text) return "";

  const preserveCase = (orig, replacement) => {
    if (!orig) return replacement;
    if (orig[0] === orig[0].toUpperCase() && orig[0] !== orig[0].toLowerCase()) {
      return replacement[0].toUpperCase() + replacement.slice(1);
    }
    return replacement;
  };

  let normalized = text
    .replace(/\b(pullash|pullas)\b/gi, (m) => preserveCase(m, "xullas"))
    .replace(/\bhullas\b/gi, (m) => preserveCase(m, "xullas"))
    // Vodiy shevasidagi "cho'chimen / chochimen / qo'rqmen / shoshmen" iboralari:
    .replace(/\bcho['‘`ʼ]?chimen\b/gi, (m) => preserveCase(m, "cho'chimang"))
    .replace(/\bqo['‘`ʼ]?rqmen\b/gi, (m) => preserveCase(m, "qo'rqmang"))
    .replace(/\bshoshmen\b/gi, (m) => preserveCase(m, "shoshmang"))
    .replace(/\bxafa\s+bo['‘`ʼ]?men\b/gi, (m) => preserveCase(m, "xafa bo'lmang"));

  // Agar eski/xom chiqishda "700 1000" yoki "3 1 000 000" bo'lib qolgan bo'lsa ham to'g'rilash:
  normalized = normalized
    .replace(/\b(\d{1,3})\s+1\s*000\s*000\b/g, (_, n) => String(Number(n) * 1_000_000))
    .replace(/\b(\d{1,3})\s+1000\b/g, (_, n) => String(Number(n) * 1000));

  normalized = normalized.replace(/(^|[.!?;]\s*)(xullas)\b/gi, "$1Xullas");

  normalized = normalized.replace(/(?<![\d])(\d{4,})(?![\d])/g, (raw) => {
    if (raw.length === 4) return raw;
    if (raw.length >= 10) return raw;

    const grouped = raw.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
    return grouped;
  });

  normalized = normalized
    .replace(/(\d)\s+so['`’]?m\b/gi, "$1 so'm")
    .replace(/(\d)\s+(?=\d{3}\b)/g, "$1 ");

  return normalized
    .replace(/[ \t]+([,.;!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Whisper verbose_json javobidan:
 * 1. Shovqin va arvoh gallyutsinatsiyalarni filtrlaydi
 * 2. Akustik O'ylanish Pauzalari (>= 1.8s gap) va Past/Tushunarsiz Ovoz joylarini (avg_logprob < -0.95)
 *    aniqlab, AI Sintezator mos emoji (🤔, 🔇❓) qo'ya olishi uchun belgilab beradi!
 */
export function filterAndScoreWhisperOutput(data, offsetSec = 0) {
  if (!data) {
    return { text: "", annotatedText: "", segments: [], confidence: 0 };
  }

  const rawSegments = Array.isArray(data.segments) ? data.segments : [];
  if (rawSegments.length === 0) {
    const clean = collapseRepetitiveLoops((data.text || "").trim());
    const isGhost = WHISPER_GHOST_PATTERNS.some((rx) => rx.test(clean));
    const finalClean = isGhost ? "" : clean;
    return {
      text: finalClean,
      annotatedText: finalClean,
      segments: [],
      confidence: finalClean ? 72 : 0,
    };
  }

  const validSegments = [];
  const textParts = [];
  const annotatedParts = [];
  let weightedConfSum = 0;
  let totalDur = 0;
  let prevEndSec = null;

  for (const s of rawSegments) {
    const noSpeech = Number(s.no_speech_prob ?? 0);
    const avgLogprob = Number(s.avg_logprob ?? -0.45);
    const compRatio = Number(s.compression_ratio ?? 1.2);
    let segText = (s.text || "").trim();

    if (!segText) continue;

    // 1. Sukunat/shovqin ehtimoli juda yuqori va logprob o'ta past bo'lsa -> bo'sh shovqin
    if (noSpeech > 0.88 && avgLogprob < -1.15) continue;
    if (noSpeech > 0.95 && avgLogprob < -0.8) continue;

    // 2. YouTube arvoh subtitr gallyutsinatsiyasi bo'lsa -> o'chiramiz
    if (WHISPER_GHOST_PATTERNS.some((rx) => rx.test(segText))) continue;

    // 3. Sikl takrorlanishini tozalash
    if (compRatio > 2.4) {
      segText = collapseRepetitiveLoops(segText);
      if (!segText || avgLogprob < -1.25) continue;
    }

    const start = Math.max(0, Number(s.start || 0) + offsetSec);
    const end = Math.max(start + 0.4, Number(s.end || start + 2) + offsetSec);
    const dur = Math.max(0.4, end - start);

    // AKUSTIK O'YLANISH PAUZASI DETEKTORI: ikki gap orasida >= 1.9s pauza bo'lsa
    if (prevEndSec !== null && start - prevEndSec >= 1.9) {
      annotatedParts.push("[OYLANISH_PAUZASI 🤔]");
    }
    prevEndSec = end;

    const segProb = Math.exp(Math.max(-3.0, Math.min(0, avgLogprob))) * (1 - 0.35 * noSpeech);
    weightedConfSum += segProb * dur;
    totalDur += dur;

    textParts.push(segText);

    // AKUSTIK TUSHUNARSIZ / G'O'LDIRAGAN TOVUSH DETEKTORI: logprob juda past bo'lsa
    if (avgLogprob < -0.92 || (noSpeech > 0.65 && avgLogprob < -0.75)) {
      annotatedParts.push(`[PAST_TUSHUNARSIZ_TOVUSH 🔇❓: "${segText}"]`);
    } else {
      annotatedParts.push(segText);
    }

    validSegments.push({ start, end, text: segText });
  }

  let combinedText = collapseRepetitiveLoops(textParts.join(" ").trim());
  let annotatedText = collapseRepetitiveLoops(annotatedParts.join(" ").trim());

  // Qisqa yoki past ovozda yozilgan voice xabarlarda no_speech_prob baland chiqib,
  // barcha segmentlar filtrlanib ketgan bo'lsa — arvoh bo'lmagan asl matnni saqlab qolamiz!
  if (!combinedText && data.text) {
    const rawFallback = collapseRepetitiveLoops(String(data.text).trim());
    if (rawFallback && !WHISPER_GHOST_PATTERNS.some((rx) => rx.test(rawFallback))) {
      combinedText = rawFallback;
      annotatedText = rawFallback;
    }
  }

  const confidence =
    totalDur > 0 && combinedText
      ? Math.round(Math.min(99, Math.max(10, (weightedConfSum / totalDur) * 100)))
      : combinedText
      ? 75
      : 0;

  return {
    text: combinedText,
    annotatedText: annotatedText || combinedText,
    segments: validSegments,
    confidence,
  };
}

/**
 * LLM sintezatordan chiqqan yakuniy matnni tozalab, barcha qolib ketgan so'z-sonlarni ham
 * 100% arab raqamiga (0-9) o'tkazib qaytaradi!
 */
export function validateSynthesizedUzbek(synthesized, anchorText, fallbackText) {
  let target = synthesized && synthesized.trim() ? synthesized.trim() : fallbackText || anchorText || "";

  let clean = target
    .replace(/^(mana\s+[^:\n]{1,40}:\s*)/i, "")
    .replace(/^(tayyor\s+matn:\s*)/i, "")
    .replace(/^["«]([\s\S]+)["»]$/, "$1")
    // Ichki texnik markerlar qolib ketgan bo'lsa chiroyli emojiga almashtirish:
    .replace(/\[OYLANISH_PAUZASI\s*🤔?\]/gi, "🤔")
    .replace(/\[PAST_TUSHUNARSIZ_TOVUSH\s*🔇?❓?:\s*"([^"]*)"\]/gi, "$1 🔇❓")
    .replace(/\[PAST_TUSHUNARSIZ_TOVUSH[^\]]*\]/gi, "🔇❓")
    .trim();

  if (anchorText && anchorText.length > 0) {
    if (clean.length > anchorText.length * 3.5 + 80) {
      clean = fallbackText || anchorText;
    }
  }

  if (/\[OQIM-\d/i.test(clean) || /\[MAXSUS LUG'AT\]/i.test(clean)) {
    clean = fallbackText || anchorText;
  }

  const standardized = clean
    .split(/\r?\n/)
    .map((line) => standardizeUzbekApostrophes(line))
    .join("\n")
    .trim();

  // Yakuniy kafolat: matnda so'z bilan yozilib qolgan sonlar va pul raqamlari
  // ham bir xil formatga keladi.
  return normalizeUzbekMoneyAndDigits(convertUzbekWordsToNumbers(standardized));
}
