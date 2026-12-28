/** Schema emitted by the bundled compiler's non-merged JSON generator. */
export interface Named {
    /** IDL identifier. */
    name: string;
    /** Source documentation retained by the compiler. */
    doc?: string;
}

/** Container element details and qualified type references. */
export interface Spec {
    /** Lowercase IDL type, after typedef resolution. */
    typeId: string;
    /** A local identifier or an included module's qualified identifier. */
    class?: string;
    /** List or set element tag. */
    elemTypeId?: string;
    /** Details for nonprimitive elements. */
    elemType?: Spec;
    /** Map key tag. */
    keyTypeId?: string;
    /** Details for nonprimitive keys. */
    keyType?: Spec;
    /** Map value tag. */
    valueTypeId?: string;
    /** Details for nonprimitive values. */
    valueType?: Spec;
}

/** A declaration with a primitive tag or nested type specification. */
export interface Typed extends Named {
    /** Underlying IDL type. */
    typeId: string;
    /** Present for nonprimitive types. */
    type?: Spec;
}

/** Data field, argument, or declared exception. */
export interface Field extends Typed {
    /** Signed wire field ID, assigned by the compiler when implicit. */
    key: number;
    /** req_out denotes implicit requiredness. */
    required: 'required' | 'optional' | 'req_out';
    /** Resolved IDL default, missing when none was declared. */
    default?: unknown;
}

/** The compiler groups structs, exceptions and unions together. */
export interface Struct extends Named {
    /** Generate an Error subclass. */
    isException: boolean;
    /** Enforce exactly one selected member. */
    isUnion: boolean;
    /** Fields in declaration order. */
    fields: Field[];
}

/** One call and its result. */
export interface Method extends Named {
    /** Positional arguments in source order. */
    arguments: Field[];
    /** Nonzero result fields declared in throws. */
    exceptions: Field[];
    /** Calls without any reply. */
    oneway: boolean;
    /** Return tag, including void. */
    returnTypeId: string;
    /** Details for nonprimitive results. */
    returnType?: Spec;
}

/** A named service and its locally declared methods. */
export interface Service extends Named {
    /** Possibly qualified parent service. */
    extends?: string;
    /** Methods introduced by this service. */
    functions: Method[];
}

/** One compilation unit, before resolving include references. */
export interface Program extends Named {
    /** Directly included module names. */
    includes: string[];
    /** Enums with their compiler-assigned integer values. */
    enums: Array<Named & { members: Array<Named & { value: number }> }>;
    /** Alias declarations. */
    typedefs: Typed[];
    /** Constants after reference folding. */
    constants: Array<Typed & { value: unknown }>;
    /** All record declarations. */
    structs: Struct[];
    /** Services generating separate TypeScript modules. */
    services: Service[];
}

/**
 * Node 20's JSON.parse cannot expose the original token to a reviver.
 * Quote large integers before parsing, leaving strings, floats and exponents intact.
 * The generator converts these decimal strings according to the IDL type.
 */
export function parseProgram(source: string): Program {
    const tokens = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?/g;
    return JSON.parse(
        source.replaceAll(tokens, (token) => (/^-?\d{16,}$/.test(token) ? JSON.stringify(token) : token)),
    ) as Program;
}

/** Normalize simple tags and nested type specifications. */
export function spec(field: Typed): Spec {
    return field.type ?? { typeId: field.typeId };
}

/** Extract a container type parameter. */
export function child(type: Spec, part: 'key' | 'value' | 'elem'): Spec {
    const id = type[`${part}TypeId`];
    if (!id) throw new Error(`Missing ${part} type for ${type.typeId}`);
    return type[`${part}Type`] ?? { typeId: id };
}
