import { spawnSync } from 'node:child_process';
import { chmodSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * 优先运行 THRIFT 指定的原生编译器，否则使用随包分发的版本。
 * @param {string[]} args 编译器参数
 * @returns {number} 编译器退出码
 */
export function runThrift(args) {
    let { env } = process;
    let executable = env.THRIFT;
    if (executable) {
        // pnpm scripts 的 PATH 可能让 THRIFT=thrift 再次命中本包的入口。
        if (env.CLOUDPSS_RPC_THRIFT_PARENT === executable) {
            throw new Error('Recursive THRIFT command. Set THRIFT to the native Thrift compiler path.');
        }
        env = { ...env, CLOUDPSS_RPC_THRIFT_PARENT: executable };
    } else {
        executable = fileURLToPath(
            new URL(process.platform === 'win32' ? './thrift.exe' : './thrift', import.meta.url),
        );
        if (process.platform !== 'win32' && !(statSync(executable).mode & 0o111)) chmodSync(executable, 0o755);
    }
    const result = spawnSync(executable, args, { stdio: 'inherit', env });
    if (result.error) throw result.error;
    return result.status ?? 1;
}
