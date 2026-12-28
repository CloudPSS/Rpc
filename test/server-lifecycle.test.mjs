import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { BinaryReader, BinaryWriter, FrameDecoder, MessageType, createClient, createServer } from '../dist/index.js';
import RoomService from '../dist/test/test/thrift/gen-nodejs/RoomService.js';
import RoomService2 from '../dist/test/test/thrift/gen-nodejs/RoomService2.js';

/**
 * Wait for a specific point in an asynchronous handler.
 * @returns {{promise: Promise<void>, resolve: () => void}} A manually resolved signal.
 */
function signal() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * Start or restart the same server on a free port.
 * @param {import('node:test').TestContext} t Test lifecycle.
 * @param {import('node:net').Server} server Managed server.
 * @returns {Promise<number>} Assigned port.
 */
async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    if (server.listening) server.close();
  });
  return server.address().port;
}

test('coalesced requests respect per-socket handler and reply backpressure', { timeout: 5000 }, async (t) => {
  const first = signal();
  let calls = 0;
  let encoded = 0;
  const method = RoomService2.methods.b;
  const service = {
    ...RoomService2,
    methods: {
      b: {
        ...method,
        write(output, result) {
          encoded++;
          method.write(output, result);
          first.resolve();
        },
      },
    },
  };
  const server = createServer().route(service, {
    b() {
      calls++;
      return payload;
    },
  });
  const port = await listen(t, server);
  const accepted = once(server, 'connection');
  const peer = connect(port, '127.0.0.1');
  t.after(() => peer.destroy());
  const [socket] = await accepted;
  const payload = Buffer.alloc(socket.writableHighWaterMark + 1);
  // Cork to force write(false) on the first reply without relying on the OS TCP buffer size.
  socket.cork();
  const requests = Array.from({ length: 48 }, (_, seqid) => {
    const writer = new BinaryWriter();
    writer.writeMessageBegin('RoomService2:b', MessageType.Call, seqid);
    writer.writeFieldStop();
    return writer.frame();
  });
  const done = signal();
  const replies = [];
  const decoder = new FrameDecoder(payload.length + 1024, (frame) => {
    const { seqid, type } = new BinaryReader(frame).readMessageBegin();
    assert.equal(type, MessageType.Reply);
    replies.push(seqid);
    if (replies.length === requests.length) done.resolve();
  });
  peer.on('data', (chunk) => decoder.push(chunk));
  peer.write(Buffer.concat(requests));
  await first.promise;
  await setImmediate();
  assert.equal(socket.writableNeedDrain, true);
  assert.equal(socket.isPaused(), true);
  assert.ok(calls <= 16);
  assert.equal(encoded, 1);
  socket.uncork();
  await done.promise;
  assert.equal(calls, requests.length);
  assert.equal(encoded, requests.length);
  assert.deepEqual(new Set(replies), new Set(requests.keys()));
});

test('socket close releases handlers waiting for drain during shutdown', { timeout: 5000 }, async (t) => {
  const entered = signal();
  const server = createServer().route(RoomService2, {
    b(value) {
      entered.resolve();
      return value;
    },
  });
  const port = await listen(t, server);
  const accepted = once(server, 'connection');
  const client = createClient({ port, max_attempts: 0 });
  t.after(() => client.destroy());
  const [socket] = await accepted;
  socket.cork();
  const pending = assert.rejects(client.get(RoomService2).b(Buffer.alloc(socket.writableHighWaterMark + 1)));
  await entered.promise;
  await setImmediate();
  assert.equal(socket.writableNeedDrain, true);
  const closed = signal();
  server.close(closed.resolve);
  socket.destroy();
  await Promise.all([closed.promise, pending]);
});

test('relistening isolates the previous close callback and pending handlers', { timeout: 5000 }, async (t) => {
  const entered = [signal(), signal()];
  const release = [signal(), signal()];
  t.after(() => {
    for (const handler of release) handler.resolve();
  });
  const server = createServer().route(RoomService, {
    async update(id) {
      entered[id].resolve();
      await release[id].promise;
    },
    pppbool: (value) => value,
  });
  const disconnected = signal();
  server.once('connection', (socket) => socket.once('close', disconnected.resolve));
  const oldClient = createClient({ port: await listen(t, server), max_attempts: 0 });
  t.after(() => oldClient.destroy());
  await oldClient.get(RoomService).update('0');
  await entered[0].promise;
  await oldClient.end();
  await disconnected.promise;
  const closed = once(server, 'close');
  const drained = signal();
  let callbacks = 0;
  server.close(() => {
    callbacks++;
    drained.resolve();
  });
  await closed;
  const fresh = createClient({ port: await listen(t, server), max_attempts: 0 });
  t.after(() => fresh.destroy());
  const service = fresh.get(RoomService);
  await service.update('1');
  await entered[1].promise;
  assert.equal(callbacks, 0);
  release[0].resolve();
  await drained.promise;
  assert.equal(await service.pppbool(true), true);
  release[1].resolve();
  await new Promise((resolve) => server.close(resolve));
  assert.equal(callbacks, 1);
});

test(
  'immediate listen completes the old close callback after its final reply and socket',
  { timeout: 5000 },
  async (t) => {
    const entered = signal();
    const release = signal();
    t.after(release.resolve);
    const server = createServer().route(RoomService, {
      async pppbool(value) {
        if (value) {
          entered.resolve();
          await release.promise;
        }
        return value;
      },
    });
    const port = await listen(t, server);
    const accepted = once(server, 'connection');
    const old = createClient({ port, max_attempts: 0 });
    t.after(() => old.destroy());
    const [socket] = await accepted;
    const reply = old.get(RoomService).pppbool(true);
    await entered.promise;
    const closed = signal();
    const listeners = server.listenerCount('close');
    let callbacks = 0;
    server.close(() => {
      assert.equal(socket.closed, true);
      callbacks++;
      closed.resolve();
    });
    const fresh = createClient({ port: await listen(t, server), max_attempts: 0 });
    t.after(() => fresh.destroy());
    const service = fresh.get(RoomService);
    assert.equal(await service.pppbool(false), false);
    assert.equal(callbacks, 0);
    release.resolve();
    await closed.promise;
    assert.equal(await reply, true);
    assert.equal(server.listenerCount('close'), listeners);
    assert.equal(await service.pppbool(false), false);
    await new Promise((resolve) => server.close(resolve));
    assert.equal(callbacks, 1);
  },
);

test('a connection closed before RPC dispatch cannot join a later cycle', { timeout: 5000 }, async (t) => {
  const server = createServer();
  const port = await listen(t, server);
  const closed = signal();
  server.prependOnceListener('connection', () => server.close(closed.resolve));
  const accepted = once(server, 'connection');
  const peer = connect(port, '127.0.0.1');
  t.after(() => peer.destroy());
  const [socket] = await accepted;
  assert.equal(socket.destroyed, true);
  await closed.promise;
});

test('closing a new listener before its listening event preserves both callbacks', { timeout: 5000 }, async (t) => {
  const entered = signal();
  const release = signal();
  t.after(release.resolve);
  const server = createServer().route(RoomService, {
    async pppbool(value) {
      entered.resolve();
      await release.promise;
      return value;
    },
  });
  const port = await listen(t, server);
  const accepted = once(server, 'connection');
  const client = createClient({ port, max_attempts: 0 });
  t.after(() => client.destroy());
  const [socket] = await accepted;
  const reply = client.get(RoomService).pppbool(true);
  await entered.promise;
  const callbacks = [];
  const closed = Promise.all([once(server, 'close'), once(socket, 'close')]);
  server.close(() => callbacks.push(1));
  server.listen(0);
  server.close(() => callbacks.push(2));
  release.resolve();
  assert.equal(await reply, true);
  await closed;
  assert.deepEqual(
    callbacks.toSorted((a, b) => a - b),
    [1, 2],
  );
});

test('a pending TLS handshake cannot join a new listener while an old RPC drains', { timeout: 5000 }, async (t) => {
  const psk = randomBytes(32);
  const options = { maxVersion: 'TLSv1.2', ciphers: 'PSK-AES128-GCM-SHA256' };
  const tls = { ...options, rejectUnauthorized: false, pskCallback: () => ({ psk, identity: 'test' }) };
  const entered = signal();
  const release = signal();
  t.after(release.resolve);
  const server = createServer({ tls: { ...options, pskCallback: () => psk } }).route(RoomService, {
    async pppbool(value) {
      if (value) {
        entered.resolve();
        await release.promise;
      }
      return value;
    },
  });
  const port = await listen(t, server);
  const old = createClient({ port, tls });
  t.after(() => old.destroy());
  const reply = old.get(RoomService).pppbool(true);
  await entered.promise;

  // Connect to the old port but leave its TLS handshake outstanding.
  const accepted = once(server, 'connection');
  const peer = connect(port, '127.0.0.1');
  t.after(() => peer.destroy());
  await once(peer, 'connect');
  const [socket] = await accepted;
  const closed = signal();
  server.close(closed.resolve);
  const fresh = createClient({ port: await listen(t, server), tls });
  t.after(() => fresh.destroy());
  assert.equal(await fresh.get(RoomService).pppbool(false), false);
  const discardedBeforeDrain = socket.destroyed;
  release.resolve();
  assert.equal(await reply, true);
  await closed.promise;
  assert.equal(discardedBeforeDrain, true);
});

test('declared methods exclude implicit constructors and Object defaults but allow class methods', async (t) => {
  const service = {
    methods: { constructor: RoomService.methods.remove, toString: RoomService.methods.remove },
    Client: class {
      constructor(channel) {
        this.channel = channel;
      }

      /**
       * Send a call with empty arguments.
       * @param {string} method Declared RPC method.
       */
      async call(method) {
        await this.channel.call(
          method,
          (output) => output.writeFieldStop(),
          (input) => input.readFieldBegin(),
          false,
        );
      }
    },
  };
  /** No method implementations, only the implicit constructor and inherited Object methods. */
  class Empty {
    calls = [];
  }

  /** Inherited RPC methods must still receive their handler as this. */
  class Handler extends Empty {
    /** Explicit RPC method with the same name as a class constructor. */
    ['constructor']() {
      this.calls.push('constructor');
    }

    /**
     * Explicit override of Object's string conversion method.
     * @returns {string} Unused result.
     */
    toString() {
      this.calls.push('toString');
      return '';
    }
  }
  const handler = new Handler();
  const server = createServer()
    .route('object', service, {})
    .route('empty', service, new Empty())
    .route('custom', service, handler);
  const client = createClient({ port: await listen(t, server), max_attempts: 0 });
  t.after(() => client.destroy());
  for (const method of ['constructor', 'toString']) {
    for (const name of ['object', 'empty']) {
      await assert.rejects(client.get(name, service).call(method), {
        name: 'TApplicationException',
        message: `Unknown RPC method ${method}`,
      });
    }
    await client.get('custom', service).call(method);
  }
  assert.deepEqual(handler.calls, ['constructor', 'toString']);
});
