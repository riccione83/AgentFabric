import { text } from 'node:stream/consumers';
import { collaborate, bounded, checkCodex, probe } from './agent.ts';
import { announce, addresses } from './discovery.ts';
import { shareSession } from './support.ts';
import { endpoint, serve, serveRemote } from './lan.ts';

try {
  if (process.argv[2] === '--remote') {
    const { remotePrompt } = await import('./tui.ts');
    await probe('codex');
    const options = await remotePrompt(addresses()[0] ?? '');
    if (options) {
      const { ip, port } = endpoint(options.address);
      const slots = Number(process.argv[3] ?? 4);
      const node = await serveRemote(ip, slots, options.password,
        (task, feedback, signal) => collaborate(task, 'codex', feedback, signal), port);
      options.password = '';
      await node.ready;
      console.error('Remote worker ready · ' + options.address + ' · ' + slots + ' Codex slots · one session');
      await node.closed;
      console.error('Session ended.');
    }
  } else if (process.argv[2] === '--check-and-serve' || process.argv[2] === '--serve') {
    const slots = Number(process.argv[3] ?? 4);
    const ips = addresses();
    const ip = process.argv[4] ?? ips[0];
    if (!ips.includes(ip)) throw new Error('No valid LAN IPv4 address. Check the network.');
    await probe('codex');
    if (process.argv[2] === '--check-and-serve') {
      console.error('Testing local Codex (one request)…');
      await checkCodex();
      console.error('Codex responded. Starting worker…');
    }
    const node = serve(ip, slots, (task, feedback, signal) => collaborate(task, 'codex', feedback, signal));
    await node.ready;
    let paired = false;
    if (process.argv[5] === '--pair-mac') {
      try {
        await shareSession(node.code);
        paired = true;
        console.error('Automatic pairing ready. Select slots on the controller within 10 minutes.');
      } catch {
        console.error('Temporary pairing unavailable. Enter the key on the controller.');
      }
    }
    if (!paired) {
      console.error(`Session key for the controller only: ${node.code}`);
    }
    const stop = announce(ip, slots, node.available);
    try {
      await node.closed;
    } finally {
      stop();
    }
    console.error('Session ended.');
  } else {
    console.log(await collaborate(bounded(await text(process.stdin), 6000), process.argv[2] ?? 'codex'));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Worker error');
  process.exitCode = 1;
}
