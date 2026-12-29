import { isUtf8 } from 'node:buffer';
import { isUint8Array } from 'node:util/types';

/** Thrift Binary Protocol 的字段类型。string 和 binary 共用编号 11。 */
export enum Type {
    Stop = 0,
    Bool = 2,
    Byte = 3,
    Double = 4,
    I16 = 6,
    I32 = 8,
    I64 = 10,
    String = 11,
    Struct = 12,
    Map = 13,
    Set = 14,
    List = 15,
    Uuid = 16,
}

/** Thrift 消息类型。 */
export enum MessageType {
    Call = 1,
    Reply = 2,
    Exception = 3,
    Oneway = 4,
}

/** 本地序列化、解码或分帧失败。 */
// eslint-disable-next-line unicorn/custom-error-definition -- 保留 Thrift 异常名称
export class TProtocolException extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'TProtocolException';
    }
}

/** 通过 EXCEPTION 消息传输的应用异常。 */
// eslint-disable-next-line unicorn/custom-error-definition -- 保留 Thrift 异常名称
export class TApplicationException extends Error {
    /** Thrift TApplicationExceptionType，0 表示 UNKNOWN。 */
    readonly type: number;

    constructor(message: string, type = 0) {
        super(message);
        this.name = 'TApplicationException';
        this.type = type;
    }
}

const VERSION_1 = -0x7fff_0000; // 0x80010000 as signed i32
const MAX_LENGTH = 0x7fff_ffff;
const HEADER = 4;

/** 写入前拒绝非整数或超出 wire 类型范围的值。 */
function checkInteger(value: number, min: number, max: number, name: string): void {
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new TProtocolException(`Invalid ${name}, expected an integer in [${min}, ${max}]`);
    }
}

/** 校验接收帧长度上限。 */
export function validateMaxLength(maxLength: number): void {
    checkInteger(maxLength, 1, MAX_LENGTH, 'maximum frame length');
}

/** 每个元素至少需要的字节数。读取容器时先检查下界，避免按伪造的元素数分配内存。 */
function minimumSize(type: Type): number {
    switch (type) {
        case Type.Bool:
        case Type.Byte:
        case Type.Struct:
            return 1;
        case Type.I16:
            return 2;
        case Type.I32:
        case Type.String:
            return 4;
        case Type.Set:
        case Type.List:
            return 5;
        case Type.Map:
            return 6;
        case Type.I64:
        case Type.Double:
            return 8;
        case Type.Uuid:
            return 16;
        case Type.Stop:
        default:
            throw new TProtocolException(`Invalid Thrift type ${type}`);
    }
}

/** 生成代码和未知字段解码共用嵌套深度限制。 */
class Nesting {
    #depth = 0;

    /** 进入结构体或容器。 */
    enter(): void {
        if (this.#depth >= 64) throw new TProtocolException('Maximum nesting depth exceeded');
        this.#depth++;
    }

    /** 离开结构体或容器。 */
    leave(): void {
        if (this.#depth === 0) throw new TProtocolException('Unbalanced nesting');
        this.#depth--;
    }
}

/** 一条消息使用一个 writer，预留帧头以便直接交给 socket。 */
export class BinaryWriter extends Nesting {
    #data = Buffer.allocUnsafe(256);
    #offset = HEADER;

    /** 预留连续写入空间，返回起始偏移。 */
    #reserve(size: number): number {
        const offset = this.#offset;
        const end = offset + size;
        if (end > this.#data.length) {
            if (end > MAX_LENGTH + HEADER) throw new TProtocolException('Message too large');
            // 大块 binary 后通常还有字段或 STOP，留出余量避免刚复制完就再次扩容。
            const capacity = Math.min(MAX_LENGTH + HEADER, Math.max(end + 256, this.#data.length * 2));
            const data = Buffer.allocUnsafe(capacity);
            this.#data.copy(data, HEADER, HEADER, offset);
            this.#data = data;
        }
        this.#offset = end;
        return offset;
    }

    /** 写入带版本的消息头。 */
    writeMessageBegin(name: string, type: MessageType, seqid: number): void {
        checkInteger(type, MessageType.Call, MessageType.Oneway, 'message type');
        this.writeI32(VERSION_1 + type);
        this.writeString(name);
        this.writeI32(seqid);
    }

    /** 写入标准异常结构体，包括消息和错误码。 */
    writeApplicationException(error: TApplicationException): void {
        this.enter();
        this.writeFieldBegin(Type.String, 1);
        this.writeString(error.message);
        this.writeFieldBegin(Type.I32, 2);
        this.writeI32(error.type);
        this.writeFieldStop();
        this.leave();
    }

    /** 写入字段类型和有符号字段编号。 */
    writeFieldBegin(type: Type, id: number): void {
        minimumSize(type);
        checkInteger(id, -0x8000, 0x7fff, 'i16');
        const pos = this.#reserve(3);
        this.#data[pos] = type;
        this.#data.writeInt16BE(id, pos + 1);
    }

    /** 结束结构体的字段序列。 */
    writeFieldStop(): void {
        this.writeByte(Type.Stop);
    }

    /** 写入 list 或 set 的元素类型与数量。 */
    writeListBegin(type: Type, size: number): void {
        minimumSize(type);
        checkInteger(size, 0, MAX_LENGTH, 'list size');
        const pos = this.#reserve(5);
        this.#data[pos] = type;
        this.#data.writeInt32BE(size, pos + 1);
    }

    /** 写入 map 的键类型、值类型与键值对数量。 */
    writeMapBegin(key: Type, value: Type, size: number): void {
        minimumSize(key);
        minimumSize(value);
        checkInteger(size, 0, MAX_LENGTH, 'map size');
        const pos = this.#reserve(6);
        this.#data[pos] = key;
        this.#data[pos + 1] = value;
        this.#data.writeInt32BE(size, pos + 2);
    }

    /** 写入单字节 0 或 1。 */
    writeBool(value: boolean): void {
        if (typeof value !== 'boolean') throw new TProtocolException('Expected bool');
        this.writeByte(value ? 1 : 0);
    }

    /** 写入有符号 byte。 */
    writeByte(value: number): void {
        checkInteger(value, -128, 127, 'byte');
        const pos = this.#reserve(1);
        this.#data.writeInt8(value, pos);
    }

    /** 写入大端 i16。 */
    writeI16(value: number): void {
        checkInteger(value, -0x8000, 0x7fff, 'i16');
        const pos = this.#reserve(2);
        this.#data.writeInt16BE(value, pos);
    }

    /** 写入大端 i32。 */
    writeI32(value: number): void {
        checkInteger(value, -0x8000_0000, MAX_LENGTH, 'i32');
        const pos = this.#reserve(4);
        this.#data.writeInt32BE(value, pos);
    }

    /** 写入大端 i64，要求 bigint 以保持精度。 */
    writeI64(value: bigint): void {
        if (typeof value !== 'bigint' || value < -0x8000_0000_0000_0000n || value > 0x7fff_ffff_ffff_ffffn) {
            throw new TProtocolException('Expected a signed i64 bigint');
        }
        const pos = this.#reserve(8);
        this.#data.writeBigInt64BE(value, pos);
    }

    /** 写入 IEEE 754 双精度值。 */
    writeDouble(value: number): void {
        if (typeof value !== 'number') throw new TProtocolException('Expected double');
        const pos = this.#reserve(8);
        this.#data.writeDoubleBE(value, pos);
    }

    /** 按 UTF-8 字节数写入字符串。 */
    writeString(value: string): void {
        if (typeof value !== 'string') throw new TProtocolException('Expected string');
        // 每个 UTF-16 码元最多写入三个字节。空间足够时直接编码，省去预先扫描。
        const pos = this.#offset;
        if (pos + 4 + value.length * 3 > this.#data.length) this.#reserve(4 + Buffer.byteLength(value));
        const size = this.#data.write(value, pos + 4, 'utf8');
        this.#data.writeInt32BE(size, pos);
        this.#offset = pos + 4 + size;
    }

    /** 复制二进制视图覆盖的字节。 */
    writeBinary(value: Uint8Array): void {
        if (!isUint8Array(value)) throw new TProtocolException('Expected Uint8Array');
        const size = value.byteLength;
        checkInteger(size, 0, MAX_LENGTH, 'binary size');
        const pos = this.#reserve(4 + size);
        this.#data.writeInt32BE(size, pos);
        this.#data.set(value, pos + 4);
    }

    /** 将带连字符的 UUID 写成 16 字节。 */
    writeUuid(value: string): void {
        if (typeof value !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)) {
            throw new TProtocolException('Invalid UUID');
        }
        const pos = this.#reserve(16);
        this.#data.write(value.replaceAll('-', ''), pos, 16, 'hex');
    }

    /** 返回不含帧头的消息。 */
    finish(): Buffer {
        return this.#data.subarray(HEADER, this.#offset);
    }

    /** 返回包含四字节大端长度的完整帧。 */
    frame(): Buffer {
        if (this.#offset === HEADER) throw new TProtocolException('Empty frame');
        this.#data.writeInt32BE(this.#offset - HEADER, 0);
        return this.#data.subarray(0, this.#offset);
    }
}

/** 读取一条完整的 Thrift 消息，所有长度检查都受当前帧边界约束。 */
export class BinaryReader extends Nesting {
    readonly #data: Buffer;
    #offset = 0;

    constructor(data: Buffer) {
        super();
        this.#data = data;
    }

    /** 检查剩余字节并返回读取起点。 */
    #take(size: number): number {
        if (size < 0) throw new TProtocolException('Negative length');
        const offset = this.#offset;
        if (offset + size > this.#data.length) throw new TProtocolException('Truncated message');
        this.#offset += size;
        return offset;
    }

    /** 检查容器元素数量是否与帧长度相容。 */
    #count(width: number): number {
        const size = this.readI32();
        if (size < 0 || size * width > this.#data.length - this.#offset) {
            throw new TProtocolException(`Invalid container size ${size}`);
        }
        return size;
    }

    /** 读取消息头，兼容无版本号的旧格式。 */
    readMessageBegin(): { name: string; type: MessageType; seqid: number } {
        const header = this.readI32();
        if (header < 0) {
            const type = header - VERSION_1;
            checkInteger(type, MessageType.Call, MessageType.Oneway, 'message version or type');
            return { name: this.readString(), type, seqid: this.readI32() };
        }
        const name = this.#string(header);
        const type = this.readByte();
        checkInteger(type, MessageType.Call, MessageType.Oneway, 'message type');
        return { name, type, seqid: this.readI32() };
    }

    /** 读取标准应用异常，忽略未识别的字段。 */
    readApplicationException(): TApplicationException {
        this.enter();
        let message = '';
        let code = 0;
        for (;;) {
            const { type, id } = this.readFieldBegin();
            if (type === Type.Stop) break;
            if (id === 1 && type === Type.String) message = this.readString();
            else if (id === 2 && type === Type.I32) code = this.readI32();
            else this.skip(type);
        }
        this.leave();
        return new TApplicationException(message, code);
    }

    /** STOP 字节没有后续编号，此时返回 id 0。 */
    readFieldBegin(): { type: Type; id: number } {
        const type: Type = this.readByte();
        if (type === Type.Stop) return { type, id: 0 };
        minimumSize(type);
        return { type, id: this.readI16() };
    }

    /** 校验 list 或 set 的元素类型并返回数量。 */
    readListBegin(expected: Type): number {
        const type: Type = this.readByte();
        if (type !== expected) throw new TProtocolException(`Unexpected list element type ${type}`);
        return this.#count(minimumSize(type));
    }

    /** 校验 map 的键值类型并返回键值对数量。 */
    readMapBegin(key: Type, value: Type): number {
        const k: Type = this.readByte();
        const v: Type = this.readByte();
        if (k !== key || v !== value) throw new TProtocolException(`Unexpected map types ${k}, ${v}`);
        return this.#count(minimumSize(k) + minimumSize(v));
    }

    /** 读取单字节布尔值。 */
    readBool(): boolean {
        const value = this.readByte();
        if (value !== 0 && value !== 1) throw new TProtocolException('Invalid bool');
        return value === 1;
    }

    /** 读取有符号 byte。 */
    readByte(): number {
        return this.#data.readInt8(this.#take(1));
    }

    /** 读取大端 i16。 */
    readI16(): number {
        return this.#data.readInt16BE(this.#take(2));
    }

    /** 读取大端 i32。 */
    readI32(): number {
        return this.#data.readInt32BE(this.#take(4));
    }

    /** 读取大端 i64。 */
    readI64(): bigint {
        return this.#data.readBigInt64BE(this.#take(8));
    }

    /** 读取 IEEE 754 双精度值。 */
    readDouble(): number {
        return this.#data.readDoubleBE(this.#take(8));
    }

    /** 解码给定字节数的 UTF-8。 */
    #string(size: number): string {
        const pos = this.#take(size);
        // 短串只在遇到替换字符时区分合法 U+FFFD 与解码错误。大串先校验，避免为无效输入分配大字符串。
        let value: string | undefined;
        if (size <= 64 * 1024) {
            value = this.#data.toString('utf8', pos, pos + size);
            if (!value.includes('\u{FFFD}')) return value;
        }
        const bytes = this.#data.subarray(pos, pos + size);
        if (!isUtf8(bytes)) throw new TProtocolException('Invalid UTF-8 string');
        return value ?? bytes.toString('utf8');
    }

    /** 读取带长度前缀的字符串。 */
    readString(): string {
        return this.#string(this.readI32());
    }

    /** 大字段直接返回视图，避免小字段被长期保存时连带保留整块大缓冲区。 */
    readBinary(): Buffer {
        const size = this.readI32();
        const pos = this.#take(size);
        if (size === 0) return Buffer.alloc(0);
        const bytes = this.#data.subarray(pos, pos + size);
        // 按多帧共享的底层内存判断。小缓冲区可能来自同一个 Buffer 池，池内复制无法释放内存。
        return bytes.buffer.byteLength > Math.max(128 * 1024, size * 8) ? Buffer.from(bytes) : bytes;
    }

    /** 将 UUID 转为小写、带连字符的标准表示。 */
    readUuid(): string {
        const pos = this.#take(16);
        const hex = this.#data.toString('hex', pos, pos + 16);
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }

    /** 跳过未知字段。遇到 string 时不解码，兼容任意二进制内容。 */
    skip(type: Type): void {
        switch (type) {
            case Type.String:
                this.#take(this.readI32());
                return;
            case Type.Struct: {
                this.enter();
                for (;;) {
                    const field = this.readFieldBegin();
                    if (field.type === Type.Stop) break;
                    this.skip(field.type);
                }
                this.leave();
                return;
            }
            case Type.Map: {
                this.enter();
                const key = this.readByte();
                const value = this.readByte();
                const size = this.#count(minimumSize(key) + minimumSize(value));
                for (let i = 0; i < size; i++) {
                    this.skip(key);
                    this.skip(value);
                }
                this.leave();
                return;
            }
            case Type.Set:
            case Type.List: {
                this.enter();
                const element = this.readByte();
                const width = minimumSize(element);
                const size = this.#count(width);
                if (element < Type.String || element === Type.Uuid) this.#take(width * size);
                else for (let i = 0; i < size; i++) this.skip(element);
                this.leave();
                return;
            }
            case Type.Bool:
            case Type.Byte:
            case Type.Double:
            case Type.I16:
            case Type.I32:
            case Type.I64:
            case Type.Uuid:
                this.#take(minimumSize(type));
                return;
            case Type.Stop:
            default:
                throw new TProtocolException(`Invalid Thrift type ${type}`);
        }
    }

    /** 确认当前帧已读完。 */
    assertEnd(): void {
        if (this.#offset !== this.#data.length) throw new TProtocolException('Trailing bytes after message');
    }
}

/** 每个套接字独享一个解帧器。完整帧直接切片，残帧只按已收到的数据量扩容。 */
export class FrameDecoder {
    readonly #maxLength: number;
    readonly #onFrame: (frame: Buffer) => void;
    readonly #header = Buffer.allocUnsafe(HEADER);
    #size = 0;
    #filled = 0;
    #partial?: Buffer;

    constructor(maxLength: number, onFrame: (frame: Buffer) => void) {
        validateMaxLength(maxLength);
        this.#maxLength = maxLength;
        this.#onFrame = onFrame;
    }

    /** 传入 TCP 数据块，按顺序同步派发完整帧。 */
    push(chunk: Buffer): void {
        let pos = 0;
        while (pos < chunk.length) {
            if (this.#size === 0) {
                if (this.#filled === 0 && chunk.length - pos >= HEADER) {
                    this.#size = chunk.readInt32BE(pos);
                    pos += HEADER;
                } else {
                    const n = chunk.copy(this.#header, this.#filled, pos);
                    this.#filled += n;
                    if (this.#filled < HEADER) return;
                    pos += n;
                    this.#filled = 0;
                    this.#size = this.#header.readInt32BE();
                }
                if (this.#size <= 0 || this.#size > this.#maxLength) {
                    const invalid = this.#size;
                    this.#size = 0;
                    throw new TProtocolException(`Invalid frame length ${invalid}`);
                }
                if (pos === chunk.length) return;
            }
            let frame: Buffer;
            if (this.#filled === 0 && chunk.length - pos >= this.#size) {
                frame = chunk.subarray(pos, pos + this.#size);
                pos += this.#size;
            } else {
                const end = Math.min(this.#size, this.#filled + chunk.length - pos);
                if (!this.#partial || end > this.#partial.length) {
                    // 从帧长向下折半，选能容纳已收数据的最小一档，避免为最后几个字节再复制整帧。
                    const minimum = Math.max(256, end);
                    let capacity = this.#size;
                    while (capacity >>> 1 >= minimum) capacity >>>= 1;
                    const data = Buffer.allocUnsafe(capacity);
                    this.#partial?.copy(data, 0, 0, this.#filled);
                    this.#partial = data;
                }
                pos += chunk.copy(this.#partial, this.#filled, pos, pos + end - this.#filled);
                this.#filled = end;
                if (end < this.#size) return;
                frame = this.#partial;
                this.#partial = undefined;
                this.#filled = 0;
            }
            this.#size = 0;
            this.#onFrame(frame);
        }
    }
}
