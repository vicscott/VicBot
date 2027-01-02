import { localAddress } from './local-address';
import { networkInterfaces } from "node:os";
import { EXTRA_HOSTS, TIMERS } from "./config";
import { RELAY_HEADER, relayConfig } from "./daemon/relay";
import type { Actor } from "./engine/tasks";
import { currentHost, currentPort } from "./network";
import { db, newId } from "./store";
import { closeStreams } from "./streams";
import type { Device, Scope } from "./types";

const ALNUM = [[48, 10], [65, 26], [97, 26]].flatMap(([start, n]) => Array.from({ length: n! }, (_, i) => String.fromCharCode(start! + i))).join("");
const LOOPBACK_IPS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const loopbackHosts = (port: number) => [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];

export function allowedHosts(): string[] {
  const host = currentHost();
  const port = currentPort();
  const endpoints = host === "0.0.0.0" || host === "::"
    ? Object.values(networkInterfaces()).flatMap((rows) => (rows ?? []).map((row) => row.address))
    : [host];
  const relay = relayConfig();
  return [...new Set([...loopbackHosts(port), ...endpoints.map((h) => `${h.includes(":") ? `[${h}]` : h}:${port}`),
    ...EXTRA_HOSTS, ...(relay ? [new URL(relay.url).host] : [])])];
}

export function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function randomCode(len: number, alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
}

/** A pair code is valid for five minutes and redeemable once. Only its hash is stored. */
export function createPairCode(scope: Scope): { code: string; expiresAt: number } {
  const code = randomCode(8);
  const expiresAt = Date.now() + TIMERS.pairCodeMs;
  db().addPairCode(sha256(code), scope, expiresAt);
  return { code, expiresAt };
}

let failedPairs: number[] = [];

export function redeemPairCode(code: string, name: string): { device: Device; token: string } {
  const now = Date.now();
  failedPairs = failedPairs.filter((t) => now - t < TIMERS.pairCodeMs);
  if (failedPairs.length >= 10) throw new Error("too many failed pairing attempts; wait a few minutes");
  const scope = db().redeemPairCode(sha256(code.trim().toUpperCase()));
  if (!scope) {
    failedPairs.push(now);
    throw new Error("that code is wrong, used or expired");
  }
  return issueDevice(name, scope as Scope);
}

export function issueDevice(name: string, scope: Scope): { device: Device; token: string } {
  const now = Date.now();
  const token = `vb_${randomCode(40, ALNUM)}`;
  const device: Device = { id: newId("d_"), name: name.trim().slice(0, 60) || "device", scope, createdAt: now, lastSeen: now, revoked: false };
  db().addDevice(device, sha256(token));
  db().ledger({ taskId: null, runId: null, action: "device.pair", initiator: "person", device: device.id, detail: { name: device.name, scope } });
  return { device, token };
}

export function revokeDevice(id: string, by: Actor): Device {
  const device = db().devices().find((d) => d.id === id);
  if (!device) throw new Error("no such device");
  device.revoked = true;
  db().updateDevice(device);
  closeStreams(device.id);
  db().ledger({ taskId: null, runId: null, action: "device.revoke", initiator: "person", device: by.device, detail: { id } });
  return device;
}

const seen = new Map<string, number>();

/**
 * An extra way to authenticate a request, such as a hosted account session. A provider returns an
 * actor or null and must not throw for a request it does not recognize. Providers run in the order
 * they were added and only after the built-in loopback and device-token checks failed, so they can
 * add identities but never take one away.
 */
export type AuthProvider = (req: Request, ip: string | null) => Actor | null;

const providers: AuthProvider[] = [];

/** Adds a provider; the returned function removes it. */
export function addAuthProvider(provider: AuthProvider): () => void {
  providers.push(provider);
  return () => {
    const i = providers.indexOf(provider);
    if (i >= 0) providers.splice(i, 1);
  };
}

function fromProviders(req: Request, ip: string | null): Actor | null {
  for (const provider of providers) {
    try {
      const actor = provider(req, ip);
      if (actor) return actor;
    } catch {
      // A broken provider denies; it must not open the door or take the daemon down.
    }
  }
  return null;
}

// A proxy on this machine can have a local socket peer. Never infer local authority
// from forwarded traffic, cross-origin requests, or a caller-supplied Host alone.
function directLocal(req: Request, peer: string, host: string): boolean {
  const origin = req.headers.get('origin');
  const site = req.headers.get('sec-fetch-site');
  if (origin !== null && origin !== `${new URL(req.url).protocol}//${host}`) return false;
  if (site && site !== 'same-origin' && site !== 'none') return false;
  for (const name of req.headers.keys()) {
    if (name.startsWith('x-forwarded-') || ['forwarded','via','x-real-ip','cf-connecting-ip','true-client-ip'].includes(name)) return false;
  }
  const boundHost = currentHost();
  const boundPort = currentPort();
  if (LOOPBACK_IPS.has(peer)) return loopbackHosts(boundPort).includes(host);
  const ip = localAddress(peer);
  return !!ip && (boundHost === ip || boundHost === '0.0.0.0' || boundHost === '::') &&
    host === `${ip.includes(':') ? `[${ip}]` : ip}:${boundPort}`;
}
export function authenticate(req: Request, ip: string | null): Actor | null {
  const relayed = req.headers.has(RELAY_HEADER);
  const host = req.headers.get("host") ?? "";
  if (!relayed && ip && process.env.VICBOT_LOCAL_TRUST !== '0' && directLocal(req, ip, host)) return { device: "local", scope: "full" };
  const header = req.headers.get("authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7) : relayed ? null : new URL(req.url).searchParams.get("token");
  if (!token) return relayed ? null : fromProviders(req, ip);
  const device = db().deviceByToken(sha256(token));
  if (!device || device.revoked) return relayed ? null : fromProviders(req, ip);
  const last = seen.get(device.id) ?? 0;
  if (Date.now() - last > 60_000) {
    seen.set(device.id, Date.now());
    db().updateDevice({ ...device, lastSeen: Date.now() });
  }
  return { device: device.id, scope: device.scope };
}
