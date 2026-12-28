#!/usr/bin/env node

import { runThrift } from './run-thrift.js';

process.exitCode = runThrift(process.argv.slice(2));
