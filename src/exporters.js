import fs from "node:fs/promises";
import { Document, Packer, Paragraph, TextRun, HeadingLevel } from "docx";

function formatTimestampSrt(seconds) {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  const millis = Math.floor((seconds - Math.floor(seconds)) * 1000);
  return (
    String(hrs).padStart(2, "0") +
    ":" +
    String(mins).padStart(2, "0") +
    ":" +
    String(secs).padStart(2, "0") +
    "," +
    String(millis).padStart(3, "0")
  );
}

export async function exportToTxt(text, outPath) {
  await fs.writeFile(outPath, text.trim() + "\n", "utf-8");
  return outPath;
}

export async function exportToDocx(text, outPath, title = "Audio/Video Matni (Aliyev AI)") {
  const paragraphs = text
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map(
      (line) =>
        new Paragraph({
          spacing: { after: 160 },
          children: [
            new TextRun({
              text: line.trim(),
              font: "Calibri",
              size: 24, // 12pt
            }),
          ],
        })
    );

  const doc = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            text: title,
            heading: HeadingLevel.HEADING_1,
            spacing: { after: 240 },
          }),
          ...paragraphs,
        ],
      },
    ],
  });

  const buffer = await Packer.toBuffer(doc);
  await fs.writeFile(outPath, buffer);
  return outPath;
}

export async function exportToSrt(segments, fallbackText, outPath) {
  const lines = [];
  if (Array.isArray(segments) && segments.length > 0) {
    let idx = 1;
    for (const seg of segments) {
      const txt = (seg.text || "").trim();
      if (!txt) continue;
      const startTs = formatTimestampSrt(Number(seg.start || 0));
      const endTs = formatTimestampSrt(Number(seg.end || Number(seg.start || 0) + 4));
      lines.push(`${idx}\n${startTs} --> ${endTs}\n${txt}\n`);
      idx++;
    }
  } else {
    const words = fallbackText.trim().split(/\s+/);
    const chunkSize = 10;
    let curTime = 0;
    let idx = 1;
    for (let i = 0; i < words.length; i += chunkSize) {
      const part = words.slice(i, i + chunkSize).join(" ");
      const startTs = formatTimestampSrt(curTime);
      const endTs = formatTimestampSrt(curTime + 4);
      lines.push(`${idx}\n${startTs} --> ${endTs}\n${part}\n`);
      curTime += 4;
      idx++;
    }
  }

  await fs.writeFile(outPath, lines.join("\n"), "utf-8");
  return outPath;
}
