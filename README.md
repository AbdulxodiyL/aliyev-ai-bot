# 🎙 Kotib UZ AI (Node.js) — O'zbekcha Audio va Videolarni Matnga Aylantiruvchi Telegram Bot

100% **Node.js** (`grammY` + `ffmpeg-static` + `docx` + `HuggingFace / Groq / Gemini / Lokal ONNX Whisper`) da yozilgan `@Kotibaibot` analogi!

---

## 🚀 1. Qanday ishga tushiriladi? (Juda oson!)

Kompyuteringizda Node.js o'rnatilgan bo'lsa kifoya (FFmpeg ham o'zi avtomatik `npm install` ichida o'rnatiladi):

### Usul A (1 ta bosish bilan):
Papkadagi **`start_bot.bat`** fayli ustiga ikki marta bosing!

### Usul B (Terminal orqali):
```bash
cd C:\Users\abdul\.gemini\antigravity\scratch\kotib-uz-bot-nodejs
npm install
npm start
```

Bot yongach Telegram'dan o'z botingizga kirib `/start` bosing va ovozli xabar, MP3 audio yoki MP4 video yuboring!

---

## 🧠 2. Kino va audiolarda o'z AI modelingizni qanday o'qitib Node.js botga ulaysiz?

1. **Kinolarni bo'laklash (Node.js da):**
   - O'zbekcha kino va audiolarni `training/raw_media/` papkasiga tashlang (yonida `.srt` subtitri bo'lsa yanada zo'r — avtomatik aniq gaplarga kesadi).
   - Terminalda ishga tushiring:
     ```bash
     node training/prepare_dataset.js
     ```
   - `training/dataset/metadata.csv` faylini tekshirib, `dataset` papkasini ZIP qiling.

2. **Google Colab bepul GPU'da o'qitish:**
   - [colab.research.google.com](https://colab.research.google.com) saytiga kiring.
   - `C:\Users\abdul\.gemini\antigravity\scratch\kotib-uz-bot\training\Colab_Uzbek_Whisper_FineTune.ipynb` faylini yuklab, **T4 GPU** da ishga tushiring.
   - Model o'qib bo'lgach, avtomatik sizning Hugging Face akkauntingizga (`sizning_login/uzbek-kotib-whisper-v1`) yuklanadi!

3. **Node.js botga ulash:**
   - `.env` faylini ochib, bor-yo'g'i bitta qatorni o'zingiz o'qitgan model nomiga o'zgartirasiz:
     ```env
     HF_STT_MODEL=sizning_login/uzbek-kotib-whisper-v1
     ```
   - Bo'ldi! Node.js botingiz endi siz kino va audiolarda o'qitgan shaxsiy AI modelingiz orqali ishlaydi!
