import { createServer as createTcpServer, type Server, type Socket } from 'node:net';
import { createServer as createTlsServer, TLSSocket, type Server as TlsServer, type TlsOptions } from 'node:tls';
import { debuglog } from 'node:util';
import {
    BinaryReader,
    BinaryWriter,
    MessageType,
    TApplicationException,
    TProtocolException,
    validateMaxLength,
} from './binary.js';
import type { Handler, ServerMethod, ServiceModule } from './interfaces.js';
import { receiveFrames, validateServiceName } from './utils.js';

/** Server settings for multiplexed, framed binary RPC. */
export interface ServerOptions {
    /** Enable TLS. */
    tls?: TlsOptions;
    /** Maximum request frame size in bytes. Defaults to 128 MiB. */
    maxLength?: number;
}

/** Registration shared by TCP and TLS servers. */
interface ThriftServerBase {
    /** Register a service under its multiplexed name. */
    route<T>(name: string, service: ServiceModule<T>, handler: Handler<T>): this;
    /** Register a service under its IDL name. */
    route<T>(service: ServiceModule<T>, handler: Handler<T>): this;
}

/** A TCP RPC server. */
export interface ThriftServer extends Server, ThriftServerBase {}

/** A TLS RPC server. */
export interface ThriftTlsServer extends TlsServer, ThriftServerBase {}

/** One multiplexed service. */
interface Service {
    /** Generated method table, including inherited methods. */
    methods: Readonly<Record<string, ServerMethod>>;
    /** Handler instance to preserve the method receiver. */
    handler: Record<string, (...args: unknown[]) => unknown>;
}

/** Bound outstanding handler results even when one TCP chunk contains many requests. */
const MAX_IN_FLIGHT = 16;

/** A disconnected peer's handler can outlive the server's native close event. */
class ListenCycle {
    /** Include TCP sockets still waiting for a TLS handshake. */
    readonly sockets = new Map<string, Socket>();
    /** This cycle's close callback, independent of later listeners on the same server. */
    afterDrain?: () => void;
    /** Stop accepting new frames but drain work already accepted. */
    closing = false;
    /** All accepted frames, including those waiting for a handler slot. */
    pending = 0;

    /** A completed handshake must replace a TCP socket accepted during this cycle. */
    track(socket: Socket): boolean {
        const id = `${socket.localAddress}:${socket.localPort}/${socket.remoteAddress}:${socket.remotePort}`;
        if (this.closing || (socket instanceof TLSSocket && !this.sockets.has(id))) {
            socket.destroy();
            return false;
        }
        this.sockets.set(id, socket);
        socket.once('close', () => {
            if (this.sockets.get(id) === socket) this.sockets.delete(id);
            this.finish();
        });
        return true;
    }

    /** Flush the final replies before destroying the sockets. */
    closeSockets(): void {
        for (const socket of this.sockets.values()) socket.destroySoon();
        this.finish();
    }

    /** Either the last socket or the last handler may finish first. */
    finish(): void {
        if (!this.afterDrain || this.pending > 0 || this.sockets.size > 0) return;
        const callback = this.afterDrain;
        this.afterDrain = undefined;
        callback();
    }
}

/** Allow inherited handler methods but exclude implicit constructors and Object defaults. */
function handlerMethod(service: Service, method: string): Service['handler'][string] | undefined {
    if (!Object.hasOwn(service.methods, method)) return;
    const fn = service.handler[method];
    if (typeof fn !== 'function') return;
    if (!Object.hasOwn(service.handler, method)) {
        if (fn === Object.getOwnPropertyDescriptor(Object.prototype, method)?.value) return;
        if (method === 'constructor' && fn.prototype === Object.getPrototypeOf(service.handler)) return;
    }
    return fn;
}

/** Defer encoding until the socket is ready to accept a whole reply. */
async function invoke(
    service: Service | undefined,
    method: string,
    input: BinaryReader,
    seqid: number,
    oneway: boolean,
): Promise<(() => Buffer) | undefined> {
    const handle = service && handlerMethod(service, method);
    if (!service || !handle) {
        throw new TApplicationException(`Unknown RPC method ${method}`, 1);
    }
    const codec = service.methods[method];
    if (codec.oneway !== oneway) throw new TApplicationException(`Unexpected message type for ${method}`, 2);
    const args = codec.read(input);
    input.assertEnd();
    if (oneway) {
        await handle.call(service.handler, ...args);
        return;
    }
    let write: (output: BinaryWriter) => void;
    try {
        const result = await handle.call(service.handler, ...args);
        write = (output) => codec.write(output, result);
    } catch (error) {
        write = (output) => {
            if (!codec.writeException(output, error)) throw error;
        };
    }
    return () => {
        try {
            const output = new BinaryWriter();
            output.writeMessageBegin(method, MessageType.Reply, seqid);
            write(output);
            return output.frame();
        } catch (error) {
            return applicationError(method, seqid, error);
        }
    };
}

/** An error outside the declared throws list uses an EXCEPTION message. */
function applicationError(method: string, seqid: number, error: unknown): Buffer {
    const output = new BinaryWriter();
    output.writeMessageBegin(method, MessageType.Exception, seqid);
    output.writeApplicationException(
        error instanceof TApplicationException
            ? error
            : new TApplicationException(
                  error instanceof Error ? error.message : String(error),
                  error instanceof TProtocolException ? 7 : 6,
              ),
    );
    return output.frame();
}

/** Create an RPC server. */
export function createServer(options?: ServerOptions & { tls?: undefined }): ThriftServer;
export function createServer(options: ServerOptions & { tls: TlsOptions }): ThriftTlsServer;
export function createServer(options?: ServerOptions): ThriftServer | ThriftTlsServer;
export function createServer({ tls, maxLength = 128 * 1024 * 1024 }: ServerOptions = {}):
    ThriftServer | ThriftTlsServer {
    validateMaxLength(maxLength);
    const log = debuglog('cloudpss/rpc-server');
    const services = new Map<string, Service>();
    let current = new ListenCycle();
    const server = (tls ? createTlsServer(tls, serve) : createTcpServer(serve)) as ThriftServer | ThriftTlsServer;
    server.on('error', (error) => log('error: %s', error));
    server.on('listening', () => {
        if (current.closing) current = new ListenCycle();
        log('listening on %o', server.address());
    });

    // A TLS handshake may still be pending when close() is requested.
    if (tls) server.on('connection', (socket: Socket) => current.track(socket));

    /** Dispatch independent requests concurrently within each connection's capacity. */
    function serve(socket: Socket): void {
        const cycle = current;
        if (!cycle.track(socket)) return;
        socket.on('error', (error) => server.emit('error', error));
        // pause() stops the next TCP chunk. Keep complete frames from the current one in order.
        const queued: Array<() => Promise<void>> = [];
        let active = 0;
        let blocked: Promise<void> | undefined;

        /** Use one drain/close listener pair for all concurrent responses. */
        async function send(encode: () => Buffer): Promise<void> {
            while (blocked) await blocked;
            if (!socket.writable || socket.write(encode())) return;
            socket.pause();
            blocked = new Promise<void>((resolve) => {
                const resume = () => {
                    socket.off('close', resume);
                    socket.off('drain', resume);
                    blocked = undefined;
                    resolve();
                };
                socket.once('drain', resume);
                socket.once('close', resume);
            });
            await blocked;
        }

        /** A completed slot is reusable only after the response cleared backpressure. */
        function pump(): void {
            while (!blocked && active < MAX_IN_FLIGHT && queued.length > 0) {
                const run = queued.shift()!;
                active++;
                void run()
                    .catch((error: Error) => socket.destroy(error))
                    .finally(() => {
                        active--;
                        cycle.pending--;
                        if (cycle.closing && cycle.pending === 0) cycle.closeSockets();
                        else pump();
                    });
            }
            if (blocked || active === MAX_IN_FLIGHT || cycle.closing) socket.pause();
            else if (socket.isPaused()) socket.resume();
        }

        receiveFrames(socket, maxLength, (frame) => {
            if (cycle.closing) return;
            const input = new BinaryReader(frame);
            const { name, type, seqid } = input.readMessageBegin();
            if (type !== MessageType.Call && type !== MessageType.Oneway) {
                throw new TProtocolException(`Unexpected request type ${type}`);
            }
            const separator = name.indexOf(':');
            const service = separator < 0 ? undefined : services.get(name.slice(0, separator));
            const method = name.slice(separator + 1);
            const oneway = type === MessageType.Oneway;
            cycle.pending++;
            queued.push(async () => {
                const encode = await invoke(service, method, input, seqid, oneway).catch((error: unknown) => {
                    if (oneway) {
                        server.emit('error', error);
                        return;
                    }
                    return () => applicationError(method, seqid, error);
                });
                if (encode) await send(encode);
            });
            pump();
        });
    }

    const close = server.close.bind(server);
    server.close = function (callback?: (error?: Error) => void) {
        if (!this.listening) return close(callback);
        // A new listener can be closed before its 'listening' event starts a new cycle.
        const cycle = current.closing ? new ListenCycle() : current;
        cycle.closing = true;
        if (callback) {
            // A new listen() can suppress the native close event while old sockets are open.
            const detached = () => {
                server.off('close', detached);
                server.off('listening', detached);
                cycle.afterDrain = () => callback.call(this);
                cycle.finish();
            };
            server.once('close', detached);
            server.once('listening', detached);
        }
        close();
        if (cycle.pending === 0) cycle.closeSockets();
        else {
            for (const socket of cycle.sockets.values()) {
                // Pausing the raw socket does not stop a TLS handshake in progress.
                if (tls && !(socket instanceof TLSSocket)) socket.destroy();
                else socket.pause();
            }
        }
        return this;
    };
    server.route = function <T>(
        nameOrService: string | ServiceModule<T>,
        serviceOrHandler: ServiceModule<T> | Handler<T>,
        handler?: Handler<T>,
    ) {
        const name = typeof nameOrService === 'string' ? nameOrService : nameOrService.serviceName;
        validateServiceName(name);
        if (services.has(name)) throw new Error(`Service "${name}" already exists`);
        const service = typeof nameOrService === 'string' ? (serviceOrHandler as ServiceModule<T>) : nameOrService;
        const implementation = typeof nameOrService === 'string' ? handler : serviceOrHandler;
        if (!implementation || !service?.methods) throw new TypeError(`Invalid service or handler for "${name}"`);
        services.set(name, { methods: service.methods, handler: implementation as Service['handler'] });
        return this;
    };
    return server;
}
