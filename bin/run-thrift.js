import { spawnSync } from 'node:child_process';
import { chmodSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * 运行随包分发的 Thrift 编译器。
 * @param {string[]} args 编译器参数
 * @returns {number} 编译器退出码
 */
export function runThrift(args) {
    const executable = fileURLToPath(
        new URL(process.platform === 'win32' ? './thrift.exe' : './thrift', import.meta.url),
    );
    if (process.platform !== 'win32' && !(statSync(executable).mode & 0o111)) chmodSync(executable, 0o755);
    const result = spawnSync(executable, args, { stdio: 'inherit' });
    if (result.error) throw result.error;
    return result.status ?? 1;
}
