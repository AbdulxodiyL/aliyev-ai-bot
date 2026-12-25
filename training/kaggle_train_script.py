"""
KAGGLE T4 GPU AVTOMATIK O'QITISH SKRIPTI (Kamol Aka Uzbek AI Trainer v4)
- FP32 Master Weights + AMP FP16 Autocast (GradScaler unscale xatosidan 100% himoyalangan + preflight backward test!)
- Disk tejash (checkpoint tozalash + FP16 final saqlash = 5GB disk sarfi)
- 35,000 ta o'zbek nutq yozuvlari (murodbek/uzbek-speech-corpus)
- Tayyor modelni rasmiy "Kamol Aka AI" pasporti bilan Abdulxodiy/kamol-aka-uzbek-ai-v1 ga yuklaydi!
"""

import io
import os
import sys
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
from typing import Any, Dict, List
from huggingface_hub import HfApi, login
from datasets import load_dataset, Audio
from transformers import (
    WhisperProcessor,
    WhisperForConditionalGeneration,
    WhisperTokenizerFast,
    Seq2SeqTrainingArguments,
    Seq2SeqTrainer,
)

def load_hf_token():
    token = os.environ.get("KAMOL_HF_TOKEN", "").strip()
    if token:
        return token

    try:
        from kaggle_secrets import UserSecretsClient

        token = UserSecretsClient().get_secret("HF_TOKEN")
    except Exception as exc:
        raise RuntimeError(
            "Kaggle Secrets'da HF_TOKEN topilmadi yoki uni o'qib bo'lmadi."
        ) from exc

    if not token:
        raise RuntimeError("Kaggle Secrets'da HF_TOKEN bo'sh.")
    return token


HF_TOKEN = load_hf_token()
BASE_MODEL = "openai/whisper-large-v3-turbo"
REPO_NAME = "kamol-aka-uzbek-ai-v1"

MODEL_CARD_MD = """---
language:
- uz
license: apache-2.0
library_name: transformers
tags:
- whisper
- automatic-speech-recognition
- uzbek
- kamol-aka
- speech-to-text
pipeline_tag: automatic-speech-recognition
---

# 🎙️ Kamol Aka AI (v1.0) — O'zbek Nutqini Matnga Aylantiruvchi Sun'iy Intellekt

**Kamol Aka AI** — o'zbek tilidagi audio, ovozli xabarlar, suhbatlar va kinolarni yuqori aniqlikda toza o'zbek lotin matniga aylantirish (Speech-to-Text / ASR) uchun maxsus o'qitilgan sun'iy intellekt modeli.

- **Muallif:** Abdulxodiy
- **Asosiy arxitektura:** Whisper Large-v3-Turbo (Full Decoder Fine-Tuned for Uzbek)
- **Til:** O'zbek tili (`uz`)
- **Formatlar:** PyTorch / Safetensors (`FP16`) va Faster-Whisper (`faster_whisper_int8`)
"""


def decode_audio_16k(audio_entry: Dict[str, Any]) -> np.ndarray:
    if isinstance(audio_entry, dict) and "array" in audio_entry and audio_entry["array"] is not None:
        arr = np.asarray(audio_entry["array"], dtype=np.float32)
        sr = int(audio_entry.get("sampling_rate", 16000))
    elif isinstance(audio_entry, dict) and audio_entry.get("bytes"):
        arr, sr = sf.read(io.BytesIO(audio_entry["bytes"]), dtype="float32")
    elif isinstance(audio_entry, dict) and audio_entry.get("path"):
        arr, sr = sf.read(audio_entry["path"], dtype="float32")
    else:
        raise ValueError("Audio ma'lumotini o'qib bo'lmadi")

    if arr.ndim > 1:
        arr = arr.mean(axis=1)
    if sr != 16000:
        arr = librosa.resample(arr, orig_sr=sr, target_sr=16000)
    return arr.astype(np.float32)


@dataclass
class OnTheFlyWhisperCollator:
    processor: Any
    decoder_start_token_id: int

    def __call__(self, features: List[Dict[str, Any]]) -> Dict[str, torch.Tensor]:
        audio_arrays = []
        sentences = []

        for f in features:
            try:
                arr = decode_audio_16k(f["audio"])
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
    """O'qitish boshlanishidan oldin FP32 master weights + AMP GradScaler 100% bexato ishlashini tasdiqlaydi!"""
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
    scaler.unscale_(test_opt)  # Shu qator oldingi xatoni 1-soniyadayoq tekshiradi!
    test_opt.zero_grad(set_to_none=True)
    del test_opt, scaler, gpu_batch, out, loss
    torch.cuda.empty_cache()
    print("✅ AMP + GradScaler FP32/FP16 sinovi 100% muvaffaqiyatli o'tdi!")


def main():
    print(f"🔑 [2/5] GPU tekshirilmoqda... CUDA faol: {torch.cuda.is_available()}")
    if torch.cuda.is_available():
        print(f"🚀 Videokarta: {torch.cuda.get_device_name(0)}")

    login(token=HF_TOKEN)
    api = HfApi(token=HF_TOKEN)
    hf_user = api.whoami()["name"]
    full_repo_id = f"{hf_user}/{REPO_NAME}"
    api.create_repo(repo_id=full_repo_id, repo_type="model", exist_ok=True)
    print(f"📌 Kamol Aka AI saqlanadigan manzil: https://huggingface.co/{full_repo_id}")

    print("📥 [3/5] O'zbek Nutq Korpusi (murodbek/uzbek-speech-corpus) yuklanmoqda...")
    train_ds = load_dataset("murodbek/uzbek-speech-corpus", split="train[:35000]")
    eval_ds = load_dataset("murodbek/uzbek-speech-corpus", split="validation[:400]")

    train_ds = train_ds.cast_column("audio", Audio(decode=False))
    eval_ds = eval_ds.cast_column("audio", Audio(decode=False))
    print(f"✅ Yuklandi! Train: {len(train_ds)} ta audio | Validation: {len(eval_ds)} ta audio")

    processor = WhisperProcessor.from_pretrained(BASE_MODEL, language="uzbek", task="transcribe")

    print(f"🧠 [4/5] {BASE_MODEL} modeli Full Decoder Fine-Tuning (FP32 Master + FP16 AMP) rejimida tayyorlanmoqda...")
    model = WhisperForConditionalGeneration.from_pretrained(BASE_MODEL)
    # MUHIM: transformers 5.x modelni float16 da yuklagani uchun GradScaler xato bermasligi maqsadida FP32 ga o'tkazamiz!
    model = model.float()

    model.generation_config.language = "uzbek"
    model.generation_config.task = "transcribe"
    model.generation_config.forced_decoder_ids = None
    model.config.forced_decoder_ids = None
    model.config.use_cache = False

    model.freeze_encoder()

    trainable_params = sum(p.numel() for p in model.parameters() if p.requires_grad)
    all_params = sum(p.numel() for p in model.parameters())
    print(
        f"📊 O'qitilayotgan parametrlar: {trainable_params:,} / {all_params:,} "
        f"({100 * trainable_params / all_params:.2f}% - Butun Decoder! | Dtype: {next(model.parameters()).dtype})"
    )

    collator = OnTheFlyWhisperCollator(
        processor=processor,
        decoder_start_token_id=model.config.decoder_start_token_id,
    )

    test_batch = collator([train_ds[0], train_ds[1]])
    verify_amp_grad_scaler(model, test_batch)

    ta_params = inspect.signature(Seq2SeqTrainingArguments.__init__).parameters
    eval_kw = {"eval_strategy": "steps"} if "eval_strategy" in ta_params else {"evaluation_strategy": "steps"}

    ckpt_dir = "./kamol-aka-checkpoints"
    training_args = Seq2SeqTrainingArguments(
        output_dir=ckpt_dir,
        per_device_train_batch_size=8,
        gradient_accumulation_steps=4,
        learning_rate=2e-5,
        warmup_steps=120,
        max_steps=1500,
        fp16=torch.cuda.is_available(),
        dataloader_num_workers=0,
        logging_steps=50,
        save_steps=500,
        save_total_limit=1,
        eval_steps=500,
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

    print("🔥 KAMOL AKA AI O'QITILISHI BOSHLANDI! (1500 qadam)")
    trainer.train()

    # Diskdan joy bo'shatish uchun vaqtinchalik checkpointlarni tozalaymiz
    shutil.rmtree(ckpt_dir, ignore_errors=True)

    print("💾 [5/5] Tayyor 'Kamol Aka AI' modeli (FP16) Hugging Face'ga yuklanmoqda...")
    final_dir = "./kamol-aka-uzbek-ai-final"
    model.config.use_cache = True
    model_fp16 = model.half()
    model_fp16.save_pretrained(final_dir)
    processor.save_pretrained(final_dir)

    try:
        fast_tok = WhisperTokenizerFast.from_pretrained(BASE_MODEL, language="uzbek", task="transcribe")
        fast_tok.save_pretrained(final_dir)
    except Exception:
        pass

    with open(os.path.join(final_dir, "README.md"), "w", encoding="utf-8") as rf:
        rf.write(MODEL_CARD_MD)

    api.upload_folder(
        folder_path=final_dir,
        repo_id=full_repo_id,
        repo_type="model",
    )
    print(f"✅ Asosiy model yuklandi: https://huggingface.co/{full_repo_id}")

    # Tezkor Faster-Whisper (CTranslate2 int8) formatini ham tayyorlab yuklaymiz
    ct2_dir = "./ct2_int8_model"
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
        api.upload_folder(
            folder_path=ct2_dir,
            path_in_repo="faster_whisper_int8",
            repo_id=full_repo_id,
            repo_type="model",
        )
        print("✅ Faster-Whisper (int8) tezkor formati ham yuklandi!")
    except Exception as exc:
        print("CT2 eksport eslatmasi:", exc)

    print(f"🎉 MUVAFFAQIYATLI YAKUNLANDI! Kamol Aka AI: https://huggingface.co/{full_repo_id}")


if __name__ == "__main__":
    main()
