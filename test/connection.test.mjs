import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createTcpServer, Socket } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BinaryReader,
  BinaryWriter,
  FrameDecoder,
  MessageType,
  TApplicationException,
  TProtocolException,
  createClient,
  createServer,
} from '../dist/index.js';
import RoomService from '../dist/test/test/thrift/gen-nodejs/RoomService.js';
import * as RoomService2 from '../dist/test/test/thrift/gen-nodejs/RoomService2.js';
import ObjectService from '../dist/test/dist/fixtures/ObjectService.js';

/**
 * Listen on loopback, keeping cleanup independent of the outcome of the test.
 * @param {import('node:test').TestContext} t Test lifecycle.
 * @param {import('node:net').Server} server RPC or raw TCP server.
 * @param {number} [port] Local port, ephemeral by default.
 * @returns {Promise<number>} Assigned port.
 */
async function listen(t, server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    if (server.listening) server.close();
  });
  return server.address().port;
}

/**
 * Create a client with automatic retries disabled except in tests that exercise them.
 * @param {import('node:test').TestContext} t Test lifecycle.
 * @param {number} port Server port.
 * @param {Partial<import('../dist/index.js').ClientOptions>} [options] Client overrides.
 * @returns {import('../dist/index.js').ThriftClient} Managed client.
 */
function connect(t, port, options) {
  const client = createClient({ port, max_attempts: 0, ...options });
  t.after(() => client.destroy());
  return client;
}

/**
 * Test sequencing without timer races.
 * @returns {{promise: Promise<void>, resolve: () => void}} A manually resolved signal.
 */
function signal() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('invalid ports and frame limits fail before connecting', () => {
  for (const port of [0, -1, 1.5, 65536, '1', '1.5', '1x', Number.NaN, Infinity]) {
    assert.throws(() => createClient({ port }), /port/);
  }
  for (const maxLength of [-1, 0, 0x8000_0000]) {
    assert.throws(() => createServer({ maxLength }), TProtocolException);
    assert.throws(() => createClient({ port: 1, maxLength }), TProtocolException);
  }
});

test(
  'multiplexing, service inheritance, out-of-order results and local encoding failures',
  { timeout: 5000 },
  async (t) => {
    const unblock = signal();
    const server = createServer()
      .route(RoomService, {
        async pppbool(value) {
          await unblock.promise;
          return value;
        },
        remove() {
          throw new Error('cannot remove');
        },
      })
      .route('second', RoomService2, {
        pppbool(value) {
          return !value;
        },
        b(value) {
          return value;
        },
      });
    assert.throws(() => server.route(RoomService, {}), /already exists/);
    const client = connect(t, await listen(t, server));
    const first = client.get(RoomService);
    const second = client.get('second', RoomService2);
    assert.ok(client.has('RoomService'));
    assert.equal(client.get('RoomService'), first);
    assert.equal(client.get('second'), second);
    assert.throws(() => client.get('missing'), /not registered/);
    const pending = first.pppbool(true);
    await assert.rejects(second.b({}), TProtocolException);
    assert.equal(await second.pppbool(true), false);
    await assert.rejects(first.remove('id'), { name: 'TApplicationException', message: 'cannot remove' });
    await assert.rejects(client.get('absent', RoomService).pppbool(true), TApplicationException);
    const view = Uint8Array.from([99, 1, 2, 99]).subarray(1, 3);
    assert.deepEqual(await second.b(view), Buffer.from([1, 2]));
    unblock.resolve();
    assert.equal(await pending, true);
    assert.ok(client.connected);
  },
);

test(
  'partial response rejects all sent calls, survives a failed reconnect and never replays writes',
  { timeout: 5000 },
  async (t) => {
    const received = [];
    const broken = createTcpServer((socket) => {
      const decoder = new FrameDecoder(1024, (frame) => {
        const { name } = new BinaryReader(frame).readMessageBegin();
        received.push(name);
        if (received.length === 2) {
          broken.close();
          socket.end(Buffer.from([0, 0, 0, 20, 0x80]));
        }
      });
      socket.on('data', (chunk) => decoder.push(chunk));
    });
    const port = await listen(t, broken);
    const otherServer = createServer().route(RoomService, { pppbool: (value) => value });
    const other = connect(t, await listen(t, otherServer)).get(RoomService);
    const client = connect(t, port, { max_attempts: 5, retry_max_delay: 40 });
    const first = client.get(RoomService);
    const second = client.get('second', RoomService2);
    const failedHandshake = signal();
    client.on('reconnecting', ({ attempt }) => {
      if (attempt === 2) failedHandshake.resolve();
    });
    await Promise.all([assert.rejects(first.remove('a')), assert.rejects(second.remove('b'))]);
    assert.deepEqual(received, ['RoomService:remove', 'second:remove']);
    const queued = second.remove('queued');
    assert.equal(await other.pppbool(true), true);
    await failedHandshake.promise;
    const writes = [];
    const handlers = { remove: (id) => writes.push(id) };
    await listen(t, createServer().route(RoomService, handlers).route('second', RoomService2, handlers), port);
    await queued;
    assert.deepEqual(writes, ['queued']);
  },
);

test(
  'end during initial connection cancels queued frames and cached services stay closed',
  { timeout: 5000 },
  async (t) => {
    const writes = [];
    const port = await listen(t, createServer().route(RoomService, { remove: (id) => writes.push(id) }));
    const client = connect(t, port, { max_attempts: Infinity });
    const room = client.get(RoomService);
    const rejected = assert.rejects(room.remove('queued'), /closed/);
    const closed = client.end();
    assert.equal(client.end(), closed);
    await Promise.all([closed, rejected]);
    assert.throws(() => client.get(RoomService), /closed/);
    await assert.rejects(room.remove('cached'), /closed/);
    assert.deepEqual(writes, []);
  },
);

test('end inside reconnecting cancels the timer and prevents later delivery', { timeout: 5000 }, async (t) => {
  const server = createServer();
  const port = await listen(t, server);
  server.close();
  await once(server, 'close');
  const client = connect(t, port, { max_attempts: Infinity, retry_max_delay: 20 });
  const queued = assert.rejects(client.get(RoomService).remove('queued'), /closed/);
  let attempts = 0;
  client.on('reconnecting', () => {
    attempts++;
    void client.end();
  });
  await queued;
  await client.end();
  let connections = 0;
  const listening = createServer().on('connection', () => connections++);
  await listen(t, listening, port);
  await delay(60);
  assert.equal(attempts, 1);
  assert.equal(connections, 0);
});

test('exhausting TCP retries rejects queued calls and closes once', { timeout: 5000 }, async (t) => {
  const server = createServer();
  const port = await listen(t, server);
  server.close();
  await once(server, 'close');
  const client = connect(t, port, { max_attempts: 2, retry_max_delay: 5 });
  const attempts = [];
  let closes = 0;
  client.on('reconnecting', ({ attempt }) => attempts.push(attempt));
  client.on('close', () => closes++);
  const room = client.get(RoomService);
  await assert.rejects(room.remove('offline'), { code: 'ECONNREFUSED' });
  await assert.rejects(room.remove('terminal'), /closed/);
  await client.end();
  assert.deepEqual(attempts, [1, 2]);
  assert.equal(closes, 1);
});

test(
  'end waits for all submitted calls, including a delayed write after an earlier reply',
  { timeout: 5000 },
  async (t) => {
    const release = signal();
    t.after(release.resolve);
    const server = createServer().route('object', ObjectService, {
      stats: () => 'ready',
      async put(data) {
        await release.promise;
        return data.value__ubjson.toString('hex');
      },
      ping() {
        throw new Error('remote failure');
      },
    });
    const client = connect(t, await listen(t, server), { max_attempts: Infinity });
    const service = client.get('object', ObjectService);
    assert.equal(await service.stats(), 'ready');
    let closes = 0;
    client.on('close', () => closes++);
    client.on('reconnecting', () => assert.fail('unexpected retry'));
    const put = service.put({ value__ubjson: Buffer.of(43) });
    const failure = assert.rejects(service.ping(), { name: 'TApplicationException', message: 'remote failure' });
    const closed = client.end();
    const results = Promise.allSettled([put, closed]);
    assert.equal(client.end(), closed);
    assert.equal(client.connected, false);
    assert.throws(() => client.get(ObjectService), /closed/);
    await assert.rejects(service.stats(), /closed/);
    await failure;
    assert.equal(closes, 0);
    release.resolve();
    assert.deepEqual(await results, [
      { status: 'fulfilled', value: '2b' },
      { status: 'fulfilled', value: undefined },
    ]);
    assert.equal(closes, 1);
  },
);

test('calls made during drain cannot overtake queued frames', { timeout: 5000 }, async (t) => {
  const received = [];
  const server = createServer().route(RoomService, {
    remove(id) {
      received.push(id.length);
    },
  });
  const port = await listen(t, server);
  const spy = t.mock.method(Socket.prototype, 'connect');
  const client = connect(t, port);
  const socket = spy.mock.calls[0].this;
  spy.mock.restore();
  await once(client, 'connect');
  const room = client.get(RoomService);
  socket.cork();
  const size = socket.writableHighWaterMark + 1;
  const first = room.remove('x'.repeat(size));
  assert.ok(socket.writableNeedDrain);
  const queued = room.remove('ab');
  const last = new Promise((resolve) => {
    socket.prependOnceListener('drain', () => resolve(room.remove('abc')));
  });
  socket.uncork();
  await Promise.all([first, queued, last]);
  assert.deepEqual(received, [size, 2, 3]);
});

test('end cancels unsent calls but drains a write accepted under backpressure', { timeout: 5000 }, async (t) => {
  const received = [];
  const server = createServer().route(RoomService2, {
    b(value) {
      received.push(value.length);
      return value;
    },
    remove(id) {
      received.push(id);
    },
  });
  const port = await listen(t, server);
  const spy = t.mock.method(Socket.prototype, 'connect');
  const client = connect(t, port);
  const socket = spy.mock.calls[0].this;
  spy.mock.restore();
  await once(client, 'connect');
  const room = client.get(RoomService2);
  socket.cork();
  const data = Buffer.alloc(socket.writableHighWaterMark + 1, 42);
  const accepted = room.b(data);
  assert.ok(socket.writableNeedDrain);
  const queued = assert.rejects(room.remove('unsent'), /closed/);
  const closed = client.end();
  socket.uncork();
  const [reply] = await Promise.all([accepted, queued, closed]);
  assert.deepEqual(reply, data);
  assert.deepEqual(received, [data.length]);
});

test(
  'destroy aborts in-flight calls even while end is waiting and emits a single close',
  { timeout: 5000 },
  async (t) => {
    for (const graceful of [false, true]) {
      const received = signal();
      const port = await listen(
        t,
        createTcpServer((socket) => socket.once('data', () => received.resolve())),
      );
      const client = connect(t, port, { max_attempts: Infinity });
      let closed = 0;
      client.on('close', () => closed++);
      const pending = assert.rejects(client.get(RoomService).pppbool(true), /closed/);
      await received.promise;
      const draining = graceful ? client.end() : undefined;
      client.destroy();
      if (graceful) assert.equal(client.end(), draining);
      await Promise.all([client.end(), pending]);
      assert.equal(closed, 1);
      assert.equal(client.connected, false);
    }
  },
);

test('a disconnected peer settles end and rejects unfinished calls without retrying', { timeout: 5000 }, async (t) => {
  const server = createTcpServer((socket) => socket.once('data', () => socket.end()));
  const client = connect(t, await listen(t, server), { max_attempts: Infinity });
  await once(client, 'connect');
  client.on('reconnecting', () => assert.fail('unexpected retry'));
  const failed = assert.rejects(client.get(RoomService).remove('id'), /connection closed/);
  await Promise.all([client.end(), failed]);
});

test('server close drains accepted calls including oneway and sends the final reply', { timeout: 5000 }, async (t) => {
  const updating = signal();
  const release = signal();
  let updated = false;
  const server = createServer().route(RoomService, {
    async update() {
      updating.resolve();
      await release.promise;
      updated = true;
    },
    async pppbool(value) {
      await updating.promise;
      server.close();
      return value;
    },
  });
  const client = connect(t, await listen(t, server));
  const room = client.get(RoomService);
  const closed = once(server, 'close');
  await room.update('oneway');
  assert.equal(await room.pppbool(true), true);
  assert.equal(client.connected, true);
  release.resolve();
  await closed;
  assert.ok(updated);
});

test('server close callback waits for a handler even if the peer disconnected', { timeout: 5000 }, async (t) => {
  const entered = signal();
  const release = signal();
  const disconnected = signal();
  const server = createServer().route(RoomService, {
    async update() {
      entered.resolve();
      await release.promise;
    },
  });
  server.on('connection', (socket) => socket.once('close', disconnected.resolve));
  const client = connect(t, await listen(t, server));
  await client.get(RoomService).update('oneway');
  await entered.promise;
  await client.end();
  await disconnected.promise;
  const callback = signal();
  let called = false;
  const closed = once(server, 'close');
  server.close(() => {
    called = true;
    callback.resolve();
  });
  await closed;
  assert.equal(called, false);
  release.resolve();
  await callback.promise;
});

test(
  'a response exceeding the client limit terminates the socket and settles pending calls',
  { timeout: 5000 },
  async (t) => {
    const port = await listen(t, createServer().route(RoomService2, { b: (value) => value }));
    const client = connect(t, port, { maxLength: 64 });
    const room = client.get(RoomService2);
    await assert.rejects(room.b(Buffer.alloc(128)), TProtocolException);
    assert.equal(client.connected, false);
  },
);

test('a malformed result rejects its own promise without losing the next frame', { timeout: 5000 }, async (t) => {
  const server = createTcpServer((socket) => {
    const decoder = new FrameDecoder(1024, (frame) => {
      const { seqid } = new BinaryReader(frame).readMessageBegin();
      const response = new BinaryWriter();
      response.writeMessageBegin('remove', seqid === 2 ? MessageType.Exception : MessageType.Reply, seqid);
      if (seqid === 2) response.writeApplicationException(new TApplicationException('bad exception'));
      if (seqid !== 1) response.writeFieldStop();
      socket.write(response.frame());
    });
    socket.on('data', (chunk) => decoder.push(chunk));
  });
  const room = connect(t, await listen(t, server)).get(RoomService);
  await Promise.all([
    assert.rejects(room.remove('malformed'), TProtocolException),
    assert.rejects(room.remove('trailing bytes'), TProtocolException),
    room.remove('valid'),
  ]);
});

test('TLS dispatches only after secureConnect and does not reconnect', { timeout: 5000 }, async (t) => {
  // An ephemeral pre-shared key keeps this test independent of certificate files and external tools.
  const psk = randomBytes(32);
  const tls = { maxVersion: 'TLSv1.2', ciphers: 'PSK-AES128-GCM-SHA256' };
  const server = createServer({ tls: { ...tls, pskCallback: () => psk } }).route(RoomService, {
    pppbool: (value) => value,
  });
  const client = connect(t, await listen(t, server), {
    max_attempts: Infinity,
    tls: { ...tls, rejectUnauthorized: false, pskCallback: () => ({ psk, identity: 'test' }) },
  });
  client.on('reconnecting', () => assert.fail('TLS retry'));
  assert.equal(await client.get(RoomService).pppbool(true), true);
  const closed = once(client, 'close');
  server.close();
  await closed;
});

test('100 MB echo with backpressure preserves subsequent calls', { timeout: 30000 }, async (t) => {
  const server = createServer().route(RoomService2, { b: (value) => value });
  const room = connect(t, await listen(t, server)).get(RoomService2);
  const data = Buffer.alloc(100_000_000, 0xa5);
  const [large, small] = await Promise.all([room.b(data), room.b(Buffer.alloc(0))]);
  assert.ok(large.equals(data));
  assert.equal(small.length, 0);
});
