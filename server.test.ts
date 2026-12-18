import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import test from 'node:test';

test('production server starts with the SPA fallback registered', { timeout: 15_000 }, async (t) => {
  const server = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    env: { ...process.env, NODE_ENV: 'production', PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(server, 'close');
  t.after(async () => {
    server.kill();
    await closed;
  });

  let stderr = '';
  server.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const output = createInterface({ input: server.stdout });
  await Promise.race([
    (async () => {
      for await (const line of output) {
        if (line.startsWith('Cosmaxis Lattis server listening on ')) return;
      }
      await closed;
      assert.fail(`Server did not start:\n${stderr}`);
    })(),
    closed.then(([code, signal]) => assert.fail(`Server exited (${code ?? signal}):\n${stderr}`)),
  ]);
});
