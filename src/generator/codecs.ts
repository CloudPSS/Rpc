import { child, spec, type Field, type Spec, type Program } from './schema.js';

// Thrift wire tags and primitive operations. binary shares the string tag.
const primitives = new Map([
    ['bool', 'Bool'],
    ['byte', 'Byte'],
    ['i8', 'Byte'],
    ['i16', 'I16'],
    ['i32', 'I32'],
    ['i64', 'I64'],
    ['double', 'Double'],
    ['string', 'String'],
    ['binary', 'Binary'],
    ['uuid', 'Uuid'],
    ['enum', 'I32'],
]);

/** Wire type of a field or container element. */
export function tag(t: Spec): string {
    switch (t.typeId) {
        case 'list':
            return '$rpc.Type.List';
        case 'set':
            return '$rpc.Type.Set';
        case 'map':
            return '$rpc.Type.Map';
        case 'struct':
        case 'union':
        case 'exception':
            return '$rpc.Type.Struct';
        case 'binary':
            return '$rpc.Type.String';
        default: {
            const op = primitives.get(t.typeId);
            if (!op) throw new Error(`Unsupported Thrift type ${t.typeId}`);
            return `$rpc.Type.${op}`;
        }
    }
}

/** Thrift identifiers cannot contain $, so escaped helpers cannot collide with an IDL declaration. */
export function codecName(program: Program, prefix: string, name: string): string {
    const candidate = prefix + name;
    const conflict = (item: { name: string }) => item.name === candidate;
    return program.constants.some(conflict) ||
        program.enums.some(conflict) ||
        program.structs.some(conflict) ||
        program.typedefs.some(conflict)
        ? '$' + candidate
        : candidate;
}

/** Resolve references in a types file or in a service file, importing only used modules. */
export class Codecs {
    readonly imports = new Map<string, string>();
    constructor(
        readonly program: Program,
        readonly programs: ReadonlyMap<string, Program>,
        readonly service = false,
    ) {}

    /** Imported constants can contain field types local to the declaring module. */
    private resolve(t: Spec, owner = this.program) {
        if (!t.class) throw new Error(`Missing type reference for ${t.typeId}`);
        const index = t.class.lastIndexOf('.');
        const module = index < 0 ? owner.name : t.class.slice(0, index);
        const program = this.programs.get(module);
        if (!program) throw new Error(`Missing included module ${module}`);
        return { program, name: t.class.slice(index + 1) };
    }

    /** Local or imported symbol, including generated codec and factory names. */
    ref(t: Spec, prefix = '', owner = this.program): string {
        const target = this.resolve(t, owner);
        const module = target.program.name;
        const name = prefix ? codecName(target.program, prefix, target.name) : target.name;
        if (module === this.program.name && !this.service) return name;
        let alias = this.imports.get(module);
        if (!alias) {
            alias = `$types${this.imports.size}`;
            this.imports.set(module, alias);
        }
        return `${alias}.${name}`;
    }

    /** The types accepted on write may be wider than those returned on read. */
    type(t: Spec, input = false): string {
        switch (t.typeId) {
            case 'void':
                return 'void';
            case 'bool':
                return 'boolean';
            case 'byte':
            case 'i8':
            case 'i16':
            case 'i32':
            case 'double':
                return 'number';
            case 'string':
            case 'uuid':
                return 'string';
            case 'binary':
                return input ? 'globalThis.Uint8Array' : 'globalThis.Buffer';
            case 'i64':
                return 'bigint';
            case 'enum':
                return this.ref(t);
            case 'exception':
            case 'struct':
            case 'union':
                return input ? `$rpc.InputOf<${this.ref(t)}>` : this.ref(t);
            case 'list':
                return `globalThis.${input ? 'ReadonlyArray' : 'Array'}<${this.type(child(t, 'elem'), input)}>`;
            case 'set':
                return `globalThis.${input ? 'ReadonlySet' : 'Set'}<${this.type(child(t, 'elem'), input)}>`;
            case 'map': {
                const key = child(t, 'key');
                const value = this.type(child(t, 'value'), input);
                return key.typeId === 'string'
                    ? `globalThis.Record<string, ${value}>`
                    : `globalThis.${input ? 'ReadonlyMap' : 'Map'}<${this.type(key, input)}, ${value}>`;
            }
            default:
                throw new Error(`Unsupported Thrift type ${t.typeId}`);
        }
    }

    /** Implicit enum fields can supply zero even when the IDL has no zero member. */
    fieldType(field: Field, input = false): string {
        const type = this.type(spec(field), input);
        return field.typeId === 'enum' && field.required === 'req_out' && field.default === undefined
            ? `${type} | 0`
            : type;
    }

    /** Emit a read expression specialized for the declared wire type. */
    read(t: Spec): string {
        if (t.typeId === 'enum') return `$input.readI32() as ${this.ref(t)}`;
        const op = primitives.get(t.typeId);
        if (op) return `$input.read${op}()`;
        if (t.typeId === 'list' || t.typeId === 'set') {
            const elem = child(t, 'elem');
            const list = `$rpc.readList($input, ${tag(elem)}, ($input) => ${this.read(elem)})`;
            return t.typeId === 'list' ? list : `new globalThis.Set(${list})`;
        }
        if (t.typeId === 'map') {
            const key = child(t, 'key');
            const value = child(t, 'value');
            const args = `$input, ${tag(key)}, ${tag(value)}`;
            return key.typeId === 'string'
                ? `$rpc.readRecord(${args}, ($input) => ${this.read(value)})`
                : `$rpc.readMap(${args}, ($input) => ${this.read(key)}, ($input) => ${this.read(value)})`;
        }
        return `${this.ref(t, 'read')}($input)`;
    }

    /** Emit a write expression specialized for the declared wire type. */
    write(t: Spec, expr: string): string {
        const op = primitives.get(t.typeId);
        if (op) return `$output.write${op}(${expr})`;
        if (t.typeId === 'list' || t.typeId === 'set') {
            const elem = child(t, 'elem');
            return `$rpc.writeList($output, ${tag(elem)}, ${expr}, ($output, $item) => ${this.write(elem, '$item')})`;
        }
        if (t.typeId === 'map') {
            const key = child(t, 'key');
            const value = child(t, 'value');
            const args = `$output, ${tag(key)}, ${tag(value)}, ${expr}`;
            const writeValue = `($output, $item) => ${this.write(value, '$item')}`;
            return key.typeId === 'string'
                ? `$rpc.writeRecord(${args}, ${writeValue})`
                : `$rpc.writeMap<${this.type(key, true)}, ${this.type(value, true)}>(${args}, ($output, $key) => ${this.write(key, '$key')}, ${writeValue})`;
        }
        return `${this.ref(t, 'write')}($output, ${expr})`;
    }

    /** Convert factory inputs recursively. Decoders already produce these concrete types. */
    normalize(t: Spec, expr: string): string {
        switch (t.typeId) {
            case 'binary':
                return `globalThis.Buffer.isBuffer(${expr}) ? ${expr} : globalThis.Buffer.from(${expr})`;
            case 'exception':
                return `${expr} instanceof ${this.ref(t)} ? ${expr} : new ${this.ref(t)}(${expr})`;
            case 'struct':
            case 'union':
                return `${this.ref(t, 'create')}(${expr})`;
            case 'list':
            case 'set': {
                const item = this.normalize(child(t, 'elem'), '$item');
                const convert = item === '$item' ? '' : `, ($item) => ${item}`;
                if (!convert && t.typeId === 'set') return `new globalThis.Set(${expr})`;
                const array = `globalThis.Array.from(${expr}${convert})`;
                return t.typeId === 'list' ? array : `new globalThis.Set(${array})`;
            }
            case 'map': {
                const key = child(t, 'key');
                const value = this.normalize(child(t, 'value'), '$item');
                if (key.typeId === 'string') return `$rpc.createRecord(${expr}, ($item) => ${value})`;
                const k = this.normalize(key, '$key');
                if (k === '$key' && value === '$item') return `new globalThis.Map(${expr})`;
                return `new globalThis.Map(globalThis.Array.from(${expr}, ([$key, $item]) => [${k}, ${value}] as const))`;
            }
            default:
                return expr;
        }
    }

    /** A missing implicit reference cannot synthesize a union arm, a required field or an infinite chain. */
    hasDefault(field: Field, owner = this.program, path = new Set<Field>()): boolean {
        if (field.required === 'required') return false;
        if (field.default !== undefined) {
            return path.size === 0 || !this.revisitsDefault(spec(field), field.default, owner, path);
        }
        if (field.required === 'optional' || field.typeId === 'union') return false;
        if (field.typeId !== 'struct' && field.typeId !== 'exception') return true;
        const { program, name } = this.resolve(spec(field), owner);
        const s = program.structs.find((item) => item.name === name);
        if (!s || s.isUnion || path.has(field)) return false;
        path.add(field);
        const valid = s.fields.every(
            (f) => (f.required === 'optional' && f.default === undefined) || this.hasDefault(f, program, path),
        );
        path.delete(field);
        return valid;
    }

    /** A literal blocks an implicit default only if filling it would re-enter that default's path. */
    private revisitsDefault(
        t: Spec,
        value: unknown,
        owner: Program,
        path: Set<Field>,
        visited = new Set<Field>(),
    ): boolean {
        if (t.typeId === 'list' || t.typeId === 'set' || t.typeId === 'map') {
            if (value === undefined) return false;
            const element = child(t, t.typeId === 'map' ? 'value' : 'elem');
            return Object.values(value as Record<string, unknown>).some((v) =>
                this.revisitsDefault(element, v, owner, path, visited),
            );
        }
        if (t.typeId !== 'struct' && t.typeId !== 'exception' && t.typeId !== 'union') return false;
        const { program, name } = this.resolve(t, owner);
        const s = program.structs.find((item) => item.name === name);
        if (!s) return false;
        const supplied = value as Record<string, unknown> | undefined;
        return s.fields.some((f) => {
            if (supplied && Object.hasOwn(supplied, f.name)) {
                return this.revisitsDefault(spec(f), supplied[f.name], program, path, visited);
            }
            if (s.isUnion || f.required === 'required' || (f.required === 'optional' && f.default === undefined))
                return false;
            if (path.has(f)) return true;
            if (visited.has(f)) return false;
            visited.add(f);
            return this.revisitsDefault(spec(f), f.default, program, path, visited);
        });
    }

    /** Emit fresh default containers for every decode and factory invocation. */
    literal(t: Spec, value?: unknown, owner = this.program): string {
        switch (t.typeId) {
            case 'i64':
                return `${BigInt(String(value ?? 0))}n`;
            case 'bool':
                return String(value === true || Number(value) === 1);
            case 'string':
                return JSON.stringify(value ?? '');
            case 'uuid':
                return JSON.stringify(value ?? '00000000-0000-0000-0000-000000000000');
            case 'binary':
                return value == null
                    ? 'globalThis.Buffer.alloc(0)'
                    : `globalThis.Buffer.from(${JSON.stringify(value)})`;
            case 'struct':
            case 'exception':
            case 'union': {
                const { program, name } = this.resolve(t, owner);
                const s = program.structs.find((item) => item.name === name);
                if (!s) throw new Error(`Unknown struct ${name}`);
                const factory =
                    t.typeId === 'exception' ? `new ${this.ref(t, '', owner)}` : this.ref(t, 'create', owner);
                if (value === undefined) return `${factory}()`;
                const fields = Object.entries(value as Record<string, unknown>).map(([key, v]) => {
                    const field = s.fields.find((f) => f.name === key);
                    if (!field) throw new Error(`Unknown field ${name}.${key}`);
                    return `[${JSON.stringify(key)}]: ${this.literal(spec(field), v, program)}`;
                });
                return `${factory}({${fields.join(', ')}})`;
            }
            case 'list':
            case 'set': {
                const items = ((value as unknown[] | undefined) ?? []).map((v) =>
                    this.literal(child(t, 'elem'), v, owner),
                );
                const array = `[${items.join(', ')}]`;
                return t.typeId === 'list' ? array : `new globalThis.Set(${array})`;
            }
            case 'map': {
                const key = child(t, 'key');
                const pairs = Object.entries(value ?? {}).map(([k, v]) => {
                    const val = this.literal(child(t, 'value'), v, owner);
                    return key.typeId === 'string'
                        ? `[${JSON.stringify(k)}]: ${val}`
                        : `[${this.literal(key, k, owner)}, ${val}]`;
                });
                return key.typeId === 'string' ? `{${pairs.join(', ')}}` : `new globalThis.Map([${pairs.join(', ')}])`;
            }
            case 'enum':
                return value === undefined ? '0' : `${Number(value)} as ${this.ref(t, '', owner)}`;
            default:
                return String(Number(value ?? 0));
        }
    }
}
