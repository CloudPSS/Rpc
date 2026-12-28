import type { BinaryReader, BinaryWriter } from './binary.js';

/** The connection owns request lifetimes, including calls made through a cached service. */
export interface RpcChannel {
    /** Submit one call, serializing arguments before queuing it. */
    call<T>(
        method: string,
        write: (output: BinaryWriter) => void,
        read: (input: BinaryReader) => T,
        oneway: boolean,
    ): Promise<T>;
}

/** Generated argument and result codecs for one server method. */
export interface ServerMethod {
    /** Suppress replies for oneway methods. */
    oneway: boolean;
    /** Decode the positional arguments. */
    read(input: BinaryReader): unknown[];
    /** Encode a successful response. */
    write(output: BinaryWriter, value: unknown): void;
    /** Return false without writing when the error is undeclared. */
    writeException(output: BinaryWriter, error: unknown): boolean;
}

/** Generated module, usable as a default or namespace import. */
export interface ServiceModule<TClient> {
    /** Default multiplexed service name. */
    serviceName: string;
    /** Construct a proxy bound to one service on a connection. */
    Client: new (channel: RpcChannel) => TClient;
    /** Dispatch table including inherited methods. */
    methods: Readonly<Record<string, ServerMethod>>;
}

/** Type-only marker for the decoded argument and writable result types of a service. */
export const handlerType: unique symbol = Symbol('handlerType');

/** Type-only key for the writable shape of a generated struct. */
export const inputType: unique symbol = Symbol('inputType');

/** Extract the writable shape of each generated struct in T, preserving unmarked types. */
export type InputOf<T> = T extends unknown
    ? typeof inputType extends keyof T
        ? NonNullable<T[typeof inputType]>
        : T
    : never;

/** Public methods of a generated client. */
export type Client<TClient> = Pick<TClient, Extract<keyof TClient, string>>;

/** Server handlers accept decoded values and can return writable values or promises. */
export type Handler<TClient> = TClient extends { readonly [handlerType]: infer H } ? H : never;
