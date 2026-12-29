import { isNativeError } from 'node:util/types';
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

/** Only an explicit getter may override a reserved prototype name on an input class. */
function hasFieldGetter(value: object, key: PropertyKey): boolean {
    let prototype = Reflect.getPrototypeOf(value);
    while (prototype && prototype !== Object.prototype && prototype !== Error.prototype) {
        const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
        // A different JS realm has its own Object.prototype and __proto__ accessor.
        if (descriptor)
            return descriptor.get !== undefined && (key !== '__proto__' || Reflect.getPrototypeOf(prototype) !== null);
        prototype = Reflect.getPrototypeOf(prototype);
    }
    return false;
}

/** Only a built-in default inherited by the input needs to be suppressed. */
function isInheritedDefault(value: object, key: PropertyKey): boolean {
    return (
        !Object.hasOwn(value, key) &&
        (Object.hasOwn(Object.prototype, key) || (Object.hasOwn(Error.prototype, key) && isNativeError(value))) &&
        !hasFieldGetter(value, key)
    );
}

/**
 * Generated readers use a fixed property access so the JIT can specialize each field.
 * Older bindings pass only the key. Both paths evaluate a user getter at most once.
 */
export function ownField<T extends object, K extends keyof T>(
    value: T,
    key: K,
    read?: (input: T) => T[K],
): Exclude<T[K], Inherited<K>> | undefined {
    if (value == null) return;
    // Normally one lookup covers both prototypes. Fall back to checking both if the chain changed.
    if (
        (Object.getPrototypeOf(Error.prototype) !== Object.prototype || key in Error.prototype) &&
        isInheritedDefault(value, key)
    )
        return;
    const field = read ? read(value) : value[key];
    if (typeof field === 'function') throw new TProtocolException(`Unexpected function for field ${String(key)}`);
    return field as Exclude<T[K], Inherited<K>>;
}

/** Normalize a factory's string map without invoking the __proto__ setter. */
export function createRecord<I, O>(values: Record<string, I>, convert: (value: I) => O): Record<string, O> {
    validateRecord(values);
    return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, convert(value)]));
}
