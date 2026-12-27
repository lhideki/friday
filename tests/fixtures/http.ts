import {once} from 'node:events';
import type {Server} from 'node:http';
import type {TestContext} from 'node:test';
import {portFor} from '../../src/server/http.ts';

export async function listen(server: Server, t: TestContext) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = server[Symbol.asyncDispose]();
    // Test browsers may keep requests open until their own cleanup hook runs.
    server.closeAllConnections();
    await closed;
  });
  return 'http://127.0.0.1:' + portFor(server);
}
