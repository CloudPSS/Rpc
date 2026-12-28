import { validateRecord } from './containers.js';
import { TProtocolException } from './binary.js';

export * from './binary.js';
export * from './containers.js';
export {
    handlerType,
    inputType,
    type InputOf,
    type ServiceModule,
    type Handler,
    type Client,
    type RpcChannel,
    type ServerMethod,
} from './interfaces.js';

/** An omitted property such as constructor is still visible to TypeScript on an object literal. */
export type Inherited<K extends PropertyKey> = (typeof Object.prototype)[K & keyof typeof Object.prototype];

/** Inherited properties (including Error's default message) are not IDL fields. */
export function ownField<T extends object, K extends keyof T>(
    value: T,
    key: K,
): Exclude<T[K], Inherited<K>> | undefined {
    if (value == null || !Object.hasOwn(value, key)) return;
    const field = value[key];
    if (typeof field === 'function') throw new TProtocolException(`Unexpected function for field ${String(key)}`);
    return field as Exclude<T[K], Inherited<K>>;
}

/** Normalize a factory's string map without invoking the __proto__ setter. */
export function createRecord<I, O>(values: Record<string, I>, convert: (value: I) => O): Record<string, O> {
    validateRecord(values);
    return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, convert(value)]));
}
