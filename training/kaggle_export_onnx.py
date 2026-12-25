"""
KAMOL AKA AI v2.0 — PURE NODE.JS (ONNX RUNTIME) FORMATIGA EKSPORT SKRIPTI
-------------------------------------------------------------------------
Kaggle'ning tayyor kutubxonalari (huggingface_hub / transformers / torchao) bir-biriga mos kelmaydi.
Shuning uchun eksport UCHUN ALOHIDA, toza va aniq versiyali kutubxonalar to'plami /tmp ga o'rnatiladi
va eksport shu to'plam bilan alohida jarayonda bajariladi.
"""

import os
import shutil
import sys
import subprocess
import textwrap

HF_TOKEN = "__HF_TOKEN_PLACEHOLDER__"

LIBS_DIR = "/tmp/kamol_export_libs"
WORKER_PATH = "/tmp/kamol_export_worker.py"
TORCH_VISION_PAIRS = [
    ("2.5.1", "0.20.1+cpu"),
    ("2.6.0", "0.21.0+cpu"),
    ("2.7.1", "0.22.1+cpu"),
    ("2.8.0", "0.23.0+cpu"),
]

WORKER_SRC = r'''
import os, sys, json, shutil, traceback

os.environ["TOKENIZERS_PARALLELISM"] = "false"
os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"

HF_TOKEN = os.environ["KAMOL_HF_TOKEN"]
STAGE2_REPO_NAME = "kamol-aka-uzbek-ai-v2"
STAGE1_REPO_NAME = "kamol-aka-uzbek-ai-v1"
ONNX_REFERENCE_REPO = "onnx-community/whisper-large-v3-turbo"
OPENAI_REFERENCE_REPO = "openai/whisper-large-v3-turbo"

import onnx
import onnxruntime as ort
from onnxruntime.quantization import quantize_dynamic, QuantType
from huggingface_hub import HfApi, hf_hub_download, login
from optimum.exporters.onnx import main_export


def ensure_single_embedded_onnx(onnx_path):
    base_dir = os.path.dirname(onnx_path)
    base_name = os.path.basename(onnx_path)
    extra = [f for f in os.listdir(base_dir) if f.startswith(base_name) and f != base_name]
    if extra:
        print("   merge external data:", base_name, extra, flush=True)
        proto = onnx.load(onnx_path, load_external_data=True)
        tmp_out = onnx_path + ".merged.onnx"
        onnx.save_model(proto, tmp_out, save_as_external_data=False)
        del proto
        for f in extra:
            try:
                os.remove(os.path.join(base_dir, f))
            except Exception:
                pass
        os.replace(tmp_out, onnx_path)


def enrich_configs(target_repo, work_dir):
    os.makedirs(work_dir, exist_ok=True)
    ref_gen = {}
    for ref in [ONNX_REFERENCE_REPO, OPENAI_REFERENCE_REPO]:
        try:
            p = hf_hub_download(repo_id=ref, filename="generation_config.json")
            with open(p, "r", encoding="utf-8") as f:
                ref_gen = json.load(f)
            if "lang_to_id" in ref_gen:
                break
        except Exception:
            pass
    cur = {}
    try:
        p = hf_hub_download(repo_id=target_repo, filename="generation_config.json", token=HF_TOKEN)
        with open(p, "r", encoding="utf-8") as f:
            cur = json.load(f)
    except Exception:
        pass
    merged = {**ref_gen, **cur}
    for key in ["is_multilingual", "lang_to_id", "task_to_id", "no_timestamps_token_id",
                "prev_sot_token_id", "alignment_heads", "begin_suppress_tokens", "suppress_tokens"]:
        if key in ref_gen and not merged.get(key):
            merged[key] = ref_gen[key]
    merged["is_multilingual"] = True
    merged["forced_decoder_ids"] = None
    gen_path = os.path.join(work_dir, "generation_config.json")
    with open(gen_path, "w", encoding="utf-8") as f:
        json.dump(merged, f, indent=2, ensure_ascii=False)
    return gen_path


def main():
    login(token=HF_TOKEN)
    api = HfApi(token=HF_TOKEN)
    user = api.whoami()["name"]
    v2 = f"{user}/{STAGE2_REPO_NAME}"
    v1 = f"{user}/{STAGE1_REPO_NAME}"

    source = v2
    try:
        files = api.list_repo_files(repo_id=v2, repo_type="model")
        if not any(fn.endswith(".safetensors") or fn.endswith(".bin") for fn in files):
            source = v1
    except Exception:
        source = v1

    print(f"[2/4] ONNX export: {source}", flush=True)
    raw_dir, q_dir = "/tmp/raw_onnx", "/tmp/quant_onnx"
    shutil.rmtree(raw_dir, ignore_errors=True)
    shutil.rmtree(q_dir, ignore_errors=True)
    os.makedirs(q_dir, exist_ok=True)

    main_export(
        model_name_or_path=source,
        output=raw_dir,
        task="automatic-speech-recognition-with-past",
        opset=14,
        device="cpu",
        token=HF_TOKEN,
    )
    print("   export files:", sorted(os.listdir(raw_dir)), flush=True)

    print("[3/4] q8 quantization", flush=True)
    for src_name, dst_name in [
        ("encoder_model.onnx", "encoder_model_quantized.onnx"),
        ("decoder_model_merged.onnx", "decoder_model_merged_quantized.onnx"),
    ]:
        src = os.path.join(raw_dir, src_name)
        dst = os.path.join(q_dir, dst_name)
        if not os.path.exists(src):
            raise FileNotFoundError(f"{src_name} topilmadi. Mavjud: {os.listdir(raw_dir)}")
        quantize_dynamic(
            model_input=src,
            model_output=dst,
            weight_type=QuantType.QUInt8,
            use_external_data_format=True,
        )
        ensure_single_embedded_onnx(dst)
        sess = ort.InferenceSession(dst, providers=["CPUExecutionProvider"])
        print(f"   OK {dst_name} {os.path.getsize(dst)/1048576:.1f} MB inputs={[i.name for i in sess.get_inputs()[:3]]}", flush=True)
        del sess
    shutil.rmtree(raw_dir, ignore_errors=True)

    gen_path = enrich_configs(source, "/tmp/cfg_work")

    print("[4/4] upload", flush=True)
    for repo in [v2, v1]:
        try:
            api.create_repo(repo_id=repo, repo_type="model", exist_ok=True)
            api.upload_folder(folder_path=q_dir, path_in_repo="onnx", repo_id=repo, repo_type="model")
            api.upload_file(path_or_fileobj=gen_path, path_in_repo="generation_config.json",
                            repo_id=repo, repo_type="model")
            print(f"   uploaded: https://huggingface.co/{repo}/tree/main/onnx", flush=True)
        except Exception as exc:
            print(f"   upload warning {repo}: {exc}", flush=True)
    print("KAMOL_ONNX_DONE", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("KAMOL_ONNX_EXPORT_XATO:", flush=True)
        traceback.print_exc()
        sys.exit(1)
'''


def run(cmd, env=None):
    print("$", " ".join(cmd), flush=True)
    subprocess.check_call(cmd, env=env)


def pip_install(args, label):
    base = [
        sys.executable, "-m", "pip", "install",
        "--disable-pip-version-check", "--no-input", "--progress-bar", "off",
        "--upgrade", "--target", LIBS_DIR,
    ]
    print(f"--- pip: {label}", flush=True)
    run(base + args)


def bootstrap_and_run():
    print(f"[1/4] Python {sys.version.split()[0]} | Toza eksport kutubxonalari o'rnatilmoqda (/tmp)...", flush=True)
    torch_vision_pairs = TORCH_VISION_PAIRS
    if sys.version_info >= (3, 13):
        torch_vision_pairs = torch_vision_pairs[1:]

    # Python versiyasida mavjud va o'zaro mos CPU wheel juftligini tanlaymiz.
    torch_ok = False
    for torch_version, torchvision_version in torch_vision_pairs:
        shutil.rmtree(LIBS_DIR, ignore_errors=True)
        os.makedirs(LIBS_DIR, exist_ok=True)
        try:
            pip_install(
                ["--index-url", "https://download.pytorch.org/whl/cpu",
                 "--extra-index-url", "https://pypi.org/simple", f"torch=={torch_version}"],
                f"torch=={torch_version} (CPU)",
            )
            pip_install(
                [
                    "--index-url", "https://download.pytorch.org/whl/cpu",
                    "--extra-index-url", "https://pypi.org/simple",
                    "--no-deps",
                    f"torchvision=={torchvision_version}",
                ],
                f"torchvision=={torchvision_version}",
            )
            import_env = dict(os.environ)
            import_env["PYTHONPATH"] = LIBS_DIR
            import_env["PYTHONNOUSERSITE"] = "1"
            subprocess.check_call(
                [
                    sys.executable,
                    "-c",
                    "import torch, torchvision; "
                    "print(f'torch {torch.__version__} / torchvision {torchvision.__version__}')",
                ],
                env=import_env,
            )
            torch_ok = True
            break
        except subprocess.CalledProcessError as exc:
            print(
                f"   torch {torch_version} / torchvision {torchvision_version} "
                f"juftligi o'rnatilmadi ({exc}), keyingisi sinab ko'riladi...",
                flush=True,
            )
    if not torch_ok:
        raise RuntimeError("Mos CPU torch / torchvision juftligi o'rnatilmadi")

    # B) Eksport uchun o'zaro mos kutubxonalar.
    pip_install(
        [
            "numpy<2.2",
            "transformers==4.48.3",
            "diffusers==0.32.2",
            "tokenizers>=0.21,<0.22",
            "huggingface_hub>=0.27,<1.0",
            "safetensors",
            "onnx>=1.17,<1.19",
            "onnxruntime>=1.20,<1.23",
            "protobuf",
            "packaging",
            "datasets",
            "evaluate",
            "coloredlogs",
            "sympy",
        ],
        "transformers / onnx / onnxruntime",
    )

    # C) optimum — torch'ni qayta tortib olmasligi uchun --no-deps
    pip_install(["--no-deps", "optimum==1.27.0"], "optimum==1.27.0 (no-deps)")

    with open(WORKER_PATH, "w", encoding="utf-8") as f:
        f.write(WORKER_SRC)

    env = dict(os.environ)
    env["PYTHONPATH"] = LIBS_DIR
    env["KAMOL_HF_TOKEN"] = HF_TOKEN
    env["PYTHONNOUSERSITE"] = "1"
    run([sys.executable, "-u", WORKER_PATH], env=env)


try:
    bootstrap_and_run()
except Exception:
    import traceback
    print("KAMOL_ONNX_BOOTSTRAP_XATO:", flush=True)
    traceback.print_exc()
    sys.exit(1)
