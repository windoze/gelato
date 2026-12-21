# Gelato 的启动、UTF-8 和 HTTP 开销

2026-12-22 在 Apple M3 Ultra、macOS 27.3 arm64 上测量。基线为 Gelato `8284cf2` 的运行时代码、更新后的 Scoop 依赖和 `scoop.v8` 0.1.2。编译器使用 Scoop 0.1.4（`2eddc691`），引擎为 V8 14.6.202.34。全部使用 Release 构建。

短脚本主要耗时在进入 Gelato 之前。运行中的服务有两条关键路径。原生 HTTP 的 POST 在读取正文、转换 UTF-8 和恢复 JS 任务上花费较多时间。Express 的小响应受 Node 兼容层的多次写入和轮询间隔限制。仅升级 Scoop JSON 库对这两条路径的影响都很有限。

## 同机前后对比

基线使用 scoop.v8 0.1.2，改进版使用两个 0.1.3 包的发布源码。分别构建后交替运行 5 轮，取各轮中位数。微基准列出单次耗时，HTTP 列出吞吐量。由于 CPU 负载、调频和客户端也会影响结果，应在同一表内比较。

| 场景 | 基线 | 本次修改 | 变化 |
| --- | ---: | ---: | ---: |
| TextEncoder.encode | 3.796 µs | 1.620 µs | -57.3% |
| TextDecoder.decode | 5.695 µs | 1.306 µs | -77.1% |
| JSON.parse | 2.908 µs | 2.969 µs | +2.1% |
| JSON.stringify | 1.324 µs | 1.328 µs | +0.3% |
| 原生 GET 文本 | 42,781 请求/秒 | 44,918 请求/秒 | +5.0% |
| 原生 POST JSON 回显 | 16,337 请求/秒 | 18,840 请求/秒 | +15.3% |
| Express HTTP | 12,500 请求/秒 | 27,258 请求/秒 | +118.1% |
| Express HTTPS | 12,424 请求/秒 | 29,411 请求/秒 | +136.7% |

Express HTTPS 的 P50 延迟从 3.71 降到 1.58 ms，P99 从 10.15 降到 5.57 ms。服务进程的峰值 RSS 中位数从 241.4 降到 150.6 MiB。按饱和负载运行 5 秒，服务进程累计 CPU 时间从 7.58 增至 10.39 秒，按完成的请求数折算从每请求 120.8 降至 70.8 微秒。CPU 时间来自 wait4，包含启动与探测请求，多线程可超过墙钟时间。这里合并了桥接、缓冲区、HTTP 调度等多项改动。原生 GET 和 POST 重复请求同一路径，URL 复用的收益在频繁切换路径的服务上会更小。

测试机并非独占，第二轮期间 1 分钟系统负载从约 9 升至 38。该轮基线和改进版 POST 均出现明显降速，分别约 1,420 和 2,036 请求/秒。表中保留全部轮次。Express HTTPS 吞吐范围分别为 11,914–12,492 和 25,876–31,734 请求/秒，两组没有重叠。原生 GET 的范围重叠较大，暂不把 5% 的差值视为稳定提升。

使用 [Bun 的 Express 基准](https://github.com/oven-sh/bun/tree/main/bench/express)，Express 5.3.0，生产模式，响应包含自增的请求编号。HTTP 和 TLS 1.3 使用 wrk 4.2.0、5 个线程、50 个连接、每轮 5 秒。原生接口使用 oha，50 个连接，预热 1 秒，测 3 秒。两种客户端都在回环上请求并禁用压缩，先核对正文，再检查压测错误。JSON 与 UTF-8 使用文末的同一份数据，复用编码器和解码器，按批预热至至少 40 ms，校验返回值。

## 启动时间花在哪里

父进程用单调时钟测量从创建新进程到退出的时间，预热文件缓存后交替运行 21 轮。输出 `42` 的单行模块耗时中位数为 58.74 ms，执行 `--version` 也要 51.67 ms。版本命令在 [main.scoop](../src/main.scoop) 中提前返回，不创建 V8 实例。

另一份诊断构建在本地 C++ 静态构造函数和 Scoop 的 main 入口用同一时基打点。版本命令从父进程开始计时到构造函数约 31.41 ms，从构造函数到 main 约 19.64 ms，从 main 到父进程读到输出约 0.08 ms。第一段包含创建进程、系统加载以及该打点之前的初始化，还需要单独分析，不能全部归到动态链接器或编译器。

使用 `--enable-startup-stats` 测到 Scoop 在执行入口前的初始化耗时 19.32 ms。它与上面的第二段重叠。下表列出执行单行模块时各阶段的中位数。

| Scoop 启动阶段 | 毫秒 | 对应工作 |
| --- | ---: | --- |
| stackmaps | 7.39 | 注册并验证 85,472 条安全点记录 |
| code_and_types | 5.86 | 校验 6,313 个类型以及 12,338 个可调用项等 |
| collect_records | 4.94 | 收集 21 份映像的记录，排序、去重、建立地址索引 |
| storage_and_units | 0.86 | 静态存储和初始化单元 |
| eager_init | 0.30 | 执行 65 个提前初始化的单元 |
| loaded_images 和 runtime_init | 0.09 | 枚举映像及初始化运行时 |

对应的 Scoop 源码包括 [启动分段](https://github.com/scoop-lang/scoop/blob/2eddc691/runtime/src/startup.c)、[记录收集](https://github.com/scoop-lang/scoop/blob/2eddc691/runtime/src/image/records.c)、[类型检查](https://github.com/scoop-lang/scoop/blob/2eddc691/runtime/src/image/types.c) 和 [栈映射](https://github.com/scoop-lang/scoop/blob/2eddc691/runtime/src/image/stackmaps.c)。可以在链接阶段试验生成有序索引，比较运行时合并和重新排序的成本，并检查元数据冗余及重定位数量。保留必要的跨映像校验和 GC 正确性检查。当前测量没有单独拆分每个排序函数的耗时。

Gelato 侧用单调时钟从 `execute` 开始计时。单行模块到运行时关闭共 6.57 ms，其中创建 V8 约 1.33 ms，加载 Web Streams polyfill 约 1.14 ms，导入 CommonJS 引导模块约 1.96 ms。入口改为加载 Express 并创建应用时，入口模块导入从 0.17 增至 35.00 ms，涉及模块解析、文件读取、CommonJS 包装和执行。该数据不包括开始监听端口。对一个短命令，延迟加载 polyfill 的潜在收益低于优化进程及 Scoop 初始化。对框架冷启动，应另测模块图的加载与编译。

## 字符串、字节和持久句柄

[原桥接代码](https://github.com/scoop-lang/scoop-v8/blob/8916fc9/native/values.cpp) 的数字双参数调用有专门路径。字符串回调会先在 V8 中计算 UTF-8 长度、填充临时缓冲区，再由 Scoop 的 `String.fromUtf8` 验证并复制。旧版 Gelato 编码时还会构造字节数组，再用 `js.bytes` 创建 V8 缓冲区。反向路径经过持久引用、`copyBytes`、`String.fromUtf8Lossy` 和 V8 字符串构造。

用相同的 1,200 字节有效 UTF-8 负载，分别调用宿主回调和纯 Scoop 函数。各项是独立的计时实验，包含部分相同工作，不宜把各行相加。

| 操作 | 微秒/次，中位数 |
| --- | ---: |
| JS 调 Scoop 双数字回调 | 0.059 |
| JS 字符串进入 Scoop，只返回字节长度 | 3.250 |
| 将已有 Scoop 字符串返回给 JS | 1.318 |
| JS 视图进入 Scoop，复制字节并返回长度 | 0.302 |
| 已有 Scoop 数组通过 js.bytes 返回给 JS | 0.387 |
| 纯 Scoop 的 String.toByteArray | 0.040 |
| 纯 Scoop 的 String.fromUtf8 | 1.610 |
| 纯 Scoop 的 String.fromUtf8Lossy | 3.728 |

[本次工具链的 UTF-8 实现](https://github.com/scoop-lang/scoop/blob/2eddc691/sysroot/src/scoop.core/src/utf8_validation.scoop) 逐码点检查。宽松解码先遍历计算输出大小，再遍历一次写入。1,200 字节纯 ASCII 的严格及宽松解码也分别要 1.49 和 3.49 微秒。值得在底层库单独验证连续 ASCII 快速扫描、有效输入一次校验后整块复制、首次错误再转慢路径的收益。测试需覆盖截断、过长编码、代理码元和替换字符的数量。

在独立探针中对同一段文本做 32 批、每批 4,096 次编码，每批结束让出一次事件循环，不保存结果。旧路径在 336 次小 GC 后仍有 131,076 个活跃句柄。显式触发一次完整 GC，退出当前 V8 调用并清理释放队列后回到 3 个。带释放钩子的对象在 [Scoop 运行时](https://github.com/scoop-lang/scoop/blob/2eddc691/runtime/src/gc/allocation.c) 直接进入老年代，[scoop-v8](https://github.com/scoop-lang/scoop-v8/blob/8916fc9/native/runtime.cpp) 在所有者线程回收队列中的句柄。这里观察到的是延迟释放。直接在 V8 内转换的对照组在完整 GC 前只保留 4 个句柄，进程峰值 RSS 从 285 MiB 降至 63 MiB。以上数字只代表这个分配密集的实验。

Gelato 通过 `js.installUtf8Codec()` 在启动时安装 V8 函数，[JS 流实现](../js/streams.js) 保留分段、BOM、严格校验和其他编码的处理。无须让应用手动触发完整 GC。对于仍需跨语言传输的二进制数据，适合在绑定层继续评估回调局部的返回值，或用外部内存压力协助 GC 决策，避免把借用地址保留到回调结束后。

## 两条 HTTP 路径

### Gelato.serve

[监听线程](../src/listener.scoop) 在 Scoop HTTP 中解析请求，通过 [Exchange](../src/exchange.scoop) 和通道投递给 V8 所在线程。[HTTP 桥](../src/http.scoop) 设置请求属性和逐个头字段，调用异步 JS 处理器，等待 Promise，取回状态、响应头和字节或流。这里使用 `await(pump = false)`，由现有事件循环驱动 V8，没有每个请求都固定等待 1 ms 的步骤。

50 个持久连接下，旧版本返回预先编码的 1,200 字节约 39,246 请求/秒，改为 POST 字节回显约 22,304，文本回显约 16,667，JSON 回显约 15,790。请求正文的接收、跨线程传递和 JS 流消费已有明显成本。5,000 次 JSON POST 触发 10,051 次原生读取，通常一次读取数据、一次探测结束。[每次读取](../src/streams.scoop) 都要管理异步任务、Promise 和临时缓冲区。采样中 548/1,466 个主线程栈含 `s8_settle`，其中包含恢复后运行的 JS 代码，不能将整个比例解释为 Promise 自身的 CPU 时间。

同样的 5,000 次请求还产生 5,000 次 URL 宿主调用。单独构造一个简单 URL 约 4.08 微秒。此次优化复用一个无凭据、无查询串、无片段且长度受限的规范 HTTP URL 解析结果，各对象仍独立管理可变的查询参数。单块正文复用已复制的块。下一步可以为已知长度的小请求评估合并读取和结束通知，同时保留分块、取消、长度检查和流量控制。

[Request.json 和 Response.json](../js/http.js) 调用 V8 的 JSON.parse 和 JSON.stringify。Scoop 的生成器在构建时工作，类型化编解码的独立提速不会直接消除上述 I/O 和转换开销。

### Express 与 node:http

Express 使用 [node:http](../js/node/http.js) 和 [node:net](../js/node/net.js)。Rust 的 [Tokio 传输](../bridge/src/node/network.rs) 通过 [事件队列](../bridge/src/node/jobs.rs) 交给 [JS 轮询函数](../js/node/internal.js)。数据以 Base64 放进 JSON 消息。接收后 JS 查找头边界，再把头交给 Rust 解析。响应经过 Writable 队列、控制消息和写完成通知。TLS 也走这套队列。

原版每 5,000 次 Express 请求有 5,000 次头解析、5,000 次 ETag 摘要、15,000 次 write 和 15,000 次 written。每个响应包含头、正文和一个排在最后的空写。每批至多取 64 个事件，有数据时原先仍要等待 1 ms 才再次轮询。主线程 1,426 个采样中有 819 个停在系统 poll。相同小响应使用 node:http 约 10,744 请求/秒，Express 约 11,869，Gelato.serve 约 40,202。前两者的差异受负载波动影响，切换框架本身无法解释主要差距。

在同一份探针、同一个连接、相同动态正文下，原版中位延迟 3.88 ms，去掉空写后 2.60 ms，再合并头和正文后 1.29 ms。正式实现保留空写的队列顺序和回调，只在真正到达传输层时跳过零长度写入。隐式头和不超过 16 KiB 的第一块数据合并，显式 flush 和大响应保持独立写入。轮询每批后让出执行权，有数据时下一轮立即读取，空队列再退避。后续仍可研究由 Rust 在队列从空变为非空时唤醒事件循环、批量传输二进制数据，减少低并发等待和序列化开销。

## 复测方法

在构建过静态库的仓库中执行以下命令，可查看 Scoop 单个进程的初始化指标和 GC 统计。

```sh
scoop build . --release --locked --enable-startup-stats -o target/gelato-stats
target/gelato-stats --version
target/gelato-stats -e 'console.log(42)'
SCOOP_GC_STATS=1 target/gelato-stats -e 'const e=new TextEncoder(); for(let i=0;i<131072;i++)e.encode("a".repeat(1200))'
```

UTF-8 与 HTTP 使用下面的负载，按 UTF-8 写入时无结尾换行。纯 Scoop 测量预热至单批至少 30 ms，独立执行 7 轮，校验每批累计长度。分层 HTTP 用 oha 1.17.0、5 个客户端工作线程、50 个持久连接和 3 轮交错运行，每轮预热 0.5 秒后测量 2 秒。每次先验证状态和正文。使用 macOS sample 对保留符号的服务端计时 3 秒，主线程栈按包含该帧的样本计数，不跨线程合计。采样和调用计数单独执行。

```js
const text = JSON.stringify(Array.from({length: 16}, (_, id) => ({
  id, name: "测点-"+id+"🍨", active: id % 2 === 0, samples: [id, -id, 1024, 65536]
})))
```
