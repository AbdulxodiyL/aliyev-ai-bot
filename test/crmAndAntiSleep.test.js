import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import {
  isSafeExternalUrl,
  extractGenericAudioItems,
  verifyWebhookSecret,
  normalizeBaseUrl,
} from "../src/crmService.js";
import { runAntiSleepPing, getAntiSleepState } from "../src/healthServer.js";

test("isSafeExternalUrl allows public https and blocks SSRF targets", () => {
  assert.equal(isSafeExternalUrl("https://company.amocrm.ru/api/v4/account"), true);
  assert.equal(isSafeExternalUrl("http://example.com/audio.mp3"), true);
  assert.equal(isSafeExternalUrl("http://localhost:7860/health"), false);
  assert.equal(isSafeExternalUrl("http://127.0.0.1/secret"), false);
  assert.equal(isSafeExternalUrl("http://169.254.169.254/latest/meta-data"), false);
  assert.equal(isSafeExternalUrl("http://192.168.1.10/call.mp3"), false);
  assert.equal(isSafeExternalUrl("http://10.0.0.5/call.mp3"), false);
  assert.equal(isSafeExternalUrl("file:///etc/passwd"), false);
  assert.equal(isSafeExternalUrl("not-a-url"), false);
});

test("normalizeBaseUrl adds https and strips trailing slashes", () => {
  assert.equal(normalizeBaseUrl("mycrm.amocrm.ru///"), "https://mycrm.amocrm.ru");
  assert.equal(normalizeBaseUrl("https://test.bitrix24.uz/rest/1/abc/"), "https://test.bitrix24.uz/rest/1/abc");
});

test("extractGenericAudioItems parses common CRM JSON payload shapes", () => {
  const payload = {
    calls: [
      { id: 101, audio_url: "https://cdn.example.com/101.mp3", phone: "+998901112233", duration: 42 },
      { call_id: "c-2", recordingUrl: "https://cdn.example.com/102.ogg" },
      { id: 103, title: "no audio here" },
    ],
  };
  const items = extractGenericAudioItems(payload, "TestCRM");
  assert.equal(items.length, 2);
  assert.equal(items[0].callId, "101");
  assert.equal(items[0].audioUrl, "https://cdn.example.com/101.mp3");
  assert.equal(items[0].phone, "+998901112233");
  assert.equal(items[0].durationSec, 42);
  assert.equal(items[1].callId, "c-2");
  assert.equal(items[1].audioUrl, "https://cdn.example.com/102.ogg");
});

test("verifyWebhookSecret validates exact secrets safely", () => {
  assert.equal(verifyWebhookSecret("crm_secret_123", "crm_secret_123"), true);
  assert.equal(verifyWebhookSecret("crm_secret_124", "crm_secret_123"), false);
  assert.equal(verifyWebhookSecret("", "crm_secret_123"), false);
  assert.equal(verifyWebhookSecret("short", "much_longer_secret"), false);
});

test("runAntiSleepPing sends GET request and records health state", async () => {
  let hitCount = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/ping") {
      hitCount++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const before = getAntiSleepState().pingCount;
    const res = await runAntiSleepPing(`http://127.0.0.1:${port}/ping`);
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(hitCount, 1);
    const after = getAntiSleepState();
    assert.equal(after.pingCount, before + 1);
    assert.equal(after.lastPingStatus, 200);
    assert.equal(after.intervalSec, 120);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
