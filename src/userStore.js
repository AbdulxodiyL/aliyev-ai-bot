import fs from "node:fs/promises";
import path from "node:path";
import { ROOT_DIR } from "./config.js";
import { getAdminSettings } from "./adminSettings.js";

const USERS_FILE = path.join(ROOT_DIR, "users.json");

function getStarterBonus() {
  const s = getAdminSettings();
  return typeof s.starterBalance === "number" ? s.starterBalance : 6000;
}

async function readUsers() {
  try {
    const parsed = JSON.parse(await fs.readFile(USERS_FILE, "utf-8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {}
  return {};
}

async function saveUsers(users) {
  await fs.writeFile(USERS_FILE, JSON.stringify(users, null, 2), "utf-8");
  return users;
}

export async function getAllUsersMap() {
  return readUsers();
}

export async function getUser(userId) {
  const users = await readUsers();
  return users[String(userId)] || null;
}

export async function findUserByQuery(query) {
  const q = String(query || "").trim().replace(/^@/, "").toLowerCase();
  if (!q) return null;
  const users = await readUsers();

  if (users[q]) {
    return { userId: q, user: users[q] };
  }

  const digitsOnly = q.replace(/\D+/g, "");
  for (const [uid, u] of Object.entries(users)) {
    const uname = String(u.username || "").toLowerCase();
    const uphone = String(u.phone || "").replace(/\D+/g, "");
    const name = String(u.name || "").toLowerCase();
    if (
      (uname && uname === q) ||
      (digitsOnly.length >= 7 && uphone.endsWith(digitsOnly)) ||
      (name && name === q)
    ) {
      return { userId: uid, user: u };
    }
  }
  return null;
}

export async function getPendingTopups() {
  const users = await readUsers();
  const list = [];
  for (const [uid, u] of Object.entries(users)) {
    if (u?.pendingTopup && u.pendingTopup.status === "pending") {
      list.push({
        userId: uid,
        name: u.name || "Foydalanuvchi",
        username: u.username || "",
        phone: u.phone || "",
        balance: u.balance ?? 0,
        pendingTopup: u.pendingTopup,
      });
    }
  }
  return list;
}

export async function ensureUser(tgFrom) {
  const starter = getStarterBonus();
  if (!tgFrom?.id) {
    return {
      registered: true,
      balance: starter,
      currency: "UZS",
      sttLang: "uz",
      ttsVoice: "uz-UZ-SardorNeural",
    };
  }

  const key = String(tgFrom.id);
  const users = await readUsers();
  const existing = users[key];

  if (existing && existing.registered) {
    let changed = false;
    if (!existing.sttLang) {
      existing.sttLang = "uz";
      changed = true;
    }
    if (!existing.ttsVoice) {
      existing.ttsVoice = "uz-UZ-SardorNeural";
      changed = true;
    }
    if (tgFrom.username && existing.username !== tgFrom.username) {
      existing.username = tgFrom.username;
      changed = true;
    }
    if (changed) await saveUsers(users);
    return existing;
  }

  const fullName = [tgFrom.first_name, tgFrom.last_name].filter(Boolean).join(" ").trim();
  users[key] = {
    registered: true,
    balance: existing?.balance ?? starter,
    currency: "UZS",
    name: existing?.name || fullName || "Foydalanuvchi",
    phone: existing?.phone || "",
    username: tgFrom.username || existing?.username || "",
    sttLang: existing?.sttLang || "uz",
    ttsVoice: existing?.ttsVoice || "uz-UZ-SardorNeural",
    totalTranscriptions: existing?.totalTranscriptions || 0,
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  await saveUsers(users);
  return users[key];
}

export async function registerUser(userId, profile = {}) {
  const starter = getStarterBonus();
  const users = await readUsers();
  const key = String(userId);
  const prev = users[key] || {};
  users[key] = {
    ...prev,
    registered: true,
    balance: prev.balance ?? profile.balance ?? starter,
    currency: "UZS",
    name: profile.name || prev.name || "",
    phone: profile.phone || prev.phone || "",
    username: profile.username || prev.username || "",
    sttLang: prev.sttLang || "uz",
    ttsVoice: prev.ttsVoice || "uz-UZ-SardorNeural",
    createdAt: prev.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await saveUsers(users);
  return users[key];
}

export async function updateUser(userId, patch = {}) {
  const starter = getStarterBonus();
  const users = await readUsers();
  const key = String(userId);
  users[key] = {
    ...(users[key] || {
      registered: true,
      balance: starter,
      currency: "UZS",
      sttLang: "uz",
      ttsVoice: "uz-UZ-SardorNeural",
    }),
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  await saveUsers(users);
  return users[key];
}

export function evaluateServiceAccess({ balance, pricePerMinute = 285, requiredCost = 0 } = {}) {
  const rate = Number(pricePerMinute ?? 285);
  const bal = Math.max(0, Number(balance ?? 0));
  if (rate <= 0) {
    return { allowed: true, reason: "free", balance: bal, required: 0 };
  }
  const minRequired = requiredCost > 0 ? Math.max(1, Math.round(requiredCost)) : 65;
  if (bal <= 0) {
    return { allowed: false, reason: "empty", balance: bal, required: minRequired };
  }
  if (bal < minRequired) {
    return { allowed: false, reason: "insufficient", balance: bal, required: minRequired };
  }
  return { allowed: true, reason: "ok", balance: bal, required: minRequired };
}

export async function getUserBalance(userId) {
  const user = await getUser(userId);
  return user?.balance ?? getStarterBonus();
}

export async function chargeUser(userId, amount, reason = "Media transkripti", extraSeconds = 0) {
  const user = await getUser(userId);
  const current = user?.balance ?? getStarterBonus();
  const next = Math.max(0, current - Math.max(0, Number(amount)));
  return updateUser(userId, {
    balance: next,
    totalTranscriptions: (user?.totalTranscriptions || 0) + 1,
    totalSecondsUsed: (user?.totalSecondsUsed || 0) + Math.max(0, Number(extraSeconds || 0)),
    lastCharge: { amount, reason, at: new Date().toISOString() },
  });
}

export async function recordUserJob(userId, jobItem) {
  const user = await getUser(userId);
  const prev = Array.isArray(user?.recentJobs) ? user.recentJobs : [];
  const nextJobs = [jobItem, ...prev].slice(0, 10);
  return updateUser(userId, { recentJobs: nextJobs });
}

export async function addUserBalance(userId, amount, reason = "Balans to'ldirildi") {
  const user = await getUser(userId);
  const current = user?.balance ?? getStarterBonus();
  return updateUser(userId, {
    balance: Math.max(0, current + Number(amount)),
    lastTopup: { amount, reason, at: new Date().toISOString() },
  });
}
