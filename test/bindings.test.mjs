import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  BinaryReader,
  BinaryWriter,
  FrameDecoder,
  TProtocolException,
  Type,
  createClient,
  createServer,
  ownField,
} from '../dist/index.js';
import ObjectService from '../dist/test/dist/fixtures/ObjectService.js';
import Diagnostics from '../dist/test/dist/fixtures/Diagnostics.js';
import Names from '../dist/test/dist/fixtures/Names.js';
import { LIMITS, MINIMUM, Mode, ObjectNotFound, createRef } from '../dist/test/dist/fixtures/common_types.js';
import {
  BOUNDS,
  Fault,
  LogError,
  createBranch,
  createChain,
  createChildren,
  createEnvelope,
  createGCOptions,
  createJob,
  $createJobInput,
  createJobs,
  createLink,
  createNode,
  createOne,
  createOptions,
  createPartial,
  createRawData,
  createTicket,
  createTree,
  readGCOptions,
  readJobs,
  readLogError,
  readNamedError,
  readNode,
  readOne,
  readOptions,
  readTicket,
  readTree,
  readValue,
  writeGCOptions,
  writeJobs,
  writeLogError,
  writeNamedError,
  writeOne,
  writeOptions,
  writeTicket,
  writeTree,
  writeValue,
} from '../dist/test/dist/fixtures/sample_types.js';

test('factories normalize binary views, readonly containers and nested plain inputs', () => {
  const bytes = Uint8Array.of(99, 1, 2, 99).subarray(1, 3);
  const input = { value__ubjson: bytes, refs: [{ path: [] }] };
  const data = createRawData(input);
  assert.deepEqual(data, { value__ubjson: Buffer.of(1, 2), refs: [{ path: [], hash: '' }] });
  assert.deepEqual(input.refs, [{ path: [] }]);
  assert.throws(() => createRawData({ value__ubjson: bytes, refs: [{}] }), /Required field path/);
  assert.deepEqual(createJob({ id: 'job' }), { id: 'job' });
  assert.deepEqual($createJobInput(), { name: '' });
  const tree = createTree({ children: { ['__proto__']: [{ index: new Map([[1n, { bytes }]]) }] } });
  assert.deepEqual(
    Object.getOwnPropertyDescriptor(tree.children, '__proto__').value[0].index.get(1n).bytes,
    Buffer.of(1, 2),
  );
  assert.deepEqual(createPartial({ data: { part: new Set([bytes]) } }).data.part, new Set([Buffer.of(1, 2)]));
  assert.throws(() => createPartial({ data: new Set() }), TProtocolException);
});

test('escaped codec names are referenced consistently alongside IDL constants', () => {
  const output = new BinaryWriter();
  const jobs = createJobs({ jobs: [{ id: 'first' }] });
  writeJobs(output, jobs);
  assert.deepEqual(readJobs(new BinaryReader(output.finish())), { input: { name: '' }, jobs: [{ id: 'first' }] });
});

test('a service can expose an RPC method named constructor', { timeout: 5000 }, async (t) => {
  let received;
  const server = createServer().route('object', Names, {
    constructor(bytes) {
      received = bytes;
    },
  });
  const service = await connect(t, server, Names);
  await service.constructor(Uint8Array.of(7));
  assert.deepEqual(received, Buffer.of(7));
});

test('factories and writers read inherited options once without masking getter failures', () => {
  /** Policy supplied by the caller. */
  class Policy {
    reads = 0;
    /** @returns {number} Configured retention in days. */
    get maxTtl() {
      this.reads++;
      return 365;
    }
  }
  const policy = new Policy();
  assert.equal(createGCOptions(policy).maxTtl, 365);
  assert.equal(policy.reads, 1);
  const output = new BinaryWriter();
  writeGCOptions(output, policy);
  assert.equal(readGCOptions(new BinaryReader(output.finish())).maxTtl, 365);
  assert.equal(policy.reads, 2);
  // Previously generated bindings call ownField without a specialized reader.
  assert.equal(ownField(policy, 'maxTtl'), 365);
  assert.equal(policy.reads, 3);
  assert.equal(createGCOptions(Object.create({ dryRun: false })).dryRun, false);
  assert.throws(() => createGCOptions({ maxTtl: () => 365 }), TProtocolException);

  const failure = new Error('invalid policy');
  const broken = Object.create({
    get maxTtl() {
      throw failure;
    },
  });
  assert.throws(
    () => createGCOptions(broken),
    (error) => error === failure,
  );
  assert.throws(
    () => writeGCOptions(new BinaryWriter(), broken),
    (error) => error === failure,
  );
});

test('built-in defaults added after generation are never evaluated as input getters', () => {
  const key = 'maxTtl';
  assert.ok(!Object.hasOwn(Object.prototype, key));
  Object.defineProperty(Object.prototype, key, {
    configurable: true,
    get() {
      throw new Error('Unexpected read of Object.prototype.maxTtl');
    },
  });
  try {
    assert.equal(ownField({}, key), undefined);
    assert.equal(createGCOptions({}).maxTtl, 180);
    assert.equal(createGCOptions({ maxTtl: 365 }).maxTtl, 365);
    const output = new BinaryWriter();
    writeGCOptions(output, {});
    assert.deepEqual(output.finish(), Buffer.of(Type.Stop));
  } finally {
    delete Object.prototype[key];
  }
});

test('nested required fields from class getters reach the RPC handler', { timeout: 5000 }, async (t) => {
  const expected = { path: ['child'], hash: 'hash' };
  /** Reference supplied through prototype accessors. */
  class Ref {
    /** @returns {string[]} Path of the child. */
    get path() {
      return expected.path;
    }
    /** @returns {string} Hash of the child. */
    get hash() {
      return expected.hash;
    }
  }
  const ref = new Ref();
  assert.deepEqual(createRef(ref), expected);
  const server = createServer().route('object', ObjectService, {
    put(value) {
      assert.deepEqual(value.refs, [expected]);
      return 'stored';
    },
  });
  const service = await connect(t, server, ObjectService);
  assert.equal(await service.put({ value__ubjson: Buffer.alloc(0), refs: [ref] }), 'stored');
});

test('wire presence ignores built-in defaults and preserves explicitly supplied special names', () => {
  const missing = /Required field toString/;
  assert.throws(() => readTicket(new BinaryReader(Buffer.of(Type.Stop))), missing);
  assert.throws(() => writeTicket(new BinaryWriter(), {}), missing);
  assert.throws(() => createTicket(Object.create({ toString: 'inherited' })), missing);
  const special = Object.create({
    get toString() {
      return 'ticket';
    },
  });
  assert.equal(createTicket(special).toString, 'ticket');
  for (const ticket of [{ toString: '' }, { toString: 'ok', ['__proto__']: 'data', constructor: 'value' }]) {
    const output = new BinaryWriter();
    writeTicket(output, ticket);
    const value = readTicket(new BinaryReader(output.finish()));
    assert.equal(Object.getPrototypeOf(value), Object.prototype);
    assert.equal(value.toString, ticket.toString);
    assert.equal(value.constructor, Object.getOwnPropertyDescriptor(ticket, 'constructor')?.value);
    assert.equal(
      Object.getOwnPropertyDescriptor(value, '__proto__').value,
      Object.getOwnPropertyDescriptor(ticket, '__proto__')?.value,
    );
  }
});

test('Error properties do not materialize omitted wire fields when exceptions are forwarded', () => {
  const empty = Buffer.of(Type.Stop);
  const output = new BinaryWriter();
  writeLogError(output, readLogError(new BinaryReader(empty)));
  writeNamedError(output, readNamedError(new BinaryReader(empty)));
  assert.deepEqual(output.finish(), Buffer.of(Type.Stop, Type.Stop));
  for (const message of ['', 'LogError', 'explicit']) {
    const writer = new BinaryWriter();
    writeLogError(writer, new LogError(message));
    const decoded = readLogError(new BinaryReader(writer.finish()));
    assert.ok(decoded instanceof LogError);
    assert.ok(Object.hasOwn(decoded, 'message'));
    assert.equal(decoded.message, message);
  }
});

test('foreign built-in prototypes do not supply IDL fields', () => {
  const error = runInNewContext('new Error()');
  for (const key of ['name', 'message', '__proto__', 'constructor']) {
    assert.equal(ownField(error, key), undefined);
  }
});

test('declared exceptions preserve a required stack through a service call', { timeout: 5000 }, async (t) => {
  assert.throws(() => new Fault({}), /Required field stack/);
  const server = createServer().route('object', Diagnostics, {
    run() {
      throw new Fault({ stack: 'remote stack' });
    },
  });
  const service = await connect(t, server, Diagnostics);
  await assert.rejects(service.run(Mode.FAST), (error) => {
    assert.ok(error instanceof Fault);
    assert.equal(error.stack, 'remote stack');
    return true;
  });
});

test('implicit struct defaults stop at cycles through explicit defaults', () => {
  const node = { link: undefined };
  assert.deepEqual(createNode(), node);
  assert.deepEqual(readNode(new BinaryReader(Buffer.of(Type.Stop))), node);
  assert.deepEqual(createLink(), { target: node });
  assert.deepEqual(createEnvelope(), { link: { target: node } });
  assert.deepEqual(createNode({ link: {} }), { link: { target: node } });
  assert.equal(createBranch().children, undefined);
  assert.deepEqual(createChildren().groups, { root: [{ children: undefined }] });
});

test('implicit enums default to zero while declared defaults keep their value', () => {
  const options = { mode: 0, configured: Mode.FAST };
  assert.deepEqual(createOptions(), options);
  assert.deepEqual(readOptions(new BinaryReader(Buffer.of(Type.Stop))), options);
  assert.deepEqual(Diagnostics.methods.run.read(new BinaryReader(Buffer.of(Type.Stop))), [0]);
  const output = new BinaryWriter();
  writeOptions(output, options);
  assert.deepEqual(readOptions(new BinaryReader(output.finish())), options);
});

test('union defaults never select a second field and duplicate tags fail on read', () => {
  const output = new BinaryWriter();
  const selected = createOne({ second: 'sent' });
  assert.deepEqual(selected, { second: 'sent' });
  writeOne(output, selected);
  const value = readOne(new BinaryReader(output.finish()));
  assert.deepEqual(value, selected);
  const forwarded = new BinaryWriter();
  writeOne(forwarded, value);
  assert.deepEqual(forwarded.finish(), output.finish());
  const repeated = new BinaryWriter();
  for (const text of ['', 'again']) {
    repeated.writeFieldBegin(Type.String, 1);
    repeated.writeString(text);
  }
  repeated.writeFieldStop();
  assert.throws(() => readOne(new BinaryReader(repeated.finish())), /Repeated field in One/);
});

/**
 * Connect to the generated service using the production multiplexed name.
 * @template T
 * @param {import('node:test').TestContext} t Test lifecycle.
 * @param {import('../dist/index.js').ThriftServer} server RPC server on loopback.
 * @param {import('../dist/index.js').ServiceModule<T>} module Generated service.
 * @returns {Promise<import('../dist/index.js').Client<T>>} Generated client.
 */
async function connect(t, server, module) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const client = createClient({ port: server.address().port, max_attempts: 0 });
  t.after(() => client.destroy());
  return client.get('object', module);
}

test('25 rejected puts send no frames and leave a valid call in flight', { timeout: 5000 }, async (t) => {
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => release('done'));
  const writes = [];
  const frames = [];
  const server = createServer().route('object', ObjectService, {
    stats: () => pending,
    ping: () => 'ready',
    put(value) {
      writes.push(value);
      return 'stored';
    },
  });
  server.on('connection', (socket) => {
    const decoder = new FrameDecoder(2 * 1024 * 1024, (frame) =>
      frames.push(new BinaryReader(frame).readMessageBegin().name),
    );
    socket.on('data', (chunk) => decoder.push(chunk));
  });
  const service = await connect(t, server, ObjectService);
  const stats = service.stats();
  // The inherited method's reply confirms the server has received the preceding request.
  assert.equal(await service.ping(), 'ready');
  await assert.rejects(service.put({ refs: [] }), {
    name: 'TProtocolException',
    message: /Required field value__ubjson/,
  });
  const hash = 'A'.repeat(64);
  for (let i = 0; i < 25; i++) {
    await assert.rejects(service.put({ value__ubjson: Buffer.alloc(1024 * 1024), refs: [{ hash }] }), {
      name: 'TProtocolException',
      message: /Required field path/,
    });
  }
  // A successful write provides an ordering barrier for the frame counter.
  assert.equal(await service.put({ value__ubjson: Buffer.alloc(0), refs: [{ path: [] }] }), 'stored');
  assert.deepEqual(frames, ['object:stats', 'object:ping', 'object:put']);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].value__ubjson, Buffer.alloc(0));
  assert.deepEqual(writes[0].refs[0].path, []);
  release('done');
  assert.equal(await stats, 'done');
});

/**
 * Write a RawData struct independently of the generated writer to exercise invalid wire data.
 * @param {BinaryWriter} output Destination writer.
 * @param {string} omitted Field to leave out, or "none" for a complete struct.
 */
function rawData(output, omitted) {
  if (omitted !== 'value__ubjson') {
    output.writeFieldBegin(Type.String, 1);
    output.writeBinary(Buffer.alloc(0));
  }
  if (omitted !== 'refs') {
    output.writeFieldBegin(Type.List, 2);
    output.writeListBegin(Type.Struct, 1);
    if (omitted !== 'path') {
      output.writeFieldBegin(Type.List, 1);
      output.writeListBegin(Type.String, 0);
    }
    output.writeFieldStop();
  }
  output.writeFieldStop();
}

test(
  'request and response decoders check required fields while preserving empty values',
  { timeout: 5000 },
  async (t) => {
    const get = {
      ...ObjectService.methods.get,
      write(output, omitted) {
        output.writeFieldBegin(Type.Map, 0);
        output.writeMapBegin(Type.String, Type.Struct, 1);
        output.writeString('item');
        rawData(output, omitted);
        output.writeFieldStop();
      },
    };
    const module = { ...ObjectService, methods: { ...ObjectService.methods, get } };
    const server = createServer().route('object', module, {
      get: ([omitted]) => omitted,
      put() {
        throw new ObjectNotFound({ hash: 'missing' });
      },
    });
    const service = await connect(t, server, ObjectService);
    for (const field of ['value__ubjson', 'path']) {
      const output = new BinaryWriter();
      output.writeFieldBegin(Type.Struct, 1);
      rawData(output, field);
      output.writeFieldStop();
      const expected = { name: 'TProtocolException', message: new RegExp(`Required field ${field}`) };
      assert.throws(() => ObjectService.methods.put.read(new BinaryReader(output.finish())), expected);
      await assert.rejects(service.get([field]), expected);
    }
    const { item } = await service.get(['none']);
    assert.deepEqual(item.value__ubjson, Buffer.alloc(0));
    assert.deepEqual(item.refs[0].path, []);
    assert.deepEqual((await service.get(['refs'])).item.value__ubjson, Buffer.alloc(0));
    await assert.rejects(service.put({ value__ubjson: Buffer.alloc(0) }), (error) => {
      assert.ok(error instanceof ObjectNotFound);
      assert.equal(error.hash, 'missing');
      return true;
    });
  },
);

test('defaults are fresh and explicit zero, false and empty lists survive serialization', () => {
  assert.deepEqual(BOUNDS, { size: 2n ** 63n - 1n, enabled: true, offsets: [0n, -5n] });
  assert.equal(createChain().next, undefined);
  const absent = new BinaryWriter();
  writeGCOptions(absent, {});
  assert.deepEqual(absent.finish(), Buffer.of(Type.Stop));
  assert.equal(MINIMUM, -(2n ** 63n));
  assert.equal(LIMITS.max[0], 2n ** 63n - 1n);
  const defaults = readGCOptions(new BinaryReader(Buffer.of(Type.Stop)));
  assert.deepEqual(defaults, {
    maxTtl: 180,
    count: LIMITS.max[0],
    dryRun: true,
    mode: Mode.SLOW,
    tags: ['test'],
  });
  defaults.tags.push('local');
  assert.deepEqual(createGCOptions().tags, ['test']);
  const options = { maxTtl: 0, count: 0n, dryRun: false, mode: Mode.FAST, tags: [] };
  const output = new BinaryWriter();
  writeGCOptions(output, options);
  const input = new BinaryReader(output.finish());
  assert.deepEqual(readGCOptions(input), options);
  input.assertEnd();
});

test('set decoding consumes duplicates and preserves insertion order and the next field', () => {
  const writer = new BinaryWriter();
  writer.writeFieldBegin(Type.Set, 2);
  writer.writeListBegin(Type.I32, 4);
  for (const value of [3, 2, 3, 1]) writer.writeI32(value);
  const key = '00112233-4455-6677-8899-aabbccddeeff';
  writer.writeFieldBegin(Type.Uuid, 4);
  writer.writeUuid(key);
  writer.writeFieldStop();
  const input = new BinaryReader(writer.finish());
  const tree = readTree(input);
  assert.deepEqual([...tree.ids], [3, 2, 1]);
  assert.equal(tree.key, key);
  input.assertEnd();
});

test('nested tree codecs preserve record keys, sets, bigint maps, UUID and union values', () => {
  const key = '12345678-1234-4321-8765-123456789abc';
  const payload = Uint8Array.of(99, 1, 2, 3, 99).subarray(1, 4);
  const output = new BinaryWriter();
  writeTree(output, {
    children: { ['__proto__']: [{ key }], constructor: [] },
    ids: new Set([-1, 0, 1]),
    index: new Map([
      [MINIMUM, { bytes: payload }],
      [LIMITS.max[0], { text: '' }],
    ]),
  });
  const input = new BinaryReader(output.finish());
  const tree = readTree(input);
  input.assertEnd();
  assert.equal(Object.getPrototypeOf(tree.children), Object.prototype);
  assert.ok(Object.hasOwn(tree.children, '__proto__'));
  assert.equal(Object.getOwnPropertyDescriptor(tree.children, '__proto__').value[0].key, key);
  assert.deepEqual(tree.children.constructor, []);
  assert.deepEqual(tree.ids, new Set([-1, 0, 1]));
  assert.deepEqual(tree.index.get(MINIMUM).bytes, Buffer.from([1, 2, 3]));
  assert.equal(tree.index.get(LIMITS.max[0]).text, '');
  assert.throws(() => writeValue(new BinaryWriter(), { text: '', bytes: payload }), TProtocolException);
  assert.throws(() => readValue(new BinaryReader(Buffer.of(Type.Stop))), TProtocolException);
});
