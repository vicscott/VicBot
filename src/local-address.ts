import { networkInterfaces } from 'node:os';
import { isIP } from 'node:net';

/** Compare actual interface addresses, never DNS names or forwarded client headers. */
export function localAddress(peer: string): string | null {
  const ip = peer.replace(/^::ffff:(?=\d+\.)/i, '');
  if (!isIP(ip) || ip === '::' || ip === '0.0.0.0' || ip.includes('%')) return null;
  for (const rows of Object.values(networkInterfaces())) {
    if (rows?.some(row => row.address === ip)) return ip;
  }
  return null;
}
