#!/usr/bin/env node

import { runThrift } from './run-thrift.js';
import { generate } from '../dist/generator/cli.js';

try {
    process.exitCode = generate(process.argv.slice(2), runThrift);
} catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
}
