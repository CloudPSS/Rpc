import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, Socket } from 'node:net';
import { test } from 'node:test';
import { createClient, TProtocolException } from '../dist/index.js';
import RoomService from '../dist/test/test/thrift/gen-nodejs/RoomService.js';

test('invalid JS options fail before a socket starts connecting', (t) => {
  const connect = t.mock.method(Socket.prototype, 'connect', () => assert.fail('unexpected connection attempt'));
  const port = 4000;
  assert.throws(() => createClient({ port, maxLength: null }), TProtocolException);
  for (const options of [
    { timeout: null },
    { connect_timeout: null },
    { retry_max_delay: null },
    { tls: { timeout: null } },
    { timeout: Infinity },
    { connect_timeout: 0x8000_0000 },
    { max_attempts: -1 },
    { max_attempts: Number.NaN },
  ]) {
    assert.throws(() => createClient({ port, ...options }), RangeError);
  }
  assert.equal(connect.mock.callCount(), 0);
});

test('connection deadline bounds zero-delay retries and long backoff', { timeout: 5000 }, async (t) => {
  // Simulate immediate failures independently of the operating system's TCP retry policy.
  t.mock.method(Socket.prototype, 'connect', function () {
    queueMicrotask(() => this.destroy());
    return this;
  });
  for (const retry_max_delay of [0, 5000]) {
    const client = createClient({ port: 4000, connect_timeout: 50, retry_max_delay });
    t.after(() => client.destroy());
    let attempts = 0;
    let timeouts = 0;
    client.on('reconnecting', () => attempts++);
    client.on('timeout', () => timeouts++);
    const room = client.get(RoomService);
    await assert.rejects(room.remove('queued'), /timed out/);
    await assert.rejects(room.remove('closed'), /closed/);
    await client.end();
    assert.equal(timeouts, 1);
    if (retry_max_delay === 0) assert.ok(attempts >= 1);
    else assert.equal(attempts, 1);
  }
});

test('TLS timeout is preserved while waiting for secureConnect', { timeout: 5000 }, async (t) => {
  const server = createServer((socket) => socket.resume());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const client = createClient({ port: server.address().port, tls: { timeout: 40 } });
  t.after(() => client.destroy());
  await once(client, 'timeout');
  assert.equal(client.connected, false);
  await client.end();
});
