import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { issueDevice } from "./auth";
import { HOME } from "./config";
import { pairingAddresses } from "./pairing";

const credentialsFile = join(HOME, "direct-login.json");
const windowMs = 60_000;
let attempts: number[] = [];
let verifying = 0;

function credentials(): { username: string; hash: string } | null {
  try {
    const data = JSON.parse(readFileSync(credentialsFile, "utf8"));
    return typeof data?.username === "string" && typeof data.hash === "string" ? data : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function directConnectionInfo() {
  const addresses = pairingAddresses().addresses
    .filter(({ kind, reachable }) => reachable && (kind === "lan" || kind === "host"))
    .map(({ url }) => url);
  return { username: credentials()?.username ?? null, addresses };
}

export async function setDirectLogin(username: string, password: string): Promise<{ username: string | null }> {
  const name = username.trim();
  if (!name || name.length > 64 || password.length < 12 || password.length > 256) {
    throw new Error("Use a username of up to 64 characters and a password of 12–256 characters.");
  }
  const hash = await Bun.password.hash(password, { algorithm: "argon2id" });
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const temporary = `${credentialsFile}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify({ username: name, hash }), { mode: 0o600, flag: "wx" });
  renameSync(temporary, credentialsFile);
  attempts = [];
  return { username: name };
}

export async function loginDirect(username: string, password: string, name: string) {
  const account = credentials();
  if (!account) throw new Error("Set up Direct Connect in Devices on your VicBot host first.");
  attempts = attempts.filter((at) => Date.now() - at < windowMs);
  if (attempts.length >= 8 || verifying >= 2) throw new Error("Too many login attempts. Try again in a minute.");
  verifying++;
  try {
    if (username.trim() !== account.username || password.length > 256 || !await Bun.password.verify(password, account.hash) ||
      credentials()?.hash !== account.hash) {
      attempts.push(Date.now());
      throw new Error("Incorrect username or password.");
    }
    return issueDevice(name, "standard");
  } finally {
    verifying--;
  }
}
