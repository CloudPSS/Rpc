import { EventEmitter } from 'node:events';
import { connect, type Socket } from 'node:net';
import { connect as connectTls, type ConnectionOptions as TlsConnectionOptions } from 'node:tls';
import { debuglog, format } from 'node:util';
import { BinaryReader, BinaryWriter, MessageType, TProtocolException, validateMaxLength } from './binary.js';
import type { Client, ServiceModule } from './interfaces.js';
import { receiveFrames, validateServiceName } from './utils.js';

/** Client settings for multiplexed, framed binary RPC. */
export interface ClientOptions {
    /** Defaults to 127.0.0.1. */
    host?: string;
    /** TCP port in the range 1..65535. */
    port: number;
    /** TLS connections do not automatically reconnect. */
    tls?: TlsConnectionOptions | boolean;
    /** Maximum response frame size in bytes. Defaults to the signed i32 limit. */
    maxLength?: number;
    /** Maximum number of TCP retries, unlimited by default. Set to zero to disable retries. */
    max_attempts?: number;
    /** Maximum delay between retries in ms. Defaults to 5000. */
    retry_max_delay?: number;
    /** Total connection budget in ms, including handshakes and retry delays. Zero disables the deadline. */
    connect_timeout?: number;
    /** Idle socket timeout in ms. Defaults to tls.timeout. Emits a timeout event. */
    timeout?: number;
    /** Enable connection diagnostics. */
    debug?: boolean;
}

/** A submitted call keeps only the state needed for its response. */
interface Pending {
    /** Expected response name, without multiplexing prefix. */
    method: string;
    /** Generated result decoder. */
    read: (input: BinaryReader) => unknown;
    /** Complete a successful call. */
    resolve: (value: unknown) => void;
    /** Report a connection, protocol or application error. */
    reject: (error: unknown) => void;
}

/** Frames that have never been submitted to a socket can survive a reconnect. */
interface Queued {
    /** Only this part needs to survive submission. */
    request: Pending;
    /** Encoded frame, including its length header. */
    frame: Buffer;
    /** Resolve on submission instead of waiting for a response. */
    oneway: boolean;
}

/** A single multiplexed RPC connection. */
// eslint-disable-next-line unicorn/prefer-event-target -- Preserve Node's client.on()/once() API.
export class ThriftClient extends EventEmitter {
    readonly #options: ClientOptions & { maxLength: number; timeout: number };
    readonly #services = new Map<string, unknown>();
    readonly #queue = new Map<number, Queued>();
    readonly #pending = new Map<number, Pending>();
    #seqid = 0;
    #socket?: Socket;
    #ready = false;
    #attempts = 0;
    #retryDelay = 150;
    #connectTimer?: NodeJS.Timeout;
    #retryTimer?: NodeJS.Timeout;
    #closing = false;
    #finish!: () => void;
    readonly #closed = new Promise<void>((resolve) => {
        this.#finish = resolve;
    });

    constructor(options: ClientOptions) {
        super();
        if (!Number.isSafeInteger(options.port) || options.port <= 0 || options.port > 65535) {
            throw new TypeError(`Invalid RPC port ${options.port}`);
        }
        const { maxLength = 0x7fff_ffff, max_attempts = Infinity, tls } = options;
        validateMaxLength(maxLength);
        if (max_attempts !== Infinity && (!Number.isSafeInteger(max_attempts) || max_attempts < 0)) {
            throw new RangeError(`Invalid maximum retry count ${max_attempts}`);
        }
        const tlsTimeout = tls && typeof tls === 'object' ? tls.timeout : undefined;
        for (const timeout of [options.connect_timeout, options.timeout, options.retry_max_delay, tlsTimeout]) {
            if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0 || timeout > 0x7fff_ffff)) {
                throw new RangeError(`Invalid timeout ${timeout}`);
            }
        }
        this.#options = { ...options, maxLength, timeout: options.timeout ?? tlsTimeout ?? 0 };
        const log = options.debug
            ? (...args: unknown[]) => process.stderr.write(`${format(...args)}\n`)
            : debuglog(`cloudpss/rpc-client-${options.port}`);
        this.on('error', (error) => log('error: %s', error));
        this.on('close', () => log('closed'));
        this.on('connect', () => log('connected'));
        this.on('reconnecting', ({ delay, attempt }) => log('reconnecting in %dms, attempt %d', delay, attempt));
        this.#connect();
    }

    /** Whether requests can be written on the current socket. */
    get connected(): boolean {
        return this.#ready && !this.#closing && !!this.#socket?.writable;
    }

    /** Register a service using its IDL name. */
    get<T>(service: ServiceModule<T>): Client<T>;
    /** Register or retrieve a service by its multiplexed name. */
    get<T>(name: string, service?: ServiceModule<T>): Client<T>;
    get<T>(nameOrService: string | ServiceModule<T>, service?: ServiceModule<T>): Client<T> {
        if (this.#closing) throw new Error('RPC client is closed');
        const name = typeof nameOrService === 'string' ? nameOrService : nameOrService.serviceName;
        validateServiceName(name);
        const cached = this.#services.get(name);
        if (cached) return cached as Client<T>;
        const module = typeof nameOrService === 'string' ? service : nameOrService;
        if (!module) throw new Error(`Service "${name}" is not registered`);
        const client = new module.Client({
            // eslint-disable-next-line @typescript-eslint/promise-function-async -- The executor also catches encoding errors.
            call: (method, write, read, oneway) =>
                new Promise((resolve, reject) => {
                    this.#call(name, write, oneway, { method, read, resolve: resolve as Pending['resolve'], reject });
                }),
        });
        this.#services.set(name, client);
        return client;
    }

    /** Whether a service has already been registered. */
    has(name: string): boolean {
        return this.#services.has(name);
    }

    /** Cancel unsent calls and stop reconnecting. Wait for submitted calls to receive their replies. */
    // eslint-disable-next-line @typescript-eslint/promise-function-async -- Return the same Promise to every caller.
    end(): Promise<void> {
        this.#stop(new Error('RPC client is closed'));
        return this.#closed;
    }

    /** Abort all outstanding calls immediately, including while end() is waiting. */
    destroy(): void {
        this.#stop(new Error('RPC client is closed'), true);
    }

    /** Enter the terminal state, including when no socket exists between retries. */
    #stop(reason: Error, force = false): void {
        if (force) this.#rejectPending(reason);
        if (this.#closing) {
            if (force) this.#socket?.destroy();
            return;
        }
        this.#closing = true;
        clearTimeout(this.#retryTimer);
        clearTimeout(this.#connectTimer);
        for (const { request } of this.#queue.values()) request.reject(reason);
        this.#queue.clear();
        if (!this.#socket) {
            this.#finishClose();
        } else if (force || !this.#ready) {
            this.#socket.destroy();
        } else {
            this.#closeIfDrained();
        }
    }

    /** Keep both halves of the socket open for replies, then flush any remaining oneway writes. */
    #closeIfDrained(): void {
        if (this.#closing && this.#pending.size === 0) this.#socket?.destroySoon();
    }

    /** Sent calls cannot be replayed, even if the connection failed before the first reply. */
    #rejectPending(reason: Error): void {
        for (const request of this.#pending.values()) request.reject(reason);
        this.#pending.clear();
    }

    /** Notify listeners once, after the last socket has closed. */
    #finishClose(): void {
        this.#finish();
        this.emit('close');
    }

    /** One deadline spans all attempts, including zero-delay retries and TLS handshakes. */
    #startDeadline(): void {
        const { connect_timeout } = this.#options;
        if (!connect_timeout || this.#connectTimer) return;
        this.#connectTimer = setTimeout(() => {
            this.emit('timeout');
            this.#stop(new Error('RPC connection timed out'));
        }, connect_timeout);
    }

    /** A connection attempt owns a new socket and decoder. */
    #connect(): void {
        const { host = '127.0.0.1', port, tls, timeout, maxLength } = this.#options;
        const socket = tls ? connectTls({ ...(tls === true ? {} : tls), host, port }) : connect({ host, port });
        this.#socket = socket;
        let reason = new Error('RPC connection closed');
        this.#startDeadline();
        socket.setTimeout(this.#connectTimer ? 0 : timeout);
        socket.once(tls ? 'secureConnect' : 'connect', () => {
            if (this.#closing) return;
            clearTimeout(this.#connectTimer);
            this.#connectTimer = undefined;
            this.#ready = true;
            this.#attempts = 0;
            this.#retryDelay = 150;
            socket.setNoDelay();
            socket.setTimeout(timeout);
            this.#flush();
            this.emit('connect');
        });
        socket.on('timeout', () => this.emit('timeout'));
        socket.on('drain', () => this.#flush());
        socket.on('error', (error) => {
            reason = error;
            this.emit('error', error);
        });
        socket.once('close', () => {
            this.#ready = false;
            this.#socket = undefined;
            this.#rejectPending(reason);
            if (this.#closing) this.#finishClose();
            else this.#reconnect(reason);
        });
        receiveFrames(socket, maxLength, (frame) => this.#receive(frame));
    }

    /** Schedule the timer before emitting so a listener can call end() synchronously. */
    #reconnect(reason: Error): void {
        const { tls, max_attempts = Infinity, retry_max_delay = 5000 } = this.#options;
        if (tls || this.#attempts >= max_attempts) {
            this.#stop(reason);
            return;
        }
        this.#startDeadline();
        const delay = Math.min(Math.floor(this.#retryDelay * 1.7), retry_max_delay);
        this.#retryDelay = delay;
        this.#attempts++;
        this.#retryTimer = setTimeout(() => this.#connect(), delay);
        this.emit('reconnecting', { delay, attempt: this.#attempts });
    }

    /** Serialize before creating any persistent state for this request. */
    #call(service: string, write: (output: BinaryWriter) => void, oneway: boolean, request: Pending): void {
        if (this.#closing) throw new Error('RPC client is closed');
        do {
            this.#seqid = this.#seqid === 0x7fff_ffff ? 1 : this.#seqid + 1;
        } while (this.#queue.has(this.#seqid) || this.#pending.has(this.#seqid));
        const seqid = this.#seqid;
        const output = new BinaryWriter();
        output.writeMessageBegin(`${service}:${request.method}`, oneway ? MessageType.Oneway : MessageType.Call, seqid);
        write(output);
        if (this.#closing) throw new Error('RPC client is closed');
        const frame = output.frame();
        const socket = this.#writableSocket();
        if (socket && this.#queue.size === 0) this.#send(socket, seqid, frame, oneway, request);
        else this.#queue.set(seqid, { frame, oneway, request });
    }

    /** A connected socket may still be waiting for drain. */
    #writableSocket(): Socket | undefined {
        const socket = this.#socket;
        return socket && this.connected && !socket.writableNeedDrain ? socket : undefined;
    }

    /** Even a false write result means the frame was accepted. Never replay it. */
    #send(socket: Socket, seqid: number, frame: Buffer, oneway: boolean, request: Pending): boolean {
        try {
            const writable = socket.write(frame);
            if (oneway) request.resolve(undefined);
            else this.#pending.set(seqid, request);
            return writable;
        } catch (error) {
            request.reject(error);
            socket.destroy(error as Error);
            return false;
        }
    }

    /** Submit queued frames in order until the socket signals backpressure. */
    #flush(): void {
        const socket = this.#writableSocket();
        if (!socket) return;
        for (const [seqid, { frame, oneway, request }] of this.#queue) {
            this.#queue.delete(seqid);
            if (!this.#send(socket, seqid, frame, oneway, request)) break;
        }
    }

    /** Reject a bad result locally once the header identifies its pending call. */
    #receive(frame: Buffer): void {
        const input = new BinaryReader(frame);
        const { name, type, seqid } = input.readMessageBegin();
        const request = this.#pending.get(seqid);
        if (!request) throw new TProtocolException(`Unknown response sequence ID ${seqid}`);
        this.#pending.delete(seqid);
        try {
            if (name !== request.method) throw new TProtocolException(`Unexpected response method ${name}`);
            if (type === MessageType.Exception) {
                const error = input.readApplicationException();
                input.assertEnd();
                throw error;
            }
            if (type !== MessageType.Reply) throw new TProtocolException(`Unexpected response type ${type}`);
            const result = request.read(input);
            input.assertEnd();
            request.resolve(result);
        } catch (error) {
            request.reject(error);
        }
        this.#closeIfDrained();
    }
}

/** Create a multiplexed Thrift client. */
export function createClient(options: ClientOptions): ThriftClient {
    return new ThriftClient(options);
}
