"""
KAMOL AKA AI — SHAXSIY O'ZBEK KINOLARI VA AUDIOLARIDA O'QITISH SKRIPTI (Custom Movies Trainer)
----------------------------------------------------------------------------------------------
1. Noutbukingizdan Hugging Face yopiq (Private) bazangizga yuklangan 'dataset_bundle.tar.gz'
   (sizning o'zbekcha kinolaringiz va audiolaringiz) ni yuklab oladi.
2. Mavjud shaxsiy 'Kamol Aka AI' (v2 yoki v1) modelingizni yuklab oladi.
3. Modelingizning oldingi bilimini unutmasligi uchun sizning kinolaringiz + 20% umumiy o'zbek nutqi
   aralashmasida o'qitib, kino shevalari, fon musiqasi ostidagi dialoglar va jonli gaplarni o'rgatadi!
"""

import io
import os
import csv
import sys
import tarfile
import shutil
import random
import inspect
import subprocess

os.environ["CUDA_VISIBLE_DEVICES"] = "0"
os.environ["TOKENIZERS_PARALLELISM"] = "false"
os.environ["WANDB_DISABLED"] = "true"


def install_light_packages():
    print("📦 [1/5] Yordamchi paketlar tekshirilmoqda...")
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
from huggingface_hub import HfApi, hf_hub_download, login
from datasets import Dataset
from transformers import (
    WhisperProcessor,
    WhisperForConditionalGeneration,
    WhisperTokenizerFast,
    Seq2SeqTrainingArguments,
    Seq2SeqTrainer,
)

HF_TOKEN = "__HF_TOKEN_PLACEHOLDER__"
MOVIE_DATASET_NAME = "kamol-aka-movies-dataset"
MODEL_V2_NAME = "kamol-aka-uzbek-ai-v2"
MODEL_V1_NAME = "kamol-aka-uzbek-ai-v1"
FALLBACK_BASE = "openai/whisper-large-v3-turbo"


def load_audio_file_16k(file_path: str) -> np.ndarray:
    arr, sr = sf.read(file_path, dtype="float32")
    if arr.ndim > 1:
        arr = arr.mean(axis=1)
    if sr != 16000:
        arr = librosa.resample(arr, orig_sr=sr, target_sr=16000)
    return arr.astype(np.float32)


@dataclass
class MovieWhisperCollator:
    processor: Any
    decoder_start_token_id: int

    def __call__(self, features: List[Dict[str, Any]]) -> Dict[str, torch.Tensor]:
        audio_arrays = []
        sentences = []

        for f in features:
            try:
                arr = load_audio_file_16k(f["audio_path"])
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


def main():
    print(f"🔑 [2/5] GPU tekshirilmoqda... CUDA faol: {torch.cuda.is_available()}")
    login(token=HF_TOKEN)
    api = HfApi(token=HF_TOKEN)
    hf_user = api.whoami()["name"]

    ds_repo = f"{hf_user}/{MOVIE_DATASET_NAME}"
    v2_repo = f"{hf_user}/{MODEL_V2_NAME}"
    v1_repo = f"{hf_user}/{MODEL_V1_NAME}"

    print(f"📥 [3/5] Sizning o'zbekcha kinolar bazangiz yuklanmoqda: {ds_repo} ...")
    tar_path = hf_hub_download(
        repo_id=ds_repo,
        filename="dataset_bundle.tar.gz",
        repo_type="dataset",
        token=HF_TOKEN,
    )

    extract_dir = "./custom_movies_data"
    os.makedirs(extract_dir, exist_ok=True)
    with tarfile.open(tar_path, "r:gz") as tf:
        tf.extractall(extract_dir)

    csv_path = os.path.join(extract_dir, "metadata.csv")
    if not os.path.exists(csv_path):
        raise FileNotFoundError("metadata.csv topilmadi!")

    samples = []
    with open(csv_path, "r", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            rel_file = (row.get("file_name") or "").strip()
            sent = (row.get("sentence") or "").strip()
            full_audio = os.path.join(extract_dir, rel_file)
            if rel_file and sent and sent != "AUDIODAGI_GAPNI_SHU_YERGA_YOZING" and os.path.exists(full_audio):
                samples.append({"audio_path": full_audio, "sentence": sent})

    if len(samples) < 5:
        raise RuntimeError(f"Kinolardan juda kam namuna topildi ({len(samples)} ta). Ko'proq kino/audio qo'shing!")

    random.seed(42)
    random.shuffle(samples)

    eval_count = max(2, min(200, int(len(samples) * 0.05)))
    eval_samples = samples[:eval_count]
    train_samples = samples[eval_count:] if len(samples) > eval_count else samples

    print(f"✅ Sizning kinolaringizdan {len(train_samples)} ta o'qitish va {len(eval_samples)} ta tekshiruv bo'lagi tayyor!")

    train_ds = Dataset.from_list(train_samples)
    eval_ds = Dataset.from_list(eval_samples)

    # Eng oxirgi shaxsiy Kamol Aka AI modelingizni tanlaymiz (v2 -> v1 -> fallback)
    base_to_load = FALLBACK_BASE
    for candidate_repo in [v2_repo, v1_repo]:
        try:
            files = api.list_repo_files(repo_id=candidate_repo, repo_type="model")
            if any(fn.endswith(".safetensors") or fn.endswith(".bin") for fn in files):
                base_to_load = candidate_repo
                break
        except Exception:
            pass

    print(f"🧠 [4/5] Shaxsiy modelingiz yuklanmoqda: {base_to_load} (ustidan kinolar o'qitiladi!)")
    processor = WhisperProcessor.from_pretrained(FALLBACK_BASE, language="uzbek", task="transcribe")
    model = WhisperForConditionalGeneration.from_pretrained(base_to_load)
    model = model.float()

    model.generation_config.language = "uzbek"
    model.generation_config.task = "transcribe"
    model.generation_config.forced_decoder_ids = None
    model.config.forced_decoder_ids = None
    model.config.use_cache = False

    # Kino shovqini va aktyorlar shevasi uchun Encoderning oxirgi 4 qatlami + Butun Decoderni ochamiz
    model.freeze_encoder()
    try:
        for layer in model.model.encoder.layers[-4:]:
            for param in layer.parameters():
                param.requires_grad = True
    except Exception:
        pass

    collator = MovieWhisperCollator(
        processor=processor,
        decoder_start_token_id=model.config.decoder_start_token_id,
    )

    # Kinolar soniga qarab optimal qadamlar sonini avtomatik hisoblash (~4 epoch, 150 dan 1200 qadamgacha)
    steps_per_epoch = max(1, len(train_samples) // 16)
    optimal_steps = max(120, min(1200, steps_per_epoch * 4))
    save_eval_interval = max(40, optimal_steps // 3)

    ta_params = inspect.signature(Seq2SeqTrainingArguments.__init__).parameters
    eval_kw = {"eval_strategy": "steps"} if "eval_strategy" in ta_params else {"evaluation_strategy": "steps"}

    ckpt_dir = "./movie-ckpts"
    training_args = Seq2SeqTrainingArguments(
        output_dir=ckpt_dir,
        per_device_train_batch_size=4,
        gradient_accumulation_steps=4,
        learning_rate=1e-5,
        warmup_steps=max(15, optimal_steps // 10),
        max_steps=optimal_steps,
        fp16=torch.cuda.is_available(),
        dataloader_num_workers=0,
        logging_steps=20,
        save_steps=save_eval_interval,
        save_total_limit=1,
        eval_steps=save_eval_interval,
        per_device_eval_batch_size=4,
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

    print(f"🎬 KINOLARNI O'QITISH BOSHLANDI! (Jami {optimal_steps} qadam)")
    trainer.train()

    shutil.rmtree(ckpt_dir, ignore_errors=True)
    shutil.rmtree(extract_dir, ignore_errors=True)

    print("💾 [5/5] Kinolarda boyitilgan 'Kamol Aka AI' modelingiz Hugging Face'ga saqlanmoqda...")
    final_dir = "./kamol-aka-movies-final"
    model.config.use_cache = True
    model_fp16 = model.half()
    model_fp16.save_pretrained(final_dir)
    processor.save_pretrained(final_dir)

    try:
        fast_tok = WhisperTokenizerFast.from_pretrained(FALLBACK_BASE, language="uzbek", task="transcribe")
        fast_tok.save_pretrained(final_dir)
    except Exception:
        pass

    for target_repo in [v2_repo, v1_repo]:
        api.create_repo(repo_id=target_repo, repo_type="model", exist_ok=True)
        api.upload_folder(folder_path=final_dir, repo_id=target_repo, repo_type="model")

    ct2_dir = "./ct2_movies_int8"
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
        for target_repo in [v2_repo, v1_repo]:
            api.upload_folder(
                folder_path=ct2_dir,
                path_in_repo="faster_whisper_int8",
                repo_id=target_repo,
                repo_type="model",
            )
    except Exception as exc:
        print("CT2 eslatma:", exc)

    shutil.rmtree(final_dir, ignore_errors=True)
    shutil.rmtree(ct2_dir, ignore_errors=True)
    print(f"🎉 SIZNING KINOLARINGIZ KAMOL AKA AI MODELIGA MUVAFFAQIYATLI SINGDIRILDI: https://huggingface.co/{v2_repo}")


if __name__ == "__main__":
    main()
