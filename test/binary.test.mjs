import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BinaryReader,
  BinaryWriter,
  FrameDecoder,
  MessageType,
  TApplicationException,
  TProtocolException,
  Type,
  createRecord,
  readRecord,
  writeRecord,
} from '../dist/index.js';

const hex = (bytes) => Buffer.from(bytes.replaceAll(' ', ''), 'hex');
const reader = (bytes) => new BinaryReader(hex(bytes));

test('binary protocol matches a versioned Thrift call and reads the unversioned header', () => {
  const payload = hex('80010001 00000005 7376633a78 ffffffff 0bffff 00000003 e4b8ad 020002 01 00');
  const writer = new BinaryWriter();
  writer.writeMessageBegin('svc:x', MessageType.Call, -1);
  writer.writeFieldBegin(Type.String, -1);
  writer.writeString('中');
  writer.writeFieldBegin(Type.Bool, 2);
  writer.writeBool(true);
  writer.writeFieldStop();
  assert.deepEqual(writer.finish(), payload);
  assert.deepEqual(writer.frame(), Buffer.concat([hex('00000020'), payload]));

  const header = { name: 'svc:x', type: MessageType.Call, seqid: -1 };
  const input = new BinaryReader(payload);
  assert.deepEqual(input.readMessageBegin(), header);
  assert.deepEqual(input.readFieldBegin(), { type: Type.String, id: -1 });
  assert.equal(input.readString(), '中');
  assert.deepEqual(input.readFieldBegin(), { type: Type.Bool, id: 2 });
  assert.equal(input.readBool(), true);
  assert.deepEqual(input.readFieldBegin(), { type: Type.Stop, id: 0 });
  input.assertEnd();
  assert.deepEqual(reader('00000005 7376633a78 01 ffffffff').readMessageBegin(), header);
});

test('signed integer limits, doubles and UUID use network byte order', () => {
  const payload = hex(
    '00 80 7f 8000 7fff 80000000 7fffffff 8000000000000000 7fffffffffffffff ' +
      'c004000000000000 8000000000000000 00112233445566778899aabbccddeeff',
  );
  const uuid = '00112233-4455-6677-8899-aabbccddeeff';
  const writer = new BinaryWriter();
  writer.writeBool(false);
  writer.writeByte(-128);
  writer.writeByte(127);
  writer.writeI16(-32768);
  writer.writeI16(32767);
  writer.writeI32(-2_147_483_648);
  writer.writeI32(2_147_483_647);
  writer.writeI64(-(2n ** 63n));
  writer.writeI64(2n ** 63n - 1n);
  writer.writeDouble(-2.5);
  writer.writeDouble(-0);
  writer.writeUuid(uuid.toUpperCase());
  assert.deepEqual(writer.finish(), payload);

  const input = new BinaryReader(payload);
  assert.equal(input.readBool(), false);
  assert.equal(input.readByte(), -128);
  assert.equal(input.readByte(), 127);
  assert.equal(input.readI16(), -32768);
  assert.equal(input.readI16(), 32767);
  assert.equal(input.readI32(), -2_147_483_648);
  assert.equal(input.readI32(), 2_147_483_647);
  assert.equal(input.readI64(), -(2n ** 63n));
  assert.equal(input.readI64(), 2n ** 63n - 1n);
  assert.equal(input.readDouble(), -2.5);
  assert.equal(input.readDouble(), -0);
  assert.equal(input.readUuid(), uuid);
  input.assertEnd();
});

test('binary respects Uint8Array offsets and empty values across writer growth', () => {
  const bytes = Uint8Array.of(99, 1, 2, 3, 99);
  const writer = new BinaryWriter();
  writer.writeBinary(bytes.subarray(1, 4));
  writer.writeBinary(Buffer.alloc(0));
  writer.writeString('');
  assert.deepEqual(writer.finish(), hex('00000003 010203 00000000 00000000'));
  bytes.fill(0);
  const large = Buffer.alloc(1024 * 1024, 0x99);
  writer.writeBinary(large);
  writer.writeString('🚀'.repeat(1024));
  const frame = writer.finish();
  const input = new BinaryReader(frame);
  const small = input.readBinary();
  assert.deepEqual(small, hex('010203'));
  assert.notEqual(small.buffer, frame.buffer);
  const empty = input.readBinary();
  assert.deepEqual(empty, Buffer.alloc(0));
  assert.equal(empty.buffer.byteLength, 0);
  assert.equal(input.readString(), '');
  const view = input.readBinary();
  assert.deepEqual(view, large);
  assert.equal(view.buffer, frame.buffer);
  assert.equal(input.readString(), '🚀'.repeat(1024));
  input.assertEnd();
});

test('a tiny binary field in a coalesced frame releases the underlying receive buffer', () => {
  const chunk = Buffer.alloc(1024 * 1024);
  const frame = chunk.subarray(16, 21);
  frame.set(hex('00000001 ff'));
  const value = new BinaryReader(frame).readBinary();
  assert.deepEqual(value, Buffer.of(255));
  assert.notEqual(value.buffer, chunk.buffer);
});

test('strings require valid UTF-8 and preserve literal BOM and replacement characters', () => {
  assert.equal(reader('00000006 efbbbf efbfbd').readString(), '\u{FEFF}\u{FFFD}');
  assert.throws(() => reader('00000001 c3 01 00000000').readMessageBegin(), TProtocolException);
  assert.throws(() => reader('00000002 c080').readString(), TProtocolException);
  const keys = reader('0b03 00000002 00000001 c3 01 00000003 efbfbd 02');
  assert.throws(() => readRecord(keys, Type.String, Type.Byte, (input) => input.readByte()), TProtocolException);
  assert.deepEqual(reader('00000001 c3').readBinary(), Buffer.of(0xc3));
});

test('UTF-8 lengths and consecutive fields survive exact fits and buffer growth', () => {
  for (const text of [
    '',
    'a'.repeat(248),
    '中'.repeat(82) + 'ab',
    '🚀'.repeat(62),
    '中'.repeat(83),
    '\u{D800}',
    '长'.repeat(22000),
  ]) {
    const writer = new BinaryWriter();
    writer.writeString(text);
    writer.writeString('end');
    const bytes = Buffer.from(text);
    const frame = writer.finish();
    assert.equal(frame.readInt32BE(), bytes.length);
    assert.deepEqual(frame.subarray(4, 4 + bytes.length), bytes);
    const input = new BinaryReader(frame);
    assert.equal(input.readString(), bytes.toString());
    assert.equal(input.readString(), 'end');
    input.assertEnd();
    if (bytes.length > 0) {
      frame[bytes.length + 3] = 0xff;
      assert.throws(() => new BinaryReader(frame).readString(), TProtocolException);
    }
  }
});

test('record factories snapshot values before conversion and preserve special keys', () => {
  const values = { ['__proto__']: 1, constructor: 2, toString: 3 };
  const result = createRecord(values, (value) => {
    values.toString = 4;
    return value + 1;
  });
  assert.deepEqual(result, { ['__proto__']: 2, constructor: 3, toString: 4 });
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
});

test('string-keyed maps accept plain records and reject other JS containers', () => {
  const output = new BinaryWriter();
  const write = (values) =>
    writeRecord(output, Type.String, Type.Byte, values, (writer, item) => writer.writeByte(item));
  for (const value of [null, undefined, 1, [], new Map(), new Set([1]), new Date(0), Uint8Array.of(1)]) {
    assert.throws(() => write(value), TProtocolException);
  }
  write({ key: 1 });
  write({ __proto__: null, key: 2 });
  assert.deepEqual(output.finish(), hex('0b03 00000001 00000003 6b6579 01 0b03 00000001 00000003 6b6579 02'));
});

test('application exceptions preserve message and type and skip unknown nested fields', () => {
  const writer = new BinaryWriter();
  writer.writeApplicationException(new TApplicationException('oops', 6));
  assert.deepEqual(writer.finish(), hex('0b0001 00000004 6f6f7073 080002 00000006 00'));
  // Field 3 is a map<byte, list<set<struct>>>. Its one struct contains an opaque binary.
  const input = reader(
    '0d0003 030f00000001 07 0e00000001 0c00000001 0b0001 00000001 ff 00 ' +
      '0b0001 00000004 6f6f7073 080002 00000006 00',
  );
  const error = input.readApplicationException();
  assert.ok(error instanceof TApplicationException);
  assert.equal(error.message, 'oops');
  assert.equal(error.type, 6);
  input.assertEnd();
});

test('invalid arguments cannot silently coerce or wrap', () => {
  const writer = new BinaryWriter();
  for (const write of [
    () => writer.writeBool(1),
    () => writer.writeByte(-129),
    () => writer.writeI16(32768),
    () => writer.writeI32(1.5),
    () => writer.writeI32(2_147_483_648),
    () => writer.writeI64(1),
    () => writer.writeI64(2n ** 63n),
    () => writer.writeI64(-(2n ** 63n) - 1n),
    () => writer.writeDouble('123'),
    () => writer.writeBinary(new Uint16Array(1)),
    () => writer.writeString(null),
    () => writer.writeUuid('00112233-4455-6677-8899-aabbccddeezz'),
    () => writer.writeFieldBegin(Type.Stop, 1),
    () => writer.writeFieldBegin(Type.I32, 0x8000),
    () => writer.writeListBegin(Type.String, -1),
    () => writer.writeMapBegin(Type.String, Type.I32, 0x8000_0000),
  ]) {
    assert.throws(write, TProtocolException);
  }
});

test('reader rejects invalid versions, types, lengths and trailing bytes', () => {
  for (const read of [
    () => reader('80020001 00000000 00000001').readMessageBegin(),
    () => reader('80010005 00000000 00000001').readMessageBegin(),
    () => reader('02').readBool(),
    () => reader('01 0001').readFieldBegin(),
    () => reader('ff').skip(127),
    () => reader('ffffffff').readString(),
    () => reader('7fffffff').readBinary(),
    () => reader('0800000000').readListBegin(Type.I16),
    () => reader('08ffffffff').readListBegin(Type.I32),
    () => reader('0a7fffffff').readListBegin(Type.I64),
    () => reader('0b0800000000').readMapBegin(Type.String, Type.Byte),
    () => reader('0b0800000001 00000000 0000').readMapBegin(Type.String, Type.I32),
    () => reader('0000000000').skip(Type.List),
    () => reader('00').assertEnd(),
  ]) {
    assert.throws(read, TProtocolException);
  }
  const payload = hex('80010003 00000001 78 00000001 0b0001 00000004 6f6f7073 080002 00000006 00');
  for (let i = 0; i < payload.length; i++) {
    const input = new BinaryReader(payload.subarray(0, i));
    assert.throws(() => {
      input.readMessageBegin();
      input.readApplicationException();
    }, TProtocolException);
  }
});

test('skipping and generated readers and writers share a 64-level depth budget', () => {
  const nested = '0c0001'.repeat(63) + '00'.repeat(64);
  const input = reader(nested);
  input.skip(Type.Struct);
  input.assertEnd();
  const deeper = reader(nested);
  deeper.enter();
  assert.throws(() => deeper.skip(Type.Struct), /depth/);
  const writer = new BinaryWriter();
  for (let i = 0; i < 64; i++) writer.enter();
  assert.throws(() => writer.enter(), /depth/);
  writer.leave();
  writer.enter();
});

test('frame decoder handles every split of adjacent frames, including partial headers', () => {
  const packet = hex('00000002 aabb 00000005 0102030405 00000001 cc');
  const expected = [hex('aabb'), hex('0102030405'), hex('cc')];
  for (let i = 0; i <= packet.length; i++) {
    const frames = [];
    const decoder = new FrameDecoder(5, (frame) => frames.push(frame));
    decoder.push(packet.subarray(0, i));
    decoder.push(packet.subarray(i));
    assert.deepEqual(frames, expected);
  }
  const bytes = Buffer.alloc(4096, 0x78);
  const frames = [];
  const decoder = new FrameDecoder(bytes.length, (frame) => frames.push(frame));
  for (const byte of Buffer.concat([hex('00001000'), bytes])) decoder.push(Buffer.of(byte));
  assert.deepEqual(frames, [bytes]);
});

test('fragmented frames with uneven lengths preserve the next header and payload', () => {
  for (const size of [257, 513, 65537, 1024 * 1024 + 7]) {
    const payload = Buffer.alloc(size);
    for (let i = 0; i < size; i++) payload[i] = i % 251;
    const data = Buffer.concat([Buffer.alloc(4), payload, hex('00000001 ff')]);
    data.writeInt32BE(size);
    const frames = [];
    const decoder = new FrameDecoder(size, (frame) => frames.push(frame));
    const step = size < 1024 ? 71 : 65536;
    for (let pos = 0; pos < data.length; pos += step) decoder.push(data.subarray(pos, pos + step));
    assert.deepEqual(frames, [payload, Buffer.of(255)]);
  }
});

test('frame decoder rejects invalid lengths on the fourth header byte and bounds partial frames', () => {
  for (const header of ['00000000', 'ffffffff', '00000006', '7fffffff']) {
    const decoder = new FrameDecoder(5, assert.fail);
    const bytes = hex(header);
    decoder.push(bytes.subarray(0, 3));
    assert.throws(() => decoder.push(bytes.subarray(3)), TProtocolException);
  }
  for (const length of [0, -1, 1.5, 0x8000_0000]) {
    assert.throws(() => new FrameDecoder(length, assert.fail), TProtocolException);
  }
  // A valid maximum-sized prefix with a partial body must not reserve 2 GiB.
  new FrameDecoder(0x7fff_ffff, assert.fail).push(hex('7fffffff 01'));
});
