const LAT_TO_CYR_MULTI = [
  ["O'", "Ў"], ["O‘", "Ў"], ["O`", "Ў"], ["Oʼ", "Ў"],
  ["o'", "ў"], ["o‘", "ў"], ["o`", "ў"], ["oʼ", "ў"],
  ["G'", "Ғ"], ["G‘", "Ғ"], ["G`", "Ғ"], ["Gʼ", "Ғ"],
  ["g'", "ғ"], ["g‘", "ғ"], ["g`", "ғ"], ["gʼ", "ғ"],
  ["Sh", "Ш"], ["SH", "Ш"], ["sh", "ш"],
  ["Ch", "Ч"], ["CH", "Ч"], ["ch", "ч"],
  ["Yo", "Ё"], ["YO", "Ё"], ["yo", "ё"],
  ["Yu", "Ю"], ["YU", "Ю"], ["yu", "ю"],
  ["Ya", "Я"], ["YA", "Я"], ["ya", "я"],
  ["Ts", "Ц"], ["TS", "Ц"], ["ts", "ц"],
];

const LAT_TO_CYR_SINGLE = {
  A: "А", a: "а",
  B: "Б", b: "б",
  D: "Д", d: "д",
  E: "Э", e: "е",
  F: "Ф", f: "ф",
  G: "Г", g: "г",
  H: "Ҳ", h: "ҳ",
  I: "И", i: "и",
  J: "Ж", j: "ж",
  K: "К", k: "к",
  L: "Л", l: "л",
  M: "М", m: "м",
  N: "Н", n: "н",
  O: "О", o: "о",
  P: "П", p: "п",
  Q: "Қ", q: "қ",
  R: "Р", r: "р",
  S: "С", s: "с",
  T: "Т", t: "т",
  U: "У", u: "у",
  V: "В", v: "в",
  X: "Х", x: "х",
  Y: "Й", y: "й",
  Z: "З", z: "з",
  "'": "ъ", "’": "ъ", "ʼ": "ъ", "`": "ъ",
};

const CYR_TO_LAT_MAP = {
  А: "A", а: "a",
  Б: "B", б: "b",
  В: "V", в: "v",
  Г: "G", г: "g",
  Ғ: "G'", ғ: "g'",
  Д: "D", д: "d",
  Е: "E", е: "e",
  Ё: "Yo", ё: "yo",
  Ж: "J", ж: "j",
  З: "Z", з: "z",
  И: "I", и: "i",
  Й: "Y", й: "y",
  К: "K", к: "k",
  Қ: "Q", қ: "q",
  Л: "L", л: "l",
  М: "M", м: "m",
  Н: "N", н: "n",
  О: "O", о: "o",
  Ў: "O'", ў: "o'",
  П: "P", п: "p",
  Р: "R", р: "r",
  С: "S", с: "s",
  Т: "T", т: "t",
  У: "U", у: "u",
  Ф: "F", ф: "f",
  Х: "X", х: "x",
  Ҳ: "H", ҳ: "h",
  Ц: "Ts", ц: "ts",
  Ч: "Ch", ч: "ch",
  Ш: "Sh", ш: "sh",
  Ъ: "'", ъ: "'",
  Ь: "", ь: "",
  Э: "E", э: "e",
  Ю: "Yu", ю: "yu",
  Я: "Ya", я: "ya",
  Ы: "I", ы: "i",
  // Qo'shni turkiy kirill harflari tushib qolsa ham toza o'zbek lotiniga o'girish:
  Ҟ: "Q", ҟ: "q",
  Қ: "Q", қ: "q",
  Ӟ: "O'", ӟ: "o'",
  Ө: "O'", ө: "o'",
  Ү: "U", ү: "u",
  Ұ: "U", ұ: "u",
  Ң: "Ng", ң: "ng",
  Ҷ: "J", ҷ: "j",
  Ә: "A", ә: "a",
  І: "I", і: "i",
  Ғ: "G'", ғ: "g'",
};

const CYR_VOWELS = new Set(["А", "а", "О", "о", "У", "у", "Ў", "ў", "И", "и", "Э", "э", "Е", "е", "Ё", "ё", "Ю", "ю", "Я", "я"]);

export function latinToCyrillic(input) {
  let text = input.replace(/\be/g, "э").replace(/\bE/g, "Э");

  for (const [lat, cyr] of LAT_TO_CYR_MULTI) {
    text = text.split(lat).join(cyr);
  }

  let out = "";
  for (const ch of text) {
    out += LAT_TO_CYR_SINGLE[ch] ?? ch;
  }
  return out;
}

export function cyrillicToLatin(input) {
  if (!input) return "";
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const prev = i > 0 ? input[i - 1] : " ";

    // So'z boshida yoki unlidan keyin kelgan 'Е/е' -> 'Ye/ye'
    if (ch === "Е" || ch === "е") {
      const isStartOrAfterVowel = !/[А-Яа-яЁёЎўҚқҒғҲҳ]/.test(prev) || CYR_VOWELS.has(prev);
      if (isStartOrAfterVowel) {
        out += ch === "Е" ? "Ye" : "ye";
        continue;
      }
    }
    out += CYR_TO_LAT_MAP[ch] ?? ch;
  }
  return out;
}
