import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { local } from './lan.ts';

const group = '239.255.74.82';
const port = 7481;
export type NodeInfo = { ip: string; slots: number };

export function addresses() {
  return Object.values(networkInterfaces()).flatMap(list => list ?? [])
    .filter(item => !item.internal && local(item.address)).map(item => item.address);
}

export function announce(ip: string, slots: number, available: () => boolean) {
  const socket = createSocket({ type: 'udp4', reuseAddr: true });
  socket.on('error', () => console.error('UDP discovery error. Check the firewall.'));
  socket.on('message', (data, peer) => {
    if (!available() || !local(peer.address) || data.length !== 29) return;
    const query = data.toString();
    if (/^AF1\? [a-f0-9]{24}$/.test(query)) {
      socket.send(`${query} ${slots}`, peer.port, peer.address);
    }
  });
  socket.bind(port, () => {
    try {
      socket.addMembership(group, ip);
      console.error(`Discovery active · ${ip} · ${slots} Codex slots`);
    } catch { console.error('Multicast unavailable on this interface.'); }
  });
  return () => socket.close();
}

export async function discover(interfaces = addresses(), duration = 2500) {
  const query = 'AF1? ' + randomBytes(12).toString('hex');
  const nodes = new Map<string, NodeInfo>();
  await Promise.all(interfaces.map(ip => new Promise<void>(resolve => {
    const socket = createSocket('udp4');
    socket.on('message', (data, peer) => {
      if (!local(peer.address) || peer.port !== port || data.length !== query.length + 2 || nodes.size >= 32) return;
      const reply = data.toString();
      if (reply.startsWith(query + ' ') && /[1-4]$/.test(reply)) {
        nodes.set(peer.address, { ip: peer.address, slots: Number(reply.at(-1)) });
      }
    });
    socket.on('error', () => console.error(`UDP discovery unavailable on ${ip}`));
    socket.bind(0, ip, () => {
      try {
        socket.setMulticastInterface(ip);
        socket.setMulticastTTL(1);
        socket.send(query, port, group);
      } catch { console.error(`Multicast unavailable on ${ip}`); }
    });
    setTimeout(() => { socket.close(); resolve(); }, duration);
  })));
  return [...nodes.values()].sort((a,b) => a.ip.localeCompare(b.ip));
}
