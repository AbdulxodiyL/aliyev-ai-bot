import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

dotenv.config({ path: path.join(ROOT_DIR, ".env") });

export const KERNEL_TITLE = "Uzbek Kotib Whisper GPU Trainer";
export const KERNEL_SLUG = "uzbek-kotib-whisper-gpu-trainer";

export async function loadKaggleCredentials() {
  let username = (process.env.KAGGLE_USERNAME || "").trim();
  let key = (process.env.KAGGLE_KEY || process.env.KAGGLE_API_TOKEN || "").trim();

  const candidateJsonPaths = [
    path.join(ROOT_DIR, "kaggle.json"),
    path.join(__dirname, "kaggle.json"),
    path.join(os.homedir(), ".kaggle", "kaggle.json"),
  ];

  if (!username || !key) {
    for (const p of candidateJsonPaths) {
      try {
        const raw = await fs.readFile(p, "utf-8");
        const parsed = JSON.parse(raw);
        if (parsed.username && !username) username = String(parsed.username).trim();
        if ((parsed.key || parsed.token) && !key) key = String(parsed.key || parsed.token).trim();
        if (username && key) break;
      } catch {}
    }
  }

  if (!username || !key) {
    throw new Error(
      "Kaggle API ma'lumotlari topilmadi! .env fayliga KAGGLE_USERNAME va KAGGLE_KEY kiriting."
    );
  }

  const authHeader = key.startsWith("KGAT_")
    ? `Bearer ${key}`
    : `Basic ${Buffer.from(`${username}:${key}`).toString("base64")}`;

  return { username, key, authHeader };
}

export async function pushTrainingKernel(stage = "stage1") {
  const { username, authHeader } = await loadKaggleCredentials();
  const mode = String(stage).toLowerCase();
  const hfToken = (process.env.HF_TOKEN || "").trim();
  if (mode !== "stage1" && !hfToken) {
    throw new Error(".env faylida HF_TOKEN topilmadi!");
  }

  const scriptFile =
    mode === "stage2"
      ? "kaggle_train_stage2_dialects_digits.py"
      : mode === "movies"
      ? "kaggle_train_custom_movies.py"
      : mode === "onnx"
      ? "kaggle_export_onnx.py"
      : "kaggle_train_script.py";

  const scriptTemplatePath = path.join(__dirname, scriptFile);
  let scriptCode = await fs.readFile(scriptTemplatePath, "utf-8");
  if (mode !== "stage1") {
    scriptCode = scriptCode.replace("__HF_TOKEN_PLACEHOLDER__", hfToken);
  }

  const stageTitle =
    mode === "stage2"
      ? "2-BOSQICH: SHEVALAR + RAQAMLAR"
      : mode === "movies"
      ? "SHAXSIY O'ZBEK KINOLARI O'QITISH"
      : mode === "onnx"
      ? "NODE.JS ONNX EKSPORT (GPU SOATINI SARFLAMAYDI)"
      : "1-BOSQICH";

  console.log(`🚀 Kaggle bulutiga yuborilmoqda [${stageTitle}] (Akkaunt: ${username})...`);

  const payload = {
    newTitle: KERNEL_TITLE,
    slug: `${username}/${KERNEL_SLUG}`,
    text: scriptCode,
    language: "python",
    kernelType: "script",
    isPrivate: true,
    enableGpu: mode !== "onnx",
    enableInternet: true,
    datasetDataSources: [],
    competitionDataSources: [],
    kernelDataSources: [],
  };

  let resp = await fetch("https://www.kaggle.com/api/v1/kernels/push", {
    method: "POST",
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!resp.ok) {
    const firstText = await resp.text();
    if (resp.status === 404 || firstText.toLowerCase().includes("not found")) {
      delete payload.slug;
      resp = await fetch("https://www.kaggle.com/api/v1/kernels/push", {
        method: "POST",
        headers: {
          Authorization: authHeader,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
      });
    } else {
      throw new Error(`Kaggle API xatosi (${resp.status}): ${firstText}`);
    }
  }

  const result = await resp.json();
  if (result.error) {
    throw new Error(`Kaggle xatosi: ${result.error}`);
  }

  const kernelUrl = result.url || `https://www.kaggle.com/code/${username}/${KERNEL_SLUG}`;
  console.log("\n======================================================");
  console.log("✅ KAGGLE T4 GPU O'QITISH AVTOMATIK ISHGA TUSHIRILDI!");
  console.log(`📌 Versiya: ${result.versionNumber ?? 1}`);
  console.log(`🔗 Jonli kuzatish linki: ${kernelUrl}`);
  console.log("======================================================\n");

  return {
    versionNumber: result.versionNumber ?? 1,
    url: kernelUrl,
    username,
  };
}

export async function getKernelStatusData() {
  const { username, authHeader } = await loadKaggleCredentials();
  const url = `https://www.kaggle.com/api/v1/kernels/status?userName=${encodeURIComponent(
    username
  )}&kernelSlug=${encodeURIComponent(KERNEL_SLUG)}`;

  const resp = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: authHeader,
      Accept: "application/json",
    },
  });

  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Status olishda xato (${resp.status}): ${txt}`);
  }

  const data = await resp.json();
  return {
    status: String(data.status || "unknown"),
    failureMessage: data.failureMessage || "",
    url: `https://www.kaggle.com/code/${username}/${KERNEL_SLUG}`,
    username,
  };
}

/**
 * Kaggle kernel logining oxirgi qatorlarini oladi (xatoni tashxislash uchun).
 */
export async function getKernelLogTail(maxLines = 30) {
  try {
    const { username, authHeader } = await loadKaggleCredentials();
    const url = `https://www.kaggle.com/api/v1/kernels/output?userName=${encodeURIComponent(
      username
    )}&kernelSlug=${encodeURIComponent(KERNEL_SLUG)}`;
    const resp = await fetch(url, { headers: { Authorization: authHeader, Accept: "application/json" } });
    if (!resp.ok) return `(log olinmadi: HTTP ${resp.status})`;
    const data = await resp.json();
    let raw = data.log || "";
    let lines = [];
    try {
      const entries = JSON.parse(raw);
      lines = entries.map((e) => String(e.data || "").replace(/\r/g, "")).join("").split("\n");
    } catch {
      lines = String(raw).split("\n");
    }
    lines = lines.map((l) => l.trimEnd()).filter(Boolean);
    return lines.slice(-maxLines).join("\n") || "(log bo'sh)";
  } catch (e) {
    return `(log olishda xato: ${e.message})`;
  }
}

// Agar to'g'ridan-to'g'ri terminaldan chaqirilgan bo'lsa:
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const action = (process.argv[2] || "push").toLowerCase();
  if (action === "log") {
    getKernelLogTail(60).then((t) => console.log(t));
  } else if (action === "status") {
    getKernelStatusData()
      .then((data) => {
        console.log("======================================================");
        console.log("📊 KAGGLE GPU O'QITISH HOLATI:");
        console.log(`• Holat (Status): ${data.status}`);
        if (data.failureMessage) console.log(`• Xabar: ${data.failureMessage}`);
        console.log(`• Link: ${data.url}`);
        console.log("======================================================");
      })
      .catch((e) => {
        console.error("❌", e.message);
        process.exit(1);
      });
  } else if (action === "stage2" || action === "movies" || action === "onnx") {
    pushTrainingKernel(action).catch((e) => {
      console.error("❌", e.message);
      process.exit(1);
    });
  } else {
    pushTrainingKernel("stage1").catch((e) => {
      console.error("❌", e.message);
      process.exit(1);
    });
  }
}
