import type { Key } from 'node:readline';
import type { Interface } from 'node:readline/promises';

// In bracketed paste mode embedded newlines belong to the prompt, not to new turns.
export function readPrompt(terminal: Interface, input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
  return new Promise<string>(resolve => {
    const lines: string[] = [];
    let pasting = false;
    let multiline = false;
    function keypress(_: string, key: Key) {
      if (key.name === 'paste-start') pasting = true;
      if (key.name === 'paste-end') pasting = false;
    }
    function close() { finish('/exit'); }
    function finish(value: string) {
      terminal.off('line', line);
      terminal.off('close', close);
      input.off('keypress', keypress);
      if (terminal.terminal) output.write('\x1b[?2004l');
      resolve(value.trim());
    }
    function line(value: string) {
      if (!pasting && !multiline && !lines.length && value === '/paste') {
        multiline = true;
        output.write('Paste your text, then enter /end on a separate line.\n');
        return;
      }
      if (multiline && !pasting && value === '/end') return finish(lines.join('\n'));
      lines.push(value);
      if (!pasting && !multiline) finish(lines.join('\n'));
    }
    terminal.on('line', line);
    terminal.once('close', close);
    input.on('keypress', keypress);
    if (terminal.terminal) output.write('\x1b[?2004h');
    terminal.setPrompt('\nYou > ');
    terminal.prompt();
  });
}
