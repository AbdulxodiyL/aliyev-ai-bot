"""
KAMOL AKA AI v2.0 — SHAXSIY MODEL DOIMIY (PERSISTENT) WORKER JARAYONI
--------------------------------------------------------------------
Hugging Face'dagi siz o'qitgan shaxsiy `Abdulxodiy/kamol-aka-uzbek-ai-v2`
(`faster_whisper_int8`) modelini kompyuterga 1 marta yuklab oladi va
xotirada issiq ushlab turib, har bir audio/kino bo'lagini tezkor o'qiydi.
"""

import os
import sys
import json
import traceback

# Windows UTF-8 stdin/stdout kafolati
try:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass


def emit(payload: dict):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def log_err(msg: str):
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()


def resolve_ct2_model_dir(repo_id: str, hf_token: str, cache_root: str) -> str:
    from huggingface_hub import snapshot_download

    safe_name = repo_id.replace("/", "__")
    local_repo_dir = os.path.join(cache_root, safe_name)
    ct2_subdir = os.path.join(local_repo_dir, "faster_whisper_int8")
    model_bin = os.path.join(ct2_subdir, "model.bin")

    if os.path.exists(model_bin):
        return ct2_subdir

    log_err(f"[Kamol Aka AI] Shaxsiy modelingiz yuklanmoqda: {repo_id} (faster_whisper_int8)...")
    os.makedirs(local_repo_dir, exist_ok=True)

    snapshot_download(
        repo_id=repo_id,
        local_dir=local_repo_dir,
        allow_patterns=["faster_whisper_int8/*", "tokenizer.json", "preprocessor_config.json", "vocab.json"],
        token=hf_token or None,
    )

    # Ba'zi tokenizer fayllari ildizda turgan bo'lsa faster_whisper_int8 ichiga nusxalaymiz
    for extra_file in ["tokenizer.json", "preprocessor_config.json", "vocab.json"]:
        src = os.path.join(local_repo_dir, extra_file)
        dst = os.path.join(ct2_subdir, extra_file)
        if os.path.exists(src) and not os.path.exists(dst):
            try:
                import shutil
                shutil.copy2(src, dst)
            except Exception:
                pass

    if not os.path.exists(model_bin):
        raise FileNotFoundError(f"{repo_id} ichida faster_whisper_int8/model.bin topilmadi!")

    return ct2_subdir


def detect_device():
    try:
        import ctranslate2
        if ctranslate2.get_cuda_device_count() > 0:
            return "cuda", "int8_float16"
    except Exception:
        pass
    return "cpu", "int8"


def main():
    repo_id = os.environ.get("KAMOL_HF_REPO", "Abdulxodiy/kamol-aka-uzbek-ai-v2").strip()
    hf_token = os.environ.get("HF_TOKEN", "").strip()
    cache_root = os.environ.get("KAMOL_MODELS_DIR", os.path.abspath("./models"))

    try:
        from faster_whisper import WhisperModel

        ct2_dir = resolve_ct2_model_dir(repo_id, hf_token, cache_root)
        device, compute_type = detect_device()
        cpu_threads = max(2, min(8, (os.cpu_count() or 4)))

        log_err(
            f"[Kamol Aka AI] Xotiraga yuklanmoqda: {repo_id} | Qurilma: {device.upper()} ({compute_type})..."
        )
        model = WhisperModel(
            ct2_dir,
            device=device,
            compute_type=compute_type,
            cpu_threads=cpu_threads,
        )
        emit({
            "type": "ready",
            "repo": repo_id,
            "device": device,
            "compute_type": compute_type,
        })
    except Exception as exc:
        emit({
            "type": "fatal",
            "error": f"{exc}\n{traceback.format_exc()}",
        })
        sys.exit(1)

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue

        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            audio_path = req.get("audio_path", "")
            vocab_hint = (req.get("vocab") or "").strip()

            # Faqat foydalanuvchi /lugat orqali kiritgan maxsus ismlarni qisqa ko'rinishda beramiz
            # (Uzun gapli prompt bermaymiz, shunda prompt gallyutsinatsiyasi 0% bo'ladi!)
            init_prompt = vocab_hint if vocab_hint else None

            segments_gen, info = model.transcribe(
                audio_path,
                language="uz",
                task="transcribe",
                beam_size=5,
                best_of=5,
                patience=1.2,
                temperature=[0.0, 0.2, 0.4],
                condition_on_previous_text=False,
                initial_prompt=init_prompt,
                vad_filter=True,
                vad_parameters={
                    "min_silence_duration_ms": 450,
                    "speech_pad_ms": 260,
                },
            )

            seg_list = []
            text_parts = []
            for seg in segments_gen:
                t = (seg.text or "").strip()
                if not t:
                    continue
                text_parts.append(t)
                seg_list.append({
                    "start": round(float(seg.start), 3),
                    "end": round(float(seg.end), 3),
                    "text": t,
                    "avg_logprob": round(float(getattr(seg, "avg_logprob", -0.35)), 4),
                    "no_speech_prob": round(float(getattr(seg, "no_speech_prob", 0.05)), 4),
                    "compression_ratio": round(float(getattr(seg, "compression_ratio", 1.2)), 4),
                })

            emit({
                "type": "result",
                "id": req_id,
                "ok": True,
                "text": " ".join(text_parts).strip(),
                "segments": seg_list,
                "duration": round(float(getattr(info, "duration", 0.0)), 2),
            })
        except Exception as exc:
            emit({
                "type": "result",
                "id": req_id,
                "ok": False,
                "error": str(exc),
            })


if __name__ == "__main__":
    main()
