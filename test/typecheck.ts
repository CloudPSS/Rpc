import type { Client, Handler, InputOf, ThriftClient } from '@cloudpss/rpc';
import * as ObjectService from '../dist/fixtures/ObjectService.js';
import type * as Diagnostics from '../dist/fixtures/Diagnostics.js';
import type { Mode } from '../dist/fixtures/common_types.js';
import {
    createJob,
    createOptions,
    createRawData,
    createTicket,
    createTree,
    Failure,
    Fault,
    SpecialError,
    type Job,
    type JobInput,
    type RawData,
    type Tree,
} from '../dist/fixtures/sample_types.js';

/** Implicit enum defaults remain writable, and a declared required stack is always present. */
export function checkDefaults(mode: Parameters<Handler<Diagnostics.Client>['run']>[0] = 0): string {
    const options = createOptions({ mode });
    createOptions(options);
    const configured: Mode = options.configured;
    const implicit: typeof options.mode = 0;
    // @ts-expect-error This field has an explicit default and accepts only declared members.
    createOptions({ configured: implicit });
    return new Fault({ stack: String(configured) }).stack;
}

/** The marker is optional, recursively describes inputs and never occupies an IDL name. */
export function checkFactoryTypes(data: InputOf<RawData>, job: InputOf<Job>, other: JobInput): RawData {
    const decoded: RawData = createRawData(data);
    const tree: InputOf<Tree> = { children: { child: [{ index: new Map([[1n, { bytes: data.value__ubjson }]]) }] } };
    createTree(tree);
    createJob({ id: other.name });
    const output: Job = { id: job.id };
    createJob(output);
    createTicket({ toString: 'present' });
    new SpecialError({ constructor: 'specified' });
    new Failure({ ref: { path: [] } });
    // @ts-expect-error JobInput is a separate IDL struct.
    createJob(other);
    // @ts-expect-error Required fields cannot be omitted at the factory boundary.
    createRawData();
    // @ts-expect-error Nested factory inputs also require path.
    createRawData({ value__ubjson: decoded.value__ubjson, refs: [{}] });
    return createRawData({ value__ubjson: new Uint8Array(0), refs: [{ path: [] }] });
}

/** Compile the SDK and server sides against their distinct write and read contracts. */
export async function checkServiceTypes(connection: ThriftClient): Promise<void> {
    const service: Client<ObjectService.Client> = connection.get('object', ObjectService);
    await service.put({ value__ubjson: new Uint8Array(0) });
    // @ts-expect-error The required binary value cannot be omitted.
    await service.put({ refs: [] });
    // @ts-expect-error Required fields are checked inside nested structs.
    await service.put({ value__ubjson: Buffer.alloc(0), refs: [{ hash: 'missing' }] });
    // @ts-expect-error i64 is always bigint.
    await service.count({ count: 0 });
    const data: Record<string, RawData> = await service.get([]);
    const { first } = data;
    if (first) {
        const bytes: Buffer = first.value__ubjson;
        await service.put({ value__ubjson: bytes, refs: first.refs.slice() });
    }
    await service.ping();
}

/** A handler receives decoded required and implicit fields, and may return plain inputs. */
export const handler: Handler<ObjectService.Client> = {
    put(data) {
        return data.value__ubjson.toString('hex') + String(data.refs.length);
    },
    get() {
        return { key: { value__ubjson: new Uint8Array(0) } };
    },
    stats: () => 'ok',
    ping: () => 'pong',
    echo: (tree) => tree,
    count: (options) => options.count ?? 0n,
};
