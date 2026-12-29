# RPC 服务

[![npm](https://img.shields.io/npm/v/@cloudpss/rpc)](https://www.npmjs.com/package/@cloudpss/rpc)

面向 Node.js 的 Thrift RPC 客户端、服务端和 TypeScript 代码生成器。使用 TCP 或 TLS、Framed Transport、Binary Protocol 和多路复用服务，支持与使用相同协议的其他语言互通。

```bash
pnpm add @cloudpss/rpc
```

## 生成 TypeScript 接口

将 IDL 保存为 `rpc/example.thrift`。

```thrift
struct Entry {
  1: required binary value
  2: list<string> tags
}

service Store {
  Entry get(1: string key)
}
```

```bash
pnpm exec cloudpss-rpc -out ./src/thrift ./rpc/example.thrift
```

命令调用 Thrift 编译器递归解析 IDL，再从各模块的 JSON 生成 `example_types.ts` 和 `Store.ts`。将输出目录纳入项目的 TypeScript 编译范围。推荐在 ESM 项目中使用 `module: "NodeNext"`，生成的相对导入使用 `.js` 扩展名。

`cloudpss-rpc` 和 `thrift` 默认使用随包分发的编译器。在 macOS、Linux ARM64 等平台，可设置环境变量 `THRIFT` 指向本机的原生编译器，建议使用 0.25.0 的绝对路径。指定的编译器无法执行时，命令会直接报错。

```bash
THRIFT=/opt/homebrew/bin/thrift pnpm exec cloudpss-rpc -out ./src/thrift ./rpc/example.thrift
```

- `-out dir` 或 `--out dir` 直接写入目标目录，`-o dir` 写入 `dir/gen-nodejs`。默认输出到 `./gen-nodejs`。
- `-I dir` 添加 include 搜索路径，可重复使用。生成包含的模块时沿用原文件名，各模块与服务的输出文件名须唯一。
- 可以附加 `--gen markdown:suffix=md` 等原生生成目标。只需要原生编译器时，直接使用 `pnpm exec thrift`，例如 `pnpm exec thrift -r --gen rs ./rpc/example.thrift`。
- 生成的代码依赖 `@cloudpss/rpc/runtime`，发布 SDK 时请保留 `@cloudpss/rpc` 作为运行时依赖。

用 `InputOf<T>` 获取结构体的写入类型。生成器将输入类型保存在接口的可选 symbol 属性上，运行时对象不会添加该属性。IDL 可以同时定义 `Entry` 和 `EntryInput`。如果 IDL 已占用 `createEntry`、`readEntry` 或 `writeEntry`，对应的辅助函数名会加上 `$` 前缀。

```ts
import type { InputOf } from '@cloudpss/rpc';
import { createEntry, type Entry } from './thrift/example_types.js';

const input: InputOf<Entry> = { value: new Uint8Array([1, 2]) };
const entry: Entry = createEntry(input);
// entry.value 是 Buffer，entry.tags 是空数组。
```

结构体工厂和序列化器都支持通过类的 getter 提供字段值，包括嵌套结构体。每次转换只读取每个字段一次，getter 抛出的异常会传给调用方。内置的原型属性（如 `Object.prototype.toString`）不会被当作字段值。

## 服务端

```ts
import { createServer, type Handler } from '@cloudpss/rpc';
import * as Store from './thrift/Store.js';

const handler: Handler<Store.Client> = {
  get(key) {
    return { value: Buffer.from(key) };
  },
};

const server = createServer().route('store', Store, handler);
server.listen(4000, '127.0.0.1');
process.once('SIGINT', () => server.close());
```

`route` 支持同步和异步方法。每条连接最多并发处理 16 个请求。写缓冲区出现背压时，服务端暂停读取和后续响应编码，待套接字恢复可写后继续。关闭时等待已接纳的调用完成，包括 `oneway` 方法。服务端默认允许的最大请求帧为 128 MiB，可用 `createServer({ maxLength })` 调整。传入 `tls` 选项可创建 TLS 服务端。

## 客户端

```ts
import { createClient, type Client } from '@cloudpss/rpc';
import * as Store from './thrift/Store.js';

const client = createClient({ host: '127.0.0.1', port: 4000 });
try {
  const service: Client<Store.Client> = client.get('store', Store);
  const entry = await service.get('hello');
  console.log(entry.value.toString(), entry.tags);
} finally {
  await client.end();
}
```

同一连接可注册多个服务，按名称缓存。`client.get(Store)` 和 `server.route(Store, handler)` 使用 IDL 服务名 `Store`。若服务端注册名是 `store`，客户端也要显式传入 `'store'`。

- 普通 TCP 默认自动重连，`max_attempts` 默认为无限次，设为 0 可禁用重试。`retry_max_delay` 默认 5000 ms。TLS 使用 `tls: true` 或 Node.js TLS 连接选项，断线后不自动重连。
- `connect_timeout` 限制每轮连接的总耗时，包括握手、失败重试和等待，默认 0 表示不设期限。连接成功后清除该期限。设置了期限时，空闲超时从连接成功后开始计时。`timeout` 控制空闲超时事件，省略时沿用 `tls.timeout`。
- 已交给套接字的请求在断线时失败，写入可能已生效，客户端不会重放。排队但尚未发送的请求会在重连后按顺序发送。`oneway` 调用在请求交给套接字后完成。
- 客户端 `maxLength` 限制响应帧，默认上限为 2,147,483,647 字节。可按业务需要设更小的值。
- `end()` 停止重连，拒绝新调用并取消尚未发送的排队请求。已交给套接字的请求仍可接收响应，全部结束后再关闭连接。重复调用返回同一个 Promise。等待期间若对端断开，尚未收到响应的调用会失败。
- `end()` 没有内置等待期限。如果对端一直没有响应，可调用 `destroy()` 立即中止连接并拒绝所有未完成的调用。

## 从 0.6.0 迁移

1. 将 SDK 绑定生成命令从 `thrift --gen js:ts,es6,node,bigint` 切换到 `cloudpss-rpc`，重新生成所有依赖的 IDL。旧版 JS 绑定仍引用 npm `thrift`，不能直接混用。Rust 等其他语言继续使用原生 `thrift`。
2. 清理旧的生成文件及专用于绑定的 CommonJS 包边界，保留 IDL。把新文件放入 `rootDir`，由 `tsc` 生成 JS 和声明。若原来导出了 `./thrift-types/*.js`，将该导出映射到编译后的目录。确认没有其他直接引用后移除 `thrift` 和 `@types/thrift`。
3. 普通 struct 改用对象字面量和类型导入。`InputOf<Entry>` 表示可写入的数据，`Entry` 表示解码后的数据。要提前递归应用默认值和转换二进制字段时使用生成的工厂，例如把 `new GCOptions(options)` 改成 `createGCOptions(options)`。声明异常仍为 `Error` 子类，可以用 `instanceof` 判断。如果在异常中声明 `message`、`name` 或 `stack`，请使用字符串类型。
4. 移除自定义 `transport`、`protocol` 和对 Apache 连接内部字段的访问。调用使用 Promise，服务实现使用 `Handler<Service.Client>`。连接清理由 `end()` 统一处理。

| IDL                  | TypeScript 与运行时行为                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------- |
| `required`           | 写入和读取都检查缺失，允许显式空值如空数组、空二进制和空字符串                                                  |
| `optional`           | 省略时跳过写入，解码和工厂优先应用 IDL 默认值                                                                   |
| 未标记字段           | 输入可省略，输出补类型默认值，例如空数组。不能构造有限默认值的递归引用、含必填成员的嵌套结构及 union 引用可缺省 |
| `enum`               | 未标记且没有显式默认值的枚举字段和参数缺失时补 `0`，其类型包含 `0`。枚举本身只包含 IDL 声明的成员               |
| `binary`、`i64`      | 二进制接受 `Uint8Array` 及其子视图，读取返回 `Buffer`。64 位整数使用 `bigint`                                   |
| `list`、`set`、`map` | 分别使用数组、`Set` 和 `Map`。字符串键的 map 使用普通对象                                                       |
| `union`              | 读写时校验恰好一个成员有值，拒绝重复字段，未选中的成员不补默认值                                                |

## 开发

```bash
pnpm install
pnpm test
pnpm lint
```

`pnpm test` 构建运行时和生成器，重新生成示例，执行类型检查、协议、连接和命令行测试。更新随包分发的 Windows 和 Linux 编译器可运行 `./build/upgrade-bin.ps1`。

### 发布

```bash
pnpm version <patch|minor|major>
pnpm publish --registry https://registry.npmjs.org
```
