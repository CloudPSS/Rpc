import { Codecs, codecName, tag } from './codecs.js';
import {
    spec,
    type Named,
    type Field,
    type Struct,
    type Method,
    type Service,
    type Program,
    type Spec,
} from './schema.js';

const quote = (value: string) => JSON.stringify(value);

/** Carry IDL comments into TypeScript, escaping comment terminators. */
function doc(item: Named): string {
    return item.doc ? `/** ${item.doc.trim().replaceAll('*/', '* /')} */\n` : '';
}

/** Only indent generator-owned blocks. User text and literal strings never affect the indentation. */
function block(header: string, body: string, end = '}'): string {
    const indented = body
        .trim()
        .split('\n')
        .map((line) => (line ? '    ' + line : ''))
        .join('\n');
    return `${header} {\n${indented}\n${end}`;
}

/** Generate the field loop shared by structs, arguments and results. */
function readFields(c: Codecs, fields: Field[], target: (i: number) => string, union?: string): string {
    const cases = fields.map((field, i) => {
        const t = spec(field);
        const duplicate = union
            ? `if (${target(i)} !== undefined) throw new $rpc.TProtocolException(${quote('Repeated field in ' + union)});\n        `
            : '';
        return `case ${field.key}:
    if ($field.type === ${tag(t)}) {
        ${duplicate}${target(i)} = ${c.read(t)};
        continue;
    }
    break;`;
    });
    const dispatch = cases.length ? block('switch ($field.id)', cases.join('\n')) + '\n' : '';
    return `$input.enter();
${block(
    'for (;;)',
    `const $field = $input.readFieldBegin();
if ($field.type === $rpc.Type.Stop) break;
${dispatch}$input.skip($field.type);`,
)}
$input.leave();`;
}

/** Only missing values fail. Empty binary, lists and strings are present. */
function checkRequired(field: Field, value: string): string {
    return `if (${value} == null) throw new $rpc.TProtocolException(${quote(`Required field ${field.name} is missing`)});`;
}

/** Skip absent optional fields even when they have an IDL default. */
function writeField(c: Codecs, field: Field, value: string): string {
    const t = spec(field);
    const write = `$output.writeFieldBegin(${tag(t)}, ${field.key});\n${c.write(t, value)};`;
    if (field.required === 'required') return checkRequired(field, value) + '\n' + write;
    if (field.required === 'req_out' && field.default !== undefined)
        return `$output.writeFieldBegin(${tag(t)}, ${field.key});\n${c.write(t, `${value} ?? ${c.literal(t, field.default)}`)};`;
    return block(`if (${value} != null)`, write);
}

/** All structs end in a single STOP byte. */
function writeFields(c: Codecs, fields: Field[], source: (field: Field, i: number) => string): string {
    return [
        '$output.enter();',
        ...fields.map((field, i) => writeField(c, field, source(field, i))),
        '$output.writeFieldStop();',
        '$output.leave();',
    ].join('\n');
}

/** Use computed keys where object literals or classes give a name special meaning. */
function key(name: string): string {
    return name === '__proto__' || name === 'constructor' ? `[${quote(name)}]` : name;
}

/** Input properties are required only for explicit required fields. */
function properties(c: Codecs, s: Struct, input: boolean): string {
    return s.fields
        .filter((f) => {
            if (input || !s.isException) return true;
            // Error supplies name and message, but its stack is optional.
            if (f.name === 'stack') return f.required === 'required';
            return f.name !== 'message' && f.name !== 'name';
        })
        .map((f) => {
            const optional =
                s.isUnion || (f.required !== 'required' && (input || f.required === 'optional' || !c.hasDefault(f)));
            const inherited =
                input && optional && Object.hasOwn(Object.prototype, f.name)
                    ? ` | $rpc.Inherited<${quote(f.name)}>`
                    : '';
            return `${doc(f)}${!input && s.isException ? 'declare ' : ''}${key(f.name)}${optional ? '?' : ''}: ${c.fieldType(f, input)}${optional ? ' | undefined' : ''}${inherited};`;
        })
        .join('\n');
}

/** Reject ambiguous unions before writing or returning them. */
function unionCheck(s: Struct): string {
    const count = s.fields.map((_, i) => `globalThis.Number($v${i} != null)`).join(' + ') || '0';
    return `if (${count} !== 1) throw new $rpc.TProtocolException(${quote(`Expected one field for ${s.name}`)});`;
}

/** Keep a separate, statically named property access for each field. */
function ownFields(s: Struct): string[] {
    return s.fields.map((f, i) => `const $v${i} = $rpc.ownField($value, ${quote(f.name)}, ($v) => $v.${f.name});`);
}

/** Select a default only for missing fields. Decoded values need no further conversion. */
function fieldValue(c: Codecs, f: Field, value: string, factory: boolean): string {
    const fallback = c.hasDefault(f) ? c.literal(spec(f), f.default) : undefined;
    const expr = factory ? c.normalize(spec(f), value) : value;
    if (expr !== value && f.required !== 'required') return `${value} == null ? ${fallback ?? 'undefined'} : ${expr}`;
    return fallback ? `${value} ?? ${fallback}` : expr;
}

/** Both paths validate required fields. Only the public factory needs to convert nested inputs. */
function buildStruct(c: Codecs, s: Struct, factory: boolean): string[] {
    const lines: string[] = [];
    if (s.isUnion) lines.push(unionCheck(s));
    const entries = s.fields.map((f, i) => {
        const value = `$v${i}`;
        if (s.isUnion) {
            const selected = factory ? c.normalize(spec(f), value) : value;
            return `...(${value} == null ? {} : { ${key(f.name)}: ${selected} }),`;
        }
        if (f.required === 'required') lines.push(checkRequired(f, value));
        return `${key(f.name)}: ${fieldValue(c, f, value, factory)},`;
    });
    lines.push(block('return', entries.join('\n'), '};'));
    return lines;
}

/** Error display defaults must not create absent wire fields on the instance. */
function exception(c: Codecs, s: Struct, marker: string, init: string): string {
    const { name, fields } = s;
    const has = (field: string) => fields.some((f) => f.name === field);
    const allowString = !fields.some((f) => f.required === 'required' && f.name !== 'message');
    const message = has('message') ? 'undefined' : quote(name);
    const ctor = [allowString ? `super(typeof $args === 'string' ? $args : ${message});` : `super(${message});`];
    if (!has('name')) ctor.push(`this.name = ${quote(name)};`);
    if (fields.length) {
        const str = has('message') ? '{ message: $args }' : '{}';
        ctor.push(
            `const $value: $rpc.InputOf<${name}> = ${allowString ? `typeof $args === 'string' ? ${str} : ` : ''}$args;`,
            ...ownFields(s),
        );
    }
    for (const [i, f] of fields.entries()) {
        const value = `$v${i}`;
        if (f.required === 'required') ctor.push(checkRequired(f, value));
        const errorField = ['message', 'name', 'stack'].includes(f.name);
        if (errorField && !['string', 'uuid'].includes(f.typeId)) {
            throw new Error(`Exception field ${name}.${f.name} must be a string to match JavaScript Error`);
        }
        const expr = fieldValue(c, f, value, true);
        if (f.name === '__proto__') {
            ctor.push(
                `globalThis.Object.defineProperty(this, "__proto__", { value: ${expr}, writable: true, enumerable: true, configurable: true });`,
            );
        } else if (errorField && !c.hasDefault(f) && f.required !== 'required') {
            ctor.push(`if (${value} != null) this.${f.name} = ${value};`);
            if (f.name === 'stack') ctor.push('else delete this.stack;');
        } else {
            ctor.push(`this.${f.name} = ${expr};`);
        }
    }
    return (
        doc(s) +
        block(
            `export class ${name} extends globalThis.Error`,
            [
                properties(c, s, false),
                `declare ${marker}`,
                block(
                    `constructor($args: $rpc.InputOf<${name}>${allowString ? ' | string' : ''}${init})`,
                    ctor.join('\n'),
                ),
            ].join('\n'),
        )
    );
}

/** Generate structurally typed data and actual Error subclasses for declared exceptions. */
function struct(c: Codecs, s: Struct): string {
    const parts: string[] = [];
    const { name } = s;
    const input = `$rpc.InputOf<${name}>`;
    const marker = block('readonly [$rpc.inputType]?:', properties(c, s, true), '};');
    const init = s.isUnion || s.fields.some((f) => f.required === 'required') ? '' : ' = {}';
    const read: string[] = [];
    if (s.isException) {
        parts.push(exception(c, s, marker, init));
        read.push(
            `const $value: ${input} = globalThis.Object.create(null);`,
            readFields(c, s.fields, (i) => `$value.${s.fields[i].name}`),
            `return new ${name}($value);`,
        );
    } else {
        parts.push(
            doc(s) + block(`export interface ${name}`, [properties(c, s, false), marker].join('\n')),
            block(
                `export function ${codecName(c.program, 'create', name)}($value: ${input}${init}): ${name}`,
                [...ownFields(s), ...buildStruct(c, s, true)].join('\n'),
            ),
        );
        read.push(
            ...s.fields.map((f, i) => `let $v${i}: ${c.fieldType(f)} | undefined;`),
            readFields(c, s.fields, (i) => `$v${i}`, s.isUnion ? name : undefined),
            ...buildStruct(c, s, false),
        );
    }
    parts.push(
        block(
            `export function ${codecName(c.program, 'read', name)}($input: $rpc.BinaryReader): ${name}`,
            read.join('\n'),
        ),
    );
    const write = [
        `if ($value == null) throw new $rpc.TProtocolException(${quote(`Expected ${name}`)});`,
        ...ownFields(s),
    ];
    if (s.isUnion) write.push(unionCheck(s));
    const fields = s.isUnion ? s.fields.map((f) => ({ ...f, required: 'optional' as const })) : s.fields;
    write.push(writeFields(c, fields, (_, i) => `$v${i}`));
    parts.push(
        block(
            `export function ${codecName(c.program, 'write', name)}($output: $rpc.BinaryWriter, $value: ${input}): void`,
            write.join('\n'),
        ),
    );
    return parts.join('\n\n');
}

/** Declarations are ordered so constants can use the factories above them. */
function typesFile(c: Codecs): string {
    const { program } = c;
    const declarations: string[] = Array.from(
        program.enums,
        (e) =>
            doc(e) +
            block(
                `export const ${e.name} =`,
                e.members.map((m) => `${doc(m)}${key(m.name)}: ${m.value},`).join('\n'),
                '} as const;',
            ) +
            `\nexport type ${e.name} = typeof ${e.name}[keyof typeof ${e.name}];`,
    );
    for (const alias of program.typedefs)
        declarations.push(`${doc(alias)}export type ${alias.name} = ${c.type(spec(alias))};`);
    for (const s of program.structs) declarations.push(struct(c, s));
    for (const item of program.constants)
        declarations.push(
            `${doc(item)}export const ${item.name}: ${c.type(spec(item))} = ${c.literal(spec(item), item.value)};`,
        );
    return file(c, declarations);
}

/** Primitive return types have no nested JSON specification. */
function resultType(m: Method): Spec {
    return m.returnType ?? { typeId: m.returnTypeId };
}

/** Argument names are prefixed so they never shadow codec locals or reserved words. */
function signature(c: Codecs, m: Method, client: boolean): string {
    const args = m.arguments.map((f, i) => {
        const optional = f.required === 'optional';
        const trailing = optional && m.arguments.slice(i + 1).every((a) => a.required === 'optional');
        return `$arg_${f.name}${trailing ? '?' : ''}: ${c.fieldType(f, client)}${optional && !trailing ? ' | undefined' : ''}`;
    });
    const ret = c.type(resultType(m), !client);
    return `${key(m.name)}(${args.join(', ')}): ${client ? `Promise<${ret}>` : `${ret} | PromiseLike<${ret}>`}`;
}

/** Capture arguments only for immediate serialization, never in the pending result decoder. */
function clientMethod(c: Codecs, m: Method): string {
    const body = writeFields(c, m.arguments, (f) => `$arg_${f.name}`);
    const call = block(
        `return this.$channel.call(${quote(m.name)}, ($output) =>`,
        body,
        `}, $read_${m.name}, ${m.oneway});`,
    );
    return doc(m) + block(signature(c, m, true), call);
}

/** Result field zero is success. Other declared fields carry typed exceptions. */
function readResult(c: Codecs, m: Method): string {
    const ret = c.type(resultType(m));
    const fields = [...m.exceptions];
    if (ret !== 'void')
        fields.unshift({ name: 'success', key: 0, typeId: m.returnTypeId, type: m.returnType, required: 'optional' });
    const lines = fields.map((f, i) => `let $v${i}: ${c.type(spec(f))} | undefined;`);
    lines.push(
        readFields(c, fields, (i) => `$v${i}`),
        '$input.assertEnd();',
    );
    for (const [i, f] of fields.entries()) {
        if (f.key !== 0) lines.push(`if ($v${i} != null) throw $v${i};`);
    }
    if (ret !== 'void') {
        lines.push(
            `if ($v0 == null) throw new $rpc.TApplicationException(${quote(`Missing result for ${m.name}`)}, 5);`,
            'return $v0;',
        );
    }
    return block(`function $read_${m.name}($input: $rpc.BinaryReader): ${ret}`, lines.join('\n'));
}

/** The runtime supplies the message header and translates undeclared exceptions. */
function serverMethod(c: Codecs, m: Method): string {
    const fields = m.arguments;
    const read = fields.map((f, i) => `let $v${i}: ${c.fieldType(f)} | undefined;`);
    read.push(readFields(c, fields, (i) => `$v${i}`));
    for (const [i, f] of fields.entries()) {
        if (f.required === 'required') read.push(checkRequired(f, `$v${i}`));
        if (c.hasDefault(f)) read.push(`$v${i} ??= ${c.literal(spec(f), f.default)};`);
        else if (f.required === 'req_out') read.push(checkRequired(f, `$v${i}`));
    }
    read.push(`return [${fields.map((_, i) => `$v${i}`).join(', ')}];`);
    const result = resultType(m);
    const write = ['$output.enter();'];
    if (result.typeId !== 'void') {
        write.push(
            `if ($value == null) throw new $rpc.TApplicationException(${quote(`Missing result for ${m.name}`)}, 5);`,
            `$output.writeFieldBegin(${tag(result)}, 0);`,
            `${c.write(result, `$value as ${c.type(result, true)}`)};`,
        );
    }
    write.push('$output.writeFieldStop();', '$output.leave();');
    const exceptions = m.exceptions.map((f) =>
        block(
            `if ($error instanceof ${c.ref(spec(f))})`,
            `$output.enter();\n$output.writeFieldBegin($rpc.Type.Struct, ${f.key});\n${c.write(spec(f), '$error')};\n$output.writeFieldStop();\n$output.leave();\nreturn true;`,
        ),
    );
    exceptions.push('return false;');
    return block(
        `[${quote(m.name)}]:`,
        [
            `oneway: ${m.oneway},`,
            block('read($input)', read.join('\n'), '},'),
            block(result.typeId === 'void' ? 'write($output)' : 'write($output, $value)', write.join('\n'), '},'),
            block(
                m.exceptions.length ? 'writeException($output, $error)' : 'writeException()',
                exceptions.join('\n'),
                '},',
            ),
        ].join('\n'),
        '} satisfies $rpc.ServerMethod,',
    );
}

/** A derived service inherits both client methods and server dispatch entries. */
function serviceFile(c: Codecs, s: Service): string {
    const declarations = [];
    if (s.extends) declarations.push(`import * as $base from ${quote('./' + s.extends.split('.').at(-1) + '.js')};`);
    declarations.push(
        `export const serviceName = ${quote(s.name)};`,
        block(
            `export interface Handler${s.extends ? ' extends $base.Handler' : ''}`,
            s.functions.map((m) => doc(m) + signature(c, m, false) + ';').join('\n'),
        ),
    );
    const members = ['declare readonly [$rpc.handlerType]: Handler;'];
    if (!s.extends)
        members.push(
            'protected readonly $channel: $rpc.RpcChannel;\nconstructor(channel: $rpc.RpcChannel) { this.$channel = channel; }',
        );
    members.push(...s.functions.map((m) => clientMethod(c, m)));
    declarations.push(
        doc(s) + block(`export class Client${s.extends ? ' extends $base.Client' : ''}`, members.join('\n\n')),
        ...s.functions.map((m) => readResult(c, m)),
    );
    const methods = s.functions.map((m) => serverMethod(c, m));
    if (s.extends) methods.unshift('...$base.methods,');
    declarations.push(
        block('export const methods: Readonly<Record<string, $rpc.ServerMethod>> =', methods.join('\n'), '};'),
        'export default { serviceName, Client, methods } satisfies $rpc.ServiceModule<Client>;',
    );
    return file(c, declarations);
}

/** Emit relative .js specifiers for NodeNext. */
function file(c: Codecs, declarations: string[]): string {
    const imports = ['// Generated by cloudpss-rpc. Do not edit.'];
    if (declarations.some((line) => line.includes('$rpc.')))
        imports.push("import * as $rpc from '@cloudpss/rpc/runtime';");
    for (const [name, alias] of c.imports)
        imports.push(`import * as ${alias} from ${quote('./' + name + '_types.js')};`);
    return [imports.join('\n'), ...declarations].join('\n\n') + '\n';
}

/** Render everything before writing files, reporting ambiguous flat output names. */
export function render(programs: Program[]): Map<string, string> {
    const files = new Map<string, string>();
    const names = new Set<string>();
    const add = (name: string, text: string) => {
        if (names.has(name.toLowerCase())) throw new Error(`Duplicate output file: ${name}`);
        names.add(name.toLowerCase());
        files.set(name, text);
    };
    const modules = new Map(programs.map((p) => [p.name, p]));
    for (const program of programs) {
        add(program.name + '_types.ts', typesFile(new Codecs(program, modules)));
        for (const s of program.services) add(s.name + '.ts', serviceFile(new Codecs(program, modules, true), s));
    }
    return files;
}
