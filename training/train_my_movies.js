import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { pushTrainingKernel } from "./kaggle_auto_launcher.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

dotenv.config({ path: path.join(ROOT_DIR, ".env") });

const DATASET_DIR = path.join(__dirname, "dataset");
const BUNDLE_TAR = path.join(__dirname, "dataset_bundle.tar.gz");
const MOVIE_DATASET_REPO = "kamol-aka-movies-dataset";

function createTarGz(sourceDir, outTarGz) {
  return new Promise((resolve, reject) => {
    const proc = spawn("tar", ["-czf", outTarGz, "-C", sourceDir, "."], {
      windowsHide: true,
    });
    let stderr = "";
    proc.stderr.on("data", (c) => (stderr += c.toString()));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Arxivlash (tar) xatosi (${code}): ${stderr}`));
    });
  });
}

function computeSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function uploadBundleToHuggingFacePrivateDataset(hfToken, bundlePath) {
  const whoResp = await fetch("https://huggingface.co/api/whoami-v2", {
    headers: { Authorization: `Bearer ${hfToken}` },
  });
  if (!whoResp.ok) throw new Error(`HuggingFace auth xatosi (${whoResp.status})`);
  const who = await whoResp.json();
  const username = who.name;
  const fullRepo = `${username}/${MOVIE_DATASET_REPO}`;

  // 1. Yopiq (Private) Dataset repozitoriyasini yaratamiz (begonalarga ko'rinmaydi!)
  await fetch("https://huggingface.co/api/repos/create", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${hfToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: MOVIE_DATASET_REPO,
      type: "dataset",
      private: true,
    }),
  }).catch(() => {});

  const stat = await fs.stat(bundlePath);
  const size = stat.size;
  const oid = await computeSha256(bundlePath);
  const sizeMb = (size / (1024 * 1024)).toFixed(1);

  console.log(`☁️  [2/3] Kinolar bazasi (${sizeMb} MB) yopiq Hugging Face xazinangizga yuklanmoqda...`);

  // 2. Git LFS Batch Upload (katta kino bazalarni ham bemalol yuklaydi!)
  const lfsBatchResp = await fetch(
    `https://huggingface.co/datasets/${fullRepo}.git/info/lfs/objects/batch`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hfToken}`,
        Accept: "application/vnd.git-lfs+json",
        "Content-Type": "application/vnd.git-lfs+json",
      },
      body: JSON.stringify({
        operation: "upload",
        transfers: ["basic"],
        objects: [{ oid, size }],
      }),
    }
  );

  if (!lfsBatchResp.ok) {
    const errTxt = await lfsBatchResp.text();
    throw new Error(`LFS Batch xatosi (${lfsBatchResp.status}): ${errTxt}`);
  }

  const lfsData = await lfsBatchResp.json();
  const objInfo = lfsData?.objects?.[0];

  if (objInfo?.actions?.upload) {
    const { href, header = {} } = objInfo.actions.upload;
    const fileBuf = await fs.readFile(bundlePath);
    const putResp = await fetch(href, {
      method: "PUT",
      headers: header,
      body: fileBuf,
    });
    if (!putResp.ok) {
      const errTxt = await putResp.text();
      throw new Error(`Fayl yuklash xatosi (${putResp.status}): ${errTxt}`);
    }

    if (objInfo.actions.verify) {
      await fetch(objInfo.actions.verify.href, {
        method: "POST",
        headers: {
          ...(objInfo.actions.verify.header || {}),
          "Content-Type": "application/vnd.git-lfs+json",
        },
        body: JSON.stringify({ oid, size }),
      }).catch(() => {});
    }
  }

  // 3. Commit qilish
  const commitLines = [
    JSON.stringify({
      key: "header",
      value: { summary: "Upload custom Uzbek movie training bundle" },
    }),
    JSON.stringify({
      key: "lfsFile",
      value: {
        path: "dataset_bundle.tar.gz",
        algo: "sha256",
        oid,
        size,
      },
    }),
  ];

  const commitResp = await fetch(
    `https://huggingface.co/api/datasets/${fullRepo}/commit/main`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hfToken}`,
        "Content-Type": "application/x-ndjson",
      },
      body: commitLines.join("\n"),
    }
  );

  if (!commitResp.ok) {
    const errTxt = await commitResp.text();
    throw new Error(`Dataset commit xatosi (${commitResp.status}): ${errTxt}`);
  }

  console.log(`✅ Kinolar bazasi muvaffaqiyatli yuklandi: https://huggingface.co/datasets/${fullRepo}`);
  return fullRepo;
}

async function main() {
  const hfToken = (process.env.HF_TOKEN || "").trim();
  if (!hfToken) {
    throw new Error(".env faylida HF_TOKEN topilmadi!");
  }

  const csvPath = path.join(DATASET_DIR, "metadata.csv");
  try {
    await fs.access(csvPath);
  } catch {
    throw new Error(
      "Hali kinolar kesilmagan!\n" +
        "1) O'zbekcha kinolarni 'training/raw_media/' papkasiga tashlang.\n" +
        "2) 'npm run train:dataset' buyrug'ini ishga tushirib kinolarni bo'laklang.\n" +
        "3) So'ng 'npm run train:movies' ni bosing!"
    );
  }

  console.log("📦 [1/3] Kesilgan kino bo'laklari va matnlar (training/dataset) arxivlanmoqda...");
  await createTarGz(DATASET_DIR, BUNDLE_TAR);

  try {
    await uploadBundleToHuggingFacePrivateDataset(hfToken, BUNDLE_TAR);
    console.log("🚀 [3/3] Kaggle T4 GPU'da 'Kamol Aka AI' ustidan kinolarni o'qitish boshlanmoqda...");
    await pushTrainingKernel("movies");
  } finally {
    await fs.rm(BUNDLE_TAR, { force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("❌ Xatolik:", err.message);
  process.exit(1);
});
