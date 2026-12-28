import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { parseProgram } from './schema.js';
import { render } from './generate.js';

/** Keep the native compiler independent of the JS runtime and generated bindings. */
export function generate(args: string[], run: (args: string[]) => number): number {
    if (args.length === 0 || args.some((arg) => /^--?(?:help|h|version)$/.test(arg))) {
        if (!args.includes('-version') && !args.includes('--version')) {
            process.stdout.write(
                'cloudpss-rpc [-I dir] [-o dir | -out dir] [--gen markdown] file.thrift\nGenerates TypeScript bindings recursively. Use thrift for native generators only.\n',
            );
        }
        return run(args.length ? args : ['-help']);
    }
    const source = args.at(-1)!;
    const flags = ['-r'];
    const extra: string[] = [];
    let output = 'gen-nodejs';
    let nativeOutput: string[] = [];
    for (let i = 0; i < args.length - 1; i++) {
        const arg = args[i];
        const option = arg.replace(/^--/, '-');
        if (['-I', '-o', '-out', '-gen'].includes(option)) {
            if (++i >= args.length - 1) throw new Error(`Missing value for ${arg} or missing input file`);
            const value = args[i];
            if (option === '-I') {
                flags.push('-I', value);
            } else if (option === '-gen') {
                if (/^js(?::|$)/.test(value)) {
                    throw new Error('Use thrift --gen js for legacy JavaScript bindings.');
                }
                extra.push('--gen', value);
            } else {
                output = option === '-o' ? join(value, 'gen-nodejs') : value;
                nativeOutput = [option, value];
            }
        } else if (option !== '-r' && option !== '-recurse') {
            flags.push(arg);
        }
    }

    const temp = mkdtempSync(join(tmpdir(), 'cloudpss-rpc-'));
    try {
        const status = run([...flags, '--gen', 'json', '-out', temp, source]);
        if (status !== 0) return status;
        const programs = readdirSync(temp)
            .filter((file) => file.endsWith('.json'))
            .sort()
            .map((file) => parseProgram(readFileSync(join(temp, file), 'utf8')));
        if (!programs.length) throw new Error('Thrift did not produce any JSON schemas');
        const files = render(programs);
        mkdirSync(output, { recursive: true });
        if (extra.length) {
            const extraStatus = run([...flags, ...extra, ...nativeOutput, source]);
            if (extraStatus !== 0) return extraStatus;
        }
        for (const [name, content] of files) {
            if (basename(name) !== name) throw new Error(`Invalid output name ${name}`);
            writeFileSync(join(output, name), content);
        }
        return 0;
    } finally {
        rmSync(temp, { recursive: true, force: true });
    }
}
