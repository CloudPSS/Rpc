import { isMap, isSet } from 'node:util/types';
import { TProtocolException, type BinaryReader, type BinaryWriter, type Type } from './binary.js';

/** Read a single element. */
type Read<T> = (input: BinaryReader) => T;
/** Write a single element. */
type Write<T> = (output: BinaryWriter, value: T) => void;

/** Decode a list in wire order. */
export function readList<T>(input: BinaryReader, type: Type, read: Read<T>): T[] {
    input.enter();
    const count = input.readListBegin(type);
    const items: T[] = [];
    for (let i = 0; i < count; i++) items.push(read(input));
    input.leave();
    return items;
}

/** Sets use the list wire layout but need no intermediate array. */
export function readSet<T>(input: BinaryReader, type: Type, read: Read<T>): Set<T> {
    input.enter();
    const count = input.readListBegin(type);
    const items = new Set<T>();
    for (let i = 0; i < count; i++) items.add(read(input));
    input.leave();
    return items;
}

/** Serialize a list or set in iteration order. */
export function writeList<T>(
    output: BinaryWriter,
    type: Type,
    values: readonly T[] | ReadonlySet<T>,
    write: Write<T>,
): void {
    output.enter();
    const valid: boolean = Array.isArray(values) || isSet(values);
    if (!valid) throw new TProtocolException('Expected an array or set');
    output.writeListBegin(type, 'length' in values ? values.length : values.size);
    for (const value of values) write(output, value);
    output.leave();
}

/** Define an own entry even when the name conflicts with a prototype accessor. */
function defineEntry<T>(result: Record<string, T>, name: string, value: T): void {
    const descriptor = { __proto__: null, value, enumerable: true, writable: true, configurable: true };
    Object.defineProperty(result, name, descriptor);
}

/** Normalize a factory's string map, taking a snapshot before converting nested values. */
export function createRecord<I, O>(values: Record<string, I>, convert: (value: I) => O): Record<string, O> {
    validateRecord(values);
    const result: Record<string, O> = {};
    for (const [name, item] of Object.entries(values)) {
        const value = convert(item);
        if (Object.hasOwn(Object.prototype, name)) defineEntry(result, name, value);
        else result[name] = value;
    }
    return result;
}

/** Decode string keys to own data properties. */
export function readRecord<T>(input: BinaryReader, key: Type, value: Type, read: Read<T>): Record<string, T> {
    input.enter();
    const count = input.readMapBegin(key, value);
    const result: Record<string, T> = {};
    for (let i = 0; i < count; i++) {
        const name = input.readString();
        const item = read(input);
        if (name === '__proto__') defineEntry(result, name, item);
        else result[name] = item;
    }
    input.leave();
    return result;
}

/** Preserve typed keys for non-string maps. */
export function readMap<K, V>(
    input: BinaryReader,
    key: Type,
    value: Type,
    readKey: Read<K>,
    readValue: Read<V>,
): Map<K, V> {
    input.enter();
    const count = input.readMapBegin(key, value);
    const result = new Map<K, V>();
    for (let i = 0; i < count; i++) result.set(readKey(input), readValue(input));
    input.leave();
    return result;
}

/** Accept plain objects and dictionaries with no prototype. */
export function validateRecord(value: unknown): void {
    if (value != null && typeof value === 'object') {
        const prototype: unknown = Object.getPrototypeOf(value);
        if (prototype === null || prototype === Object.prototype) return;
    }
    throw new TProtocolException('Expected a string-keyed record');
}

/** A string-keyed map is represented by an ordinary object. */
export function writeRecord<T>(
    output: BinaryWriter,
    key: Type,
    value: Type,
    values: Record<string, T>,
    write: Write<T>,
): void {
    validateRecord(values);
    output.enter();
    const keys = Object.keys(values);
    output.writeMapBegin(key, value, keys.length);
    for (const name of keys) {
        output.writeString(name);
        write(output, values[name]);
    }
    output.leave();
}

/** Serialize typed keys using the generated key codec. */
export function writeMap<K, V>(
    output: BinaryWriter,
    key: Type,
    value: Type,
    values: ReadonlyMap<K, V>,
    writeKey: Write<K>,
    writeValue: Write<V>,
): void {
    output.enter();
    if (!isMap(values)) throw new TProtocolException('Expected a map');
    output.writeMapBegin(key, value, values.size);
    for (const [k, v] of values) {
        writeKey(output, k);
        writeValue(output, v);
    }
    output.leave();
}
