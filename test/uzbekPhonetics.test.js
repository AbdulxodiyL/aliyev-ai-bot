import assert from "node:assert/strict";
import test from "node:test";

import {
  convertUzbekWordsToNumbers,
  normalizeUzbekMoneyAndDigits,
} from "../src/uzbekPhonetics.js";

test("converts ordinal numbers whose suffix can match more than one ending", () => {
  assert.equal(convertUzbekWordsToNumbers("oltinchi"), "6-");
  assert.equal(convertUzbekWordsToNumbers("birinchi qadam"), "1-qadam");
});

test("converts compound ordinal years", () => {
  assert.equal(convertUzbekWordsToNumbers("ikki ming yigirma oltinchi yil"), "2026-yil");
});

test("keeps non-numeric 'bir' and 'ming' expressions unchanged", () => {
  assert.equal(convertUzbekWordsToNumbers("bir xil"), "bir xil");
  assert.equal(convertUzbekWordsToNumbers("ming rahmat"), "ming rahmat");
});

test("multiplies digit + ming/million without inserting extra 1 (fixes 700 1000 and 3 1 000 000 bug!)", () => {
  const raw =
    "Kecha taymdan 700 ming so'm qarzsiz deb SMS keluvdi. Anavi ukangga 2 millionmi, 3 million berdim. Dading ham 600 ming ovoldi.";
  const result = normalizeUzbekMoneyAndDigits(convertUzbekWordsToNumbers(raw));
  assert.equal(
    result,
    "Kecha taymdan 700 000 so'm qarzsiz deb SMS keluvdi. Anavi ukangga 2 000 000 mi, 3 000 000 berdim. Dading ham 600 000 ovoldi."
  );
});

test("preserves phone numbers without merging separate digits", () => {
  const res = normalizeUzbekMoneyAndDigits(convertUzbekWordsToNumbers("Telefon raqamim 90 123 45 67."));
  assert.equal(res, "Telefon raqamim 90 123 45 67.");
});

test("formats large Uzbek currency and digit runs", () => {
  assert.equal(
    normalizeUzbekMoneyAndDigits("Xullas menga 700000 topib ber. Ukamga 3000000 berilgan. 600000 oldi."),
    "Xullas menga 700 000 topib ber. Ukamga 3 000 000 berilgan. 600 000 oldi."
  );
});

test("formats million and keeps four-digit years intact", () => {
  assert.equal(normalizeUzbekMoneyAndDigits("2026-yilda 3000000 so'm"), "2026-yilda 3 000 000 so'm");
});

test("normalizes common STT mistakes for xullas and Vodiy dialect cho'chimen", () => {
  assert.equal(normalizeUzbekMoneyAndDigits("Pullash, menga pul kerak."), "Xullas, menga pul kerak.");
  assert.equal(normalizeUzbekMoneyAndDigits("Hullas uni payt"), "Xullas uni payt");
  assert.equal(normalizeUzbekMoneyAndDigits("Chochimen uka, hammasi yaxshi bo'ladi."), "Cho'chimang uka, hammasi yaxshi bo'ladi.");
});
