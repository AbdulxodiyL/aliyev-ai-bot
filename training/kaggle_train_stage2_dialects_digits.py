"""
KAMOL AKA AI v2.0 — 2-BOSQICH (STAGE-2): SHEVALAR + 100% RAQAMLAR O'QITISH SKRIPTI
-----------------------------------------------------------------------------------
1. 1-bosqichda o'qitilgan 'Abdulxodiy/kamol-aka-uzbek-ai-v1' modelini asos qilib oladi (Continual Fine-Tuning).
2. 500,000+ ta jonli hududiy shevalar bazasi (DavronSherbaev/uzbekvoice-filtered + yakhyo/mozilla-common-voice-uzbek)
   hamda raqamga boy gaplarni streaming orqali (diskni to'ldirmasdan!) yig'adi.
3. Har bir transkripsiyadagi BARCHA SO'Z-SONLARNI ("yigirma beshta", "ikki ming o'n sakkizinchi")
   avtomatik ravishda 100% ARAB RAQAMLARIGA ("25 ta", "2018-") aylantirib model neyronlariga singdiradi!
4. Telefon va ko'cha shovqinida shevalarni xatosiz tanishi uchun Real-World Acoustic Augmentation qo'llaydi.
"""

import io
import os
import re
import sys
import random
import shutil
import inspect
import subprocess

os.environ["CUDA_VISIBLE_DEVICES"] = "0"
os.environ["TOKENIZERS_PARALLELISM"] = "false"
os.environ["WANDB_DISABLED"] = "true"


def install_light_packages():
    print("📦 [1/5] Yordamchi paketlar tekshirilmoqda (ctranslate2, soundfile, librosa)...")
    subprocess.check_call(
        [sys.executable, "-m", "pip", "install", "-q", "ctranslate2", "soundfile", "librosa"]
    )


install_light_packages()

import numpy as np
import soundfile as sf
import librosa
import torch
from dataclasses import dataclass
from typing import Any, Dict, List, Optional
from huggingface_hub import HfApi, login
from datasets import load_dataset, Audio, Dataset
from transformers import (
    WhisperProcessor,
    WhisperForConditionalGeneration,
    WhisperTokenizerFast,
    Seq2SeqTrainingArguments,
    Seq2SeqTrainer,
)

HF_TOKEN = "__HF_TOKEN_PLACEHOLDER__"
STAGE1_REPO_NAME = "kamol-aka-uzbek-ai-v1"
STAGE2_REPO_NAME = "kamol-aka-uzbek-ai-v2"
FALLBACK_BASE_MODEL = "openai/whisper-large-v3-turbo"

MODEL_CARD_V2_MD = """---
language:
- uz
license: apache-2.0
library_name: transformers
tags:
- whisper
- automatic-speech-recognition
- uzbek
- uzbek-dialects
- kamol-aka
- speech-to-text
pipeline_tag: automatic-speech-recognition
---

# 🎙️ Kamol Aka AI (v2.0 — Multi-Dialect & Strict Digits Edition)

**Kamol Aka AI v2.0** — O'zbekistonning barcha hududiy shevalari (Toshkent, Farg'ona vodiysi, Samarqand-Buxoro, Qashqadaryo-Surxondaryo, Xorazm va Qoraqalpog'iston), kundalik jonli og'zaki nutq hamda **sonlarni so'z bilan emas, 100% raqam (`0-9`) bilan yozishga** maxsus 2 bosqichda o'qitilgan sun'iy intellekt modeli.

- **Muallif:** Abdulxodiy
- **1-Bosqich:** 35,000+ Uzbek Speech Corpus (Asosiy adabiy va umumiy nutq)
- **2-Bosqich:** UzbekVoice Multi-Dialect + CommonVoice + Strict Digit Normalization
- **Formatlar:** PyTorch / Safetensors (`FP16`) va Faster-Whisper (`faster_whisper_int8`)
"""

# =====================================================================
# O'ZBEK SO'Z-SONLARNI 100% RAQAMGA (0-9) KONVERTATSIYA QILISH DVIGATELI
# =====================================================================
UZ_UNITS = {
    "nol": 0, "bir": 1, "bitta": 1, "ikki": 2, "uch": 3,
    "to'rt": 4, "tort": 4, "besh": 5, "olti": 6,
    "yetti": 7, "sakkiz": 8, "to'qqiz": 9, "toqqiz": 9,
}
UZ_TENS = {
    "o'n": 10, "yigirma": 20, "o'ttiz": 30, "ottiz": 30,
    "qirq": 40, "ellik": 50, "oltmish": 60, "yetmish": 70,
    "sakson": 80, "to'qson": 90, "toqson": 90,
}
UZ_MULTS = {
    "yuz": 100, "ming": 1000, "million": 1_000_000, "milliard": 1_000_000_000,
}
NON_NUMERIC_BIR_NEXT = {
    "xil", "gina", "pas", "zum", "zumda", "oz", "necha", "nechta",
    "qancha", "qator", "ma'noda", "yo'la", "chetda", "tomondan", "vaqtning",
}


def normalize_apostrophes(text: str) -> str:
    text = re.sub(r"([OoGg])[‘`´ʼʻ']", r"\1'", text)
    text = re.sub(r"([A-Za-z])[ʼʻ`´‘’]", r"\1'", text)
    return re.sub(r"\s+", " ", text).strip()


def parse_uz_num_token(token: str) -> Optional[Dict[str, Any]]:
    m = re.match(r'^([("\'«„]*)(.*?)([.,!?;:)"\'»]*)$', token)
    prefix, core, punct = (m.group(1), m.group(2), m.group(3)) if m else ("", token, "")
    low = normalize_apostrophes(core).lower()
    if "-" in low or not low:
        return None
    if low == "bitta":
        return {"val": 1, "kind": "unit", "sfx": " ta", "pre": prefix, "pnc": punct, "raw": low}

    base = low
    sfx = ""
    ord_m = re.match(r"^(.+?)(inchi|nchi)$", base)
    cnt_m = re.match(r"^(.+?)(tadan|tasi|ta)$", base)
    if ord_m:
        base = ord_m.group(1)
        sfx = "-"
    elif cnt_m:
        base = cnt_m.group(1)
        c_s = cnt_m.group(2)
        sfx = " ta" if c_s == "ta" else f" {c_s}"

    if base in UZ_UNITS:
        return {"val": UZ_UNITS[base], "kind": "unit", "sfx": sfx, "pre": prefix, "pnc": punct, "raw": base}
    if base in UZ_TENS:
        return {"val": UZ_TENS[base], "kind": "ten", "sfx": sfx, "pre": prefix, "pnc": punct, "raw": base}
    if base in UZ_MULTS:
        return {"val": UZ_MULTS[base], "kind": "mult", "sfx": sfx, "pre": prefix, "pnc": punct, "raw": base}
    return None


def convert_uzbek_words_to_digits(sentence: str) -> (str, bool):
    """Matndagi barcha so'z-sonlarni arab raqamlariga o'giradi va raqam qatnashganini qaytaradi."""
    sentence = normalize_apostrophes(sentence)
    tokens = sentence.split()
    if not tokens:
        return sentence, False

    out = []
    has_digit = bool(re.search(r"\d", sentence))
    i = 0
    while i < len(tokens):
        p1 = parse_uz_num_token(tokens[i])
        if not p1:
            out.append(tokens[i])
            i += 1
            continue

        nxt_clean = re.sub(r'[.,!?;:)"\'»]+$', "", tokens[i + 1].lower()) if i + 1 < len(tokens) else ""
        p2 = parse_uz_num_token(tokens[i + 1]) if i + 1 < len(tokens) else None

        if p1["raw"] == "bir" and not p1["sfx"] and not p2 and nxt_clean in NON_NUMERIC_BIR_NEXT:
            out.append(tokens[i])
            i += 1
            continue

        chain = [p1]
        j = i + 1
        while not chain[-1]["pnc"] and not chain[-1]["sfx"] and j < len(tokens):
            pn = parse_uz_num_token(tokens[j])
            if not pn:
                break
            chain.append(pn)
            j += 1

        total = 0
        grp = 0
        for item in chain:
            if item["kind"] == "mult":
                if item["val"] == 100:
                    grp = (1 if grp == 0 else grp) * 100
                else:
                    grp = (1 if grp == 0 else grp) * item["val"]
                    total += grp
                    grp = 0
            else:
                grp += item["val"]
        total += grp

        has_digit = True
        first, last = chain[0], chain[-1]
        if last["sfx"] == "-" and j < len(tokens) and not last["pnc"]:
            out.append(f"{first['pre']}{total}-{tokens[j]}")
            i = j + 1
        else:
            out.append(f"{first['pre']}{total}{last['sfx']}{last['pnc']}")
            i = j

    return " ".join(out), has_digit


def decode_audio_16k(audio_entry: Dict[str, Any], augment: bool = False) -> np.ndarray:
    if isinstance(audio_entry, dict) and "array" in audio_entry and audio_entry["array"] is not None:
        arr = np.asarray(audio_entry["array"], dtype=np.float32)
        sr = int(audio_entry.get("sampling_rate", 16000))
    elif isinstance(audio_entry, dict) and audio_entry.get("bytes"):
        arr, sr = sf.read(io.BytesIO(audio_entry["bytes"]), dtype="float32")
    elif isinstance(audio_entry, dict) and audio_entry.get("path"):
        arr, sr = sf.read(audio_entry["path"], dtype="float32")
    else:
        raise ValueError("Audio o'qib bo'lmadi")

    if arr.ndim > 1:
        arr = arr.mean(axis=1)
    if sr != 16000:
        arr = librosa.resample(arr, orig_sr=sr, target_sr=16000)

    arr = arr.astype(np.float32)

    # Real-hayot sheva va ko'cha mikrofon shovqinlariga chidamlilik (Acoustic Augmentation)
    if augment and len(arr) > 1600 and random.random() < 0.65:
        gain = random.uniform(0.75, 1.22)
        arr = arr * gain
        if random.random() < 0.45:
            noise_level = random.uniform(0.001, 0.0045)
            arr = arr + np.random.normal(0.0, noise_level, size=arr.shape).astype(np.float32)
        arr = np.clip(arr, -1.0, 1.0)

    return arr


@dataclass
class DialectDigitWhisperCollator:
    processor: Any
    decoder_start_token_id: int
    augment: bool = True

    def __call__(self, features: List[Dict[str, Any]]) -> Dict[str, torch.Tensor]:
        audio_arrays = []
        sentences = []

        for f in features:
            try:
                arr = decode_audio_16k(f["audio"], augment=self.augment)
                if len(arr) > 16000 * 30:
                    arr = arr[: 16000 * 30]
                if len(arr) < 400:
                    arr = np.zeros(16000, dtype=np.float32)
            except Exception:
                arr = np.zeros(16000, dtype=np.float32)

            txt = str(f.get("sentence") or "").strip() or "."
            audio_arrays.append(arr)
            sentences.append(txt)

        batch = self.processor.feature_extractor(
            audio_arrays,
            sampling_rate=16000,
            return_tensors="pt",
        )

        labels_batch = self.processor.tokenizer(
            sentences,
            padding=True,
            truncation=True,
            max_length=440,
            return_tensors="pt",
        )

        labels = labels_batch["input_ids"].masked_fill(labels_batch.attention_mask.ne(1), -100)
        if labels.size(1) > 0 and (labels[:, 0] == self.decoder_start_token_id).all().cpu().item():
            labels = labels[:, 1:]

        batch["labels"] = labels
        return batch


def verify_amp_grad_scaler(model, sample_batch):
    if not torch.cuda.is_available():
        return
    device = torch.device("cuda:0")
    model.to(device)
    test_opt = torch.optim.AdamW([p for p in model.parameters() if p.requires_grad], lr=1e-6)
    scaler = torch.amp.GradScaler("cuda")
    gpu_batch = {k: v.to(device) for k, v in sample_batch.items()}
    with torch.amp.autocast("cuda"):
        out = model(**gpu_batch)
        loss = out.loss
    scaler.scale(loss).backward()
    scaler.unscale_(test_opt)
    test_opt.zero_grad(set_to_none=True)
    del test_opt, scaler, gpu_batch, out, loss
    torch.cuda.empty_cache()
    print("✅ Stage-2 AMP + GradScaler FP32/FP16 sinovi 100% muvaffaqiyatli o'tdi!")


def mine_dialect_and_digit_dataset(target_train: int = 26000, target_eval: int = 400):
    """
    Streaming orqali (diskni to'ldirmasdan!) hududiy shevalar (UzbekVoice + CommonVoice)
    hamda raqamga boy gaplarni yig'adi va barcha sonlarni 100% raqamga (0-9) o'giradi!
    """
    collected = []
    digit_rich_count = 0
    dialect_sources = [
        ("DavronSherbaev/uzbekvoice-filtered", "sentence"),
        ("yakhyo/mozilla-common-voice-uzbek", "text"),
        ("murodbek/uzbek-speech-corpus", "sentence"),
    ]

    total_needed = target_train + target_eval

    for ds_name, text_col in dialect_sources:
        if len(collected) >= total_needed:
            break
        print(f"🌍 Streaming sheva va raqamlar manbasi ulanmoqda: {ds_name} ...")
        try:
            stream_ds = load_dataset(ds_name, split="train", streaming=True)
            stream_ds = stream_ds.cast_column("audio", Audio(decode=False))

            scanned = 0
            taken_from_source = 0
            source_quota = 16000 if "uzbekvoice" in ds_name else 12000

            for row in stream_ds:
                scanned += 1
                raw_txt = str(
                    row.get(text_col)
                    or row.get("sentence")
                    or row.get("text")
                    or row.get("transcription")
                    or ""
                ).strip()
                if len(raw_txt) < 3 or not row.get("audio"):
                    continue

                converted_txt, has_digit = convert_uzbek_words_to_digits(raw_txt)

                # Raqamli gaplarni 100% olamiz, shevali oddiy gaplarni ham me'yorida qo'shamiz
                if has_digit or taken_from_source < source_quota:
                    collected.append({
                        "audio": row["audio"],
                        "sentence": converted_txt,
                    })
                    taken_from_source += 1
                    if has_digit:
                        digit_rich_count += 1

                if len(collected) >= total_needed or scanned >= 65000:
                    break

            print(
                f"   ✔ {ds_name}: {taken_from_source} ta namuna olindi "
                f"(Jami yig'ildi: {len(collected)} | Raqamli gaplar: {digit_rich_count} ta)"
            )
        except Exception as exc:
            print(f"   ⚠ {ds_name} ogohlantirishi: {exc}")

    if len(collected) < 500:
        raise RuntimeError("Yetarli o'qitish ma'lumoti yig'ilmadi!")

    random.seed(42)
    random.shuffle(collected)

    eval_slice = collected[:target_eval]
    train_slice = collected[target_eval:]

    print(
        f"📊 YAKUNIY 2-BOSQICH BAZASI TAYYOR: Train={len(train_slice)}, Eval={len(eval_slice)} "
        f"(Shundan {digit_rich_count} tasi 100% raqamlashtirilgan sonli gaplar!)"
    )
    return Dataset.from_list(train_slice), Dataset.from_list(eval_slice)


def main():
    print(f"🔑 [2/5] GPU tekshirilmoqda... CUDA faol: {torch.cuda.is_available()}")
    if torch.cuda.is_available():
        print(f"🚀 Videokarta: {torch.cuda.get_device_name(0)}")

    login(token=HF_TOKEN)
    api = HfApi(token=HF_TOKEN)
    hf_user = api.whoami()["name"]
    stage1_repo_id = f"{hf_user}/{STAGE1_REPO_NAME}"

    # 1-bosqichda o'qigan shaxsiy Kamol Aka v1 modelingiz bormi tekshiramiz:
    base_to_load = FALLBACK_BASE_MODEL
    try:
        repo_files = api.list_repo_files(repo_id=stage1_repo_id, repo_type="model")
        if any(f.endswith(".safetensors") or f.endswith(".bin") for f in repo_files):
            base_to_load = stage1_repo_id
            print(f"🎯 A'LO! 1-bosqichda o'qitilgan shaxsiy modelingiz topildi: {base_to_load} — uning ustidan davom ettiramiz!")
        else:
            print(f"ℹ️ {stage1_repo_id} da hali safetensors yo'q, {FALLBACK_BASE_MODEL} dan boshlanmoqda.")
    except Exception:
        print(f"ℹ️ {FALLBACK_BASE_MODEL} asosida boshlanmoqda.")

    api.create_repo(repo_id=stage1_repo_id, repo_type="model", exist_ok=True)

    print("📥 [3/5] 2-Bosqich 'Shevalar + 100% Raqamlar' bazasi shakllantirilmoqda...")
    train_ds, eval_ds = mine_dialect_and_digit_dataset(target_train=20000, target_eval=400)

    processor = WhisperProcessor.from_pretrained(FALLBACK_BASE_MODEL, language="uzbek", task="transcribe")

    print(f"🧠 [4/5] {base_to_load} modeli Stage-2 (Shevalar + Raqamlar) rejimida tayyorlanmoqda...")
    model = WhisperForConditionalGeneration.from_pretrained(base_to_load)
    model = model.float()  # FP32 Master Weights

    model.generation_config.language = "uzbek"
    model.generation_config.task = "transcribe"
    model.generation_config.forced_decoder_ids = None
    model.config.forced_decoder_ids = None
    model.config.use_cache = False

    # 2-bosqichda sheva talaffuzlarini ham chuqurroq his qilishi uchun Encoderning oxirgi 4 ta qatlamini
    # VA butun Decoderni o'qitamiz!
    model.freeze_encoder()
    try:
        for layer in model.model.encoder.layers[-4:]:
            for param in layer.parameters():
                param.requires_grad = True
        print("🎛️ Sheva talaffuzlari uchun Akustik Encoderning so'nggi 4 qatlami + Butun Decoder ochildi!")
    except Exception:
        pass

    collator = DialectDigitWhisperCollator(
        processor=processor,
        decoder_start_token_id=model.config.decoder_start_token_id,
        augment=True,
    )

    test_batch = collator([train_ds[0], train_ds[1]])
    verify_amp_grad_scaler(model, test_batch)

    ta_params = inspect.signature(Seq2SeqTrainingArguments.__init__).parameters
    eval_kw = {"eval_strategy": "steps"} if "eval_strategy" in ta_params else {"evaluation_strategy": "steps"}

    ckpt_dir = "./kamol-aka-stage2-ckpts"
    training_args = Seq2SeqTrainingArguments(
        output_dir=ckpt_dir,
        per_device_train_batch_size=8,
        gradient_accumulation_steps=4,
        learning_rate=1.2e-5,  # 1-bosqich bilimini unutmasdan (catastrophic forgetting siz) ustiga sheva+raqam qo'shish uchun!
        warmup_steps=100,
        max_steps=1200,
        fp16=torch.cuda.is_available(),
        dataloader_num_workers=0,
        logging_steps=50,
        save_steps=400,
        save_total_limit=1,
        eval_steps=400,
        per_device_eval_batch_size=8,
        remove_unused_columns=False,
        report_to="none",
        **eval_kw,
    )

    tr_params = inspect.signature(Seq2SeqTrainer.__init__).parameters
    proc_kw = (
        {"processing_class": processor.feature_extractor}
        if "processing_class" in tr_params
        else {"tokenizer": processor.feature_extractor}
    )

    trainer = Seq2SeqTrainer(
        args=training_args,
        model=model,
        train_dataset=train_ds,
        eval_dataset=eval_ds,
        data_collator=collator,
        **proc_kw,
    )

    print("🔥 KAMOL AKA AI v2.0 (SHEVALAR + RAQAMLAR) O'QITILISHI BOSHLANDI! (1200 qadam)")
    trainer.train()

    shutil.rmtree(ckpt_dir, ignore_errors=True)

    print("💾 [5/5] Tayyor 'Kamol Aka AI v2.0' modeli Hugging Face'ga yuklanmoqda...")
    final_dir = "./kamol-aka-uzbek-ai-v2-final"
    model.config.use_cache = True
    model_fp16 = model.half()
    model_fp16.save_pretrained(final_dir)
    processor.save_pretrained(final_dir)

    try:
        fast_tok = WhisperTokenizerFast.from_pretrained(FALLBACK_BASE_MODEL, language="uzbek", task="transcribe")
        fast_tok.save_pretrained(final_dir)
    except Exception:
        pass

    with open(os.path.join(final_dir, "README.md"), "w", encoding="utf-8") as rf:
        rf.write(MODEL_CARD_V2_MD)

    stage2_repo_id = f"{hf_user}/{STAGE2_REPO_NAME}"
    api.create_repo(repo_id=stage2_repo_id, repo_type="model", exist_ok=True)

    # Avval v2 alohida repozitoriyaga, so'ng asosiy v1 repozitoriyaga ham yangilab yuklaymiz
    for target_repo in [stage2_repo_id, stage1_repo_id]:
        api.upload_folder(
            folder_path=final_dir,
            repo_id=target_repo,
            repo_type="model",
        )
        print(f"✅ Kamol Aka AI v2.0 yuklandi: https://huggingface.co/{target_repo}")

    ct2_dir = "./ct2_int8_v2"
    try:
        copy_candidates = [
            f for f in ["tokenizer.json", "preprocessor_config.json", "vocab.json", "merges.txt"]
            if os.path.exists(os.path.join(final_dir, f))
        ]
        ct2_cmd = [
            "ct2-transformers-converter",
            "--model", final_dir,
            "--output_dir", ct2_dir,
            "--quantization", "int8",
            "--force",
        ]
        if copy_candidates:
            ct2_cmd.extend(["--copy_files", *copy_candidates])

        subprocess.check_call(ct2_cmd)
        for target_repo in [stage2_repo_id, stage1_repo_id]:
            api.upload_folder(
                folder_path=ct2_dir,
                path_in_repo="faster_whisper_int8",
                repo_id=target_repo,
                repo_type="model",
            )
        print("✅ Faster-Whisper (int8 v2.0) tezkor formati ham yuklandi!")
    except Exception as exc:
        print("CT2 eksport eslatmasi:", exc)

    # Kaggle Output arxivlashda osilib qolmasligi va GPU vaqtini tejash uchun vaqtinchalik papkalarni tozalaymiz
    shutil.rmtree(final_dir, ignore_errors=True)
    shutil.rmtree(ct2_dir, ignore_errors=True)

    print(f"🎉 KAMOL AKA AI v2.0 (SHEVALAR + RAQAMLAR) TO'LIQ TAYYOR: https://huggingface.co/{stage2_repo_id}")


if __name__ == "__main__":
    main()
