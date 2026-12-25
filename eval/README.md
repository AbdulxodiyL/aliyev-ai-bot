# Kamol Aka AI — sifat o'lchovi (WER)

**WER** = so'z xatosi foizi. Past bo'lsa yaxshi (masalan 12% = 100 ta so'zdan 12 tasi xato).
Har safar modelni yoki sozlamani o'zgartirganda shu testni yurgizing — natijani raqamda ko'rasiz.

## 1. Test to'plamini yozib oling (1 marta, ~20 daqiqa)
1. [sentences_uz.txt](sentences_uz.txt) ichida 52 ta gap bor (oddiy, raqamli, IT, sheva, aralash).
2. Telefoningizdagi diktofonda **tabiiy ovozda** gaplarni o'qing. Har gap = 1 ta fayl.
   - Fayl nomi gap raqami bilan boshlansin: `001.m4a`, `002.m4a`, ... `052.m4a`
   - Raqamlarni **so'z bilan** ayting ("yigirma besh"), matnda esa `25` turadi — shuni tekshiramiz.
   - `sheva` gaplarni o'z shevangizda o'qing.
3. Fayllarni `eval/testset/audio/` papkasiga tashlang.
4. Hamma 52 tasi shart emas, lekin **kamida 20–30 ta** bo'lsin (kam bo'lsa natija ishonchsiz).

Muhim: bu gaplar **hech qachon o'qitishga** ishlatilmasin, aks holda natija soxta yaxshi chiqadi.

## 2. Ishga tushirish
```bat
npm run eval:prepare
npm run eval:run
```
Boshqa dvigatelni solishtirish:
```bat
npm run eval:run -- --engine groq --label groq_whisper
npm run eval:run -- --engine kamol --label kamol_v2
```

## 3. Natijani o'qish
- `WER`, `CER` — past bo'lsin. `Raqam aniqligi` — yuqori bo'lsin.
- Tur bo'yicha WER qaysi sohada zaif ekanini ko'rsatadi (raqam / sheva / IT).
- Eng yomon 5 ta gap kutilgan va eshitilgan matn bilan chiqadi.
- `eval/reports/history.csv` — hamma urinishlar tarixi.

## Faylni o'zingiz belgilash
Boshqa gap yozmoqchi bo'lsangiz `eval/testset/custom_references.json` yarating:
```json
[{ "file": "mening_gapim.m4a", "tag": "oddiy", "text": "Bu yerda to'g'ri matn." }]
```
