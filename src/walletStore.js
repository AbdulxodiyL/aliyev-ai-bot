import fs from "node:fs/promises";
import path from "node:path";
import { ROOT_DIR } from "./config.js";

const WALLET_FILE = path.join(ROOT_DIR, "usage_wallet.json");

async function readWallet() {
  try {
    const parsed = JSON.parse(await fs.readFile(WALLET_FILE, "utf-8"));
    if (parsed && typeof parsed.balance === "number") return parsed;
  } catch {}
  return { balance: 6000, currency: "UZS" };
}

async function saveWallet(wallet) {
  await fs.writeFile(WALLET_FILE, JSON.stringify(wallet, null, 2), "utf-8");
  return wallet;
}

export async function getWalletBalance() {
  return readWallet();
}

export async function chargeWallet(amount, reason = "Media transkripti") {
  const wallet = await readWallet();
  wallet.balance = Math.max(0, Number(wallet.balance) - Math.max(0, Number(amount)));
  wallet.lastCharge = { amount, reason, at: new Date().toISOString() };
  return saveWallet(wallet);
}
