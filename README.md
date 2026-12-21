# Gelato

Gelato 用 Scoop、V8 和 Oxc 运行本地 JavaScript、TypeScript、JSX、TSX 模块和 HTTP 服务。V8、Oxc、Oxc Resolver、包管理器、React、React DOM 服务端渲染器、辅助模块和启动脚本都编入单个可执行文件。安装依赖和运行应用无需另外安装 Rust、Node.js、npm、Bun 或 tsc。当前版本仅用于受信任的本地脚本。

[启动、UTF-8 与 HTTP 性能分析](docs/performance.md)记录了分段测量、底层开销和复测方法。

## 构建和运行

以下示例和 CI 使用 Scoop 0.1.4。构建还需要 Python 3.9+、Rust 1.98+（含 Cargo）和本机 C/C++ 工具链。macOS 和 Linux 还需 CMake、curl，Linux 使用 clang++-22。macOS ARM64、Linux x86-64 / ARM64（glibc）和 Windows x64（MSVC UCRT）使用同一套构建流程。

Scoop 从注册表获取 `scoop.v8` 和 `scoop.v8.asyncio` 0.1.3，以及当前平台的 V8 静态库。构建时，Scoop 根据 `Cone.toml` 的 `[build-dependencies]` 自动为宿主机编译 `scoop-codec-generator`，无需全局安装。

~~~sh
python3 scripts/build_oxc.py
# 以下命令使用 Bash。Linux 通过 C++ 链接驱动导出原生扩展所需的符号。
link=()
if [[ $(uname -s) == Linux ]]; then link=(--cxx "$PWD/scripts/gelato-cxx"); fi
scoop build . --release "${link[@]}" -o target/gelato
scoop test . --release "${link[@]}"
./target/gelato examples/hello/main.js
./target/gelato --licenses
~~~

在 Windows 上使用 `sco` 和 `python`，构建输出路径改为 `target/gelato.exe`。[构建脚本](scripts/build_oxc.py) 根据 `bridge/Cargo.lock` 编译 Oxc 静态库并收集第三方声明。修改 Rust 源码、原生扩展桥、依赖或内嵌辅助模块后先重跑构建脚本，再执行 `scoop build`。首次构建需要联网下载依赖。当前平台的编译和测试依赖都已缓存时，上述 Python 构建脚本和 Scoop 命令均可加 `--offline`。

发布时只需分发对应平台的可执行文件，V8 和 Oxc 等组件的许可声明已嵌入其中。应用自己的脚本和资源仍由应用提供。

在 Linux 上构建使用 glibc 和 LLVM 22。运行时系统需提供 glibc、libstdc++、libgcc_s、libm 和 libatomic。Scoop 事件循环依赖 io_uring，容器策略需允许 `io_uring_setup`、`io_uring_register` 和 `io_uring_enter`。可用以下命令核对构建产物的架构和系统库要求。

~~~sh
file target/gelato
ldd target/gelato
readelf --version-info -W target/gelato | grep -oE 'GLIBC(XX)?_[0-9.]+' | sort -Vu
~~~

[示例入口](examples/hello/main.js) 导入 [math.js](examples/hello/math.js)，调用加法函数，再等待 100 毫秒。

~~~js
import { add } from "./math.js"

console.log("Hello, Scoop!")
console.log(add(20, 22))
await new Promise(resolve => setTimeout(resolve, 100))
console.log("Done")
~~~

预期输出如下。

~~~text
Hello, Scoop!
42
Done
~~~

## 命令行

~~~sh
gelato install
gelato add clsx
gelato remove clsx
gelato app.js
gelato app.ts
gelato -e 'console.log(process.argv[1])' Hello
gelato -p 'require("node:path").basename(process.cwd())'
gelato run --no-cache app.tsx
gelato run app.mjs arg1 "two words"
gelato --help
gelato --version
~~~

- 入口路径相对于启动目录。脚本参数保存在只读的 Gelato.args 中，Gelato.version 是运行时版本。使用 gelato -- -example.js 运行以连字符开头的文件名。
- `-e` 或 `--eval` 在内存中运行 JavaScript 模块，`-p` 或 `--print` 计算并输出表达式。支持顶层 await、相对导入和 require。首个附加参数位于 `process.argv[1]`。脚本内的 `node -e` 和 `node -p` 也可使用这两个入口。
- 源码按 UTF-8 读取，支持 ES 模块和 CommonJS。相对导入从引用方目录查找，支持省略常见扩展名，也可传入绝对路径或本地 file:/// URL。静态导入与动态导入共享按规范文件 URL 建立的缓存，`import.meta.url` 返回该地址。文件模块还提供 `import.meta.filename`、`import.meta.dirname`、`import.meta.main` 和使用 ES 模块解析规则的 `import.meta.resolve()`。
- console.log、info 和 debug 写入标准输出，warn 和 error 写入标准错误。支持 setTimeout、clearTimeout、queueMicrotask 和顶层 await。入口完成后仍会执行未取消的定时器。
- 正常执行退出码为 0，脚本可通过 process.exitCode 指定退出码。脚本错误、未处理的拒绝或没有活跃任务的未完成顶层 await 返回 1。命令行用法错误返回 2。

模块源码同步读取，暂不支持远程模块加载。事件循环以定时器、进行中的网络操作、WebSocket、监听器和 V8 报告的后台工作为存活依据，单独的等待中 Promise 或 Atomics.waitAsync 不会保持进程运行。循环依赖中若顶层 await 等待同一组模块完成求值，程序会报告未完成的 await 及其位置。

## 初始化项目和运行脚本

~~~sh
gelato init my-app
cd my-app
gelato run
gelato run start
~~~

`init` 默认使用当前目录，也支持 `--name`、`-y` 和 `--yes`。它创建带有 `start` 脚本的私有项目，沿用已有的常用入口文件。没有入口时生成 `index.ts`。如果已经存在 `package.json`，命令会退出并保留原文件。

`gelato run` 列出最近项目中的脚本。`gelato run test -- "two words"` 按顺序运行清单中的 `pretest`、`test` 和 `posttest`，只给主脚本传入额外参数。第一条失败的命令会中止后续步骤，并将退出码交给调用方。缺少脚本时可用 `--if-present` 跳过。没有同名脚本的文件仍可通过 `gelato run app.ts` 运行，也可以直接用 `gelato app.ts`。

在 macOS 和 Linux 上，脚本由 `/bin/sh` 在脚本所属目录执行。子进程的 PATH 包含项目和祖先目录的 `node_modules/.bin`，以及指向当前可执行文件的临时 `gelato` 和 `node` 链接。对于本地链接的 JS 和 TS 命令，即使源文件没有执行权限，也会通过临时脚本运行，保留原文件权限。提供 `INIT_CWD`、`npm_package_json`、`npm_package_name`、`npm_package_version`、`npm_lifecycle_event` 等环境变量。调用操作系统命令时，仍需系统提供对应工具。

## 运行包命令和更新依赖

~~~sh
gelato x semver@7.7.2 -i minor 1.7.0
gelato add -D semver
gelato x --no-install semver -r '^1' 1.2.0 2.0.0
gelato update semver
gelato update --latest semver
~~~

- `x` 优先查找本地命令。指定包版本或未找到本地命令时，从仓库解析包并将依赖装入临时目录。运行结束删除临时目录，全局缓存可以复用。命令在原工作目录执行，不会为临时包修改项目清单或锁文件。一个包有多个命令时可以使用 `gelato x --package 包名 命令名 参数`。
- `--no-install` 仅使用本地已安装的命令。`--offline` 可以利用全局缓存完成临时安装。JS 和 TS 命令由当前 Gelato 执行。调用 `run` 或 `x` 会执行脚本或包中的代码，请只运行受信任的项目和包。
- `update` 不带包名时重新解析当前项目的依赖，指定包名时只刷新相应请求和必要的传递依赖。默认保留清单中的版本范围，精确版本仍锁在原版本。`--latest` 使用仓库的 latest 标签，并相应修改清单中的版本约束。可结合 `--offline`、`-w` 或 `--workspaces` 使用。

## Workspaces

根清单的 `workspaces` 可以是路径数组，也可以是带 `packages` 数组的对象。支持 `packages/*`、`apps/**` 和 `!packages/ignore` 等模式。成员名称必须唯一。兼容的本地版本优先，`workspace:*`、`workspace:^`、`workspace:~` 和 `workspace:^1.0.0` 等显式引用要求本地成员存在且版本匹配。

[示例项目](examples/workspaces/package.json) 中，`@shop/app` 引用 `@shop/menu` 的 TypeScript 源码。构建本项目后可以在 Gelato 仓库根目录执行以下命令，全程无需连接 npm。

~~~sh
cd examples/workspaces
../../target/gelato install --offline --frozen-lockfile
../../target/gelato run --workspaces check
../../target/gelato run -w @shop/app start
~~~

工作区共用根目录的 `gelato.lock`，锁定各成员的相对路径、版本和依赖。根目录 `node_modules` 链接到成员源码，兼容的外部依赖会提升，不同版本可同时安装在对应的成员目录。命令可以从成员目录启动，也可在根目录用 `-w 包名` 或 `--workspace 相对路径` 选择成员。比如 `gelato add -w @shop/app clsx` 只修改应用清单。`gelato run --workspaces check` 按依赖顺序串行执行各成员的脚本，遇到循环按名称打破平局。

## 安装 npm 依赖

安装器、npm 版本解析、HTTPS 客户端、摘要校验和解包代码都静态链接进 Gelato。以下命令在当前目录操作 `package.json`、`gelato.lock` 和 `node_modules`。新项目可以直接运行 `gelato add`，缺少清单时会创建带有 `private: true` 的 `package.json`。

~~~sh
gelato add react react-dom clsx
gelato add -D -E @types/react
gelato add 'is-odd@^3' 'menu@npm:clsx@2'
gelato install
gelato remove menu is-odd
~~~

| 命令或选项 | 行为 |
| --- | --- |
| `install` | 安装清单里的依赖，优先复用锁定版本，补齐新的请求。携带包名时等同于 `add`。 |
| `add <包> ...` | 安装一个或多个包，默认写入 dependencies，已存在的包沿用原分组。 |
| `-D, --dev`、`-O, --optional` | 将添加的包放入 devDependencies 或 optionalDependencies。 |
| `-E, --exact` | 写入解析出的确切版本。默认情况下，未给版本或使用标签时保存为 `^版本`，显式的版本和范围原样保存。 |
| `remove <包名> ...` | 删除直接依赖，重新计算安装树，清理不再需要的受管包。 |
| `install --production` | 不在磁盘安装仅开发时需要的包。锁文件仍覆盖开发依赖，首次生成时需要解析它们的元数据。 |
| `install --frozen-lockfile` | 要求锁文件存在、完整且匹配清单的依赖声明。禁止改写锁文件，缺少压缩包时可以按锁定地址下载。 |
| `--offline` | 完全禁止仓库请求。缓存不足或校验失败时退出并报告缺失的包。 |
| `--registry URL` | 使用指定的 npm 兼容仓库。默认值依次读取 GELATO_REGISTRY、npm_config_registry、NPM_CONFIG_REGISTRY，最后使用 `https://registry.npmjs.org/`。 |
| `--cache-dir DIR` | 指定全局缓存根目录，优先于 GELATO_CACHE_DIR。 |

### 试运行和离线重装

[安装示例](examples/packages/main.ts) 使用 `clsx` 和 `is-odd`，后者还依赖 `is-number`。仓库已附带[清单](examples/packages/package.json)和[锁文件](examples/packages/gelato.lock)。下面的命令从 Gelato 项目根目录开始执行，脚本预期输出 `menu-item odd`。

~~~sh
cd examples/packages
../../target/gelato install --frozen-lockfile
../../target/gelato main.ts
../../target/gelato install --frozen-lockfile --offline
~~~

建议将 `package.json` 和 `gelato.lock` 一起提交。CI 中使用 `--frozen-lockfile`。若构建机已经缓存了锁定的压缩包，可以再加 `--offline`。新机器也可以直接携带应用源码、运行所需的 `node_modules` 和单个 Gelato 可执行文件。

### 依赖版本和安装布局

- 支持普通包、作用域包、`npm:` 别名、dist-tags、精确版本、`^`、`~`、通配符、比较区间、连字符区间和 `||`。首次解析范围时选择最高的匹配版本，普通范围不选预发布版。之后相同请求优先复用锁文件中的结果。
- 直接依赖优先放在根目录。传递依赖尽量复用可见的兼容版本，根目录已被不兼容的版本占用时嵌套安装。支持循环依赖。缺少必需的 peer 时尝试补齐，已存在的 peer 不兼容时报告冲突。包声明为可选的 peer 不自动安装。
- 根据包的 `os`、`cpu` 条件跳过平台不匹配的可选依赖，仓库明确缺失的可选依赖记入锁文件。网络故障和完整性错误仍会中止安装。macOS 和 Linux 上会在对应的 `node_modules/.bin` 创建相对链接。第三方命令自身可能需要额外的运行环境。
- `gelato.lock` 是版本化的 JSON 文件。它保存根依赖声明、请求与确切版本的对应关系、各包的下载 URL、完整性摘要、依赖以及平台条件。安装路径在本机计算，锁文件不包含本机缓存路径。

### 缓存与安装保护

全局包缓存位于缓存根目录下的 `packages-v1`。默认根目录在 macOS 为 `~/Library/Caches/gelato`，Linux 为 `$XDG_CACHE_HOME/gelato` 或 `~/.cache/gelato`，Windows 为 `%LOCALAPPDATA%/Gelato/Cache`。元数据按仓库和包名区分，压缩包按内容摘要跨项目复用，每次解包前再次校验。没有锁文件的离线解析还需要相应的元数据。转译缓存和包缓存相互独立。

安装器先在项目内的临时目录校验归档、解包并检查包名和版本，再替换受管目录、清单及锁文件。替换失败时尝试回滚。受管包和命令记录在 `node_modules/.gelato-state.json`。同一缓存根目录下，对同一项目的操作串行执行。不要手动修改受管包中的文件。

仓库和压缩包使用 HTTPS，本机回环地址还允许 HTTP。安装器不执行生命周期脚本，拒绝归档中的越界路径、链接和特殊文件。当前支持 npm 仓库中的包和本地工作区，暂不处理 Git、本地路径依赖、私有仓库认证或需要安装脚本编译的原生扩展。Gelato 启动应用时不会自动下载缺失的包。

## npm 包与 CommonJS

Gelato 从引用方所在目录向上查找 `node_modules`。可以用 `gelato install` 安装依赖，也可以读取其他包管理器已经生成的目录。

下面的示例可以在一个已安装 `clsx` 的项目中保存为 `app.ts`，用 `gelato app.ts` 运行。

~~~ts
import { clsx } from "clsx"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
console.log(clsx("menu", { active: true }))
console.log(require.resolve("clsx"))
~~~

- 静态链接的 Oxc Resolver 处理普通包、作用域包、嵌套依赖、包自引用、`package.json` 的 `imports`、`exports` 和子路径模式。包的导出限制对 `import`、`import()` 和 `require()` 都有效。项目的 `tsconfig.json` 中的路径别名先于裸包名查找，`#` 开头的导入交给包的 `imports`。
- 条件导出使用 `gelato`、`node` 和对应的 `import` 或 `require` 条件，支持 `default` 回退。导出对象的键顺序决定匹配顺序。对 `react-dom/server` 使用 `workerd` 和 `edge-light` 条件选择 Web Streams 入口。没有 `exports` 时，ES 模块依次查找 `module`、`main`，CommonJS 查找 `main`，还支持目录的 `index` 文件。
- `.mjs` 使用 ES 模块，`.cjs` 使用 CommonJS。`.js` 遵循最近包的 `type`。未指定时根据模块语法和 CommonJS 变量判断，`node_modules` 内没有 ES 模块语法的普通脚本默认按 CommonJS 加载。
- [CommonJS 示例](examples/commonjs/main.cjs) 可用 `./target/gelato examples/commonjs/main.cjs` 运行。支持 `module.exports`、`exports`、`__filename`、`__dirname`、`module.require`、`require.main`、`require.resolve` 和 `require.cache`。循环依赖可读取已执行部分的导出，执行失败后再次加载会重试。
- 从 ES 模块导入 CommonJS 时，默认导出是 `module.exports`，可静态识别的属性和转导出提供命名导出快照。动态生成的键或运行中更新的属性请通过默认导出访问。`import data from "./data.json" with { type: "json" }` 与 `require("./data.json")` 共享同一对象，也允许省略 JSON 导入属性。
- 在 JS、TS 和 JSX 的 ES 模块中，未被局部声明覆盖的 `require` 自动绑定到当前文件，也可以显式使用 `createRequire(import.meta.url)`。同步加载 ES 模块返回命名空间，若模块显式导出 `"module.exports"` 则返回该值。依赖图包含顶层 `await` 时，`require` 会在执行前抛出 `ERR_REQUIRE_ASYNC_MODULE`，请改用 `await import(...)`。

## Node-API 与原生 npm 包

macOS ARM64 和 Linux glibc 的 x86-64、ARM64 版本可加载针对当前系统和架构预编译的 Node-API 扩展，支持到版本 10。用包的普通入口即可让它选择合适的二进制。也可直接使用 `require("./addon.node")`、ES 模块默认导入或 `process.dlopen(module, absolutePath)`。CommonJS 和默认导入共享模块缓存，Worker 各有独立的 V8 环境。动态库保持加载到进程结束。

~~~sh
gelato add @napi-rs/canvas
gelato -e 'const {createCanvas} = require("@napi-rs/canvas"); console.log((await createCanvas(32, 32).encode("png")).length)'
~~~

Gelato 的单文件包含 Node-API 桥和静态 libuv 1.51.0。用户项目中的 `.node` 及其系统依赖仍需随项目提供。扩展拥有宿主进程的权限，只能加载可信的包。暂不支持依赖 Node 私有 C++ ABI、NAN、直接链接 Node 的 V8 接口或必须执行安装脚本才能生成的扩展。Windows 保留 JS 运行时，尚未接入原生扩展加载器。

[桥接构建脚本](scripts/build_addons.py) 校验上游 V8 14.6.202.34 和 libuv 源码的 SHA-256，复用 `scoop.v8` 链入的 V8。可将 `SCOOP_V8_SDK` 指向同一版本和目标的 scoop-v8 SDK 目录，构建时会核对头文件版本和 ABI 宏。Linux 构建时使用上面的 `--cxx` 参数，以便从 ELF 动态符号表解析扩展调用。

## 开发时自动重启

~~~sh
gelato --watch examples/http/main.js
gelato run --watch --tsconfig tsconfig.json src/main.ts argument
~~~

在 macOS 和 Linux 上，`--watch` 用同一个可执行文件启动子进程，保留命令行参数和标准输入输出。它跟踪入口、加载的本地依赖、读取的 TypeScript 配置以及入口同目录的 package.json 和 tsconfig.json。短时间的连续保存会合并成一次重启。程序正常退出或报错后仍继续监听，修复语法错误后保存即可重试。按 Ctrl+C 停止监听并结束子进程。

`fs.watch` 与 `fs.promises.watch` 使用 macOS FSEvents 或 Linux inotify，支持递归目录、单文件原子替换、AbortSignal 和非持久监听。不同系统可能合并事件，同一次保存也可能触发多次通知。需要比较两次 stat 结果时可以使用 `fs.watchFile`，该接口仍按间隔轮询。

## React、TypeScript 和 Vitest

[示例项目](tests/frameworks/react-cli) 用 React 18.3.1、TypeScript 5.9.3、Vite 8.4.4 和 Vitest 5.1.2。将单文件 `gelato` 放入 PATH，进入项目目录即可运行。首次安装需要访问 npm，工具随项目依赖安装，无需全局安装 Node、tsc 或 Vite。

~~~sh
cd tests/frameworks/react-cli
gelato install --frozen-lockfile
gelato run dev
~~~

打开终端显示的地址，点击按钮后修改 `App.tsx` 中的 Scoops，检查计数是否保留。按 `q` 再回车退出 Vite，或用另一个终端在同一目录运行下列命令。

~~~sh
gelato run typecheck
gelato run test
gelato run test --pool=threads
gelato run test --environment=jsdom
gelato run test:coverage --coverage.provider=istanbul
gelato run test:coverage --coverage.provider=v8
gelato run build
gelato run preview
~~~

`build` 先执行 `tsc -b`，只有类型检查成功后才执行 `vite build`。生产文件在 `dist/`。Gelato 自身的 Oxc 转译仍只负责移除类型和转换 JSX。开发、构建和测试命令会继承显式设置的 `NODE_ENV`。通常应让它保持未设置，以便工具自行选择模式。

使用 `gelato run test:watch` 监听修改，按 `q` 退出。示例通过包脚本运行 Vitest，覆盖默认的 forks 进程池和 threads 线程池、React 服务端渲染、TS 模块、模拟模块、内联快照和定时器。暂未支持 vmForks 和 vmThreads。交互终端和进程间通信在 macOS 和 Linux 上实现。

[组件测试](tests/frameworks/react-cli/ui.test.tsx) 使用 React Testing Library 16.3.0，默认在 happy-dom 20.0.11 下运行。传入 `--environment=jsdom` 可切换到 jsdom 27.4.0。测试通过角色和名称找到按钮，点击后检查计数变化，并验证异步渲染、卸载及测试之间的清理。DOM 实现、测试工具和两个覆盖率提供方都由项目锁文件固定。

两种覆盖率提供方都能生成 text、JSON、LCOV 和 HTML 报告。下列命令在示例项目中验证函数覆盖率阈值。只渲染页面时，按钮的点击回调没有执行，覆盖率为 1/2，第一条命令退出码为 1。加入组件测试后达到 2/2，第二条命令退出码为 0。把 `v8` 换成 `istanbul` 可重复验证。

~~~sh
gelato run test:coverage App.test.tsx --coverage.provider=v8 --coverage.thresholds.functions=100
gelato run test:coverage App.test.tsx ui.test.tsx --coverage.provider=v8 --coverage.thresholds.functions=100
~~~

## Node.js 兼容接口

支持 `node:` 前缀和裸名称。ES 模块和 CommonJS 共享同一组内置模块。通过 `node:module` 的 `builtinModules` 和 `isBuiltin` 查询已提供的入口。当前实现覆盖下表中的常见用法，不能保证所有 Node 应用都能直接运行。

| 模块 | 已实现的主要能力 |
| --- | --- |
| module、path、url | createRequire、require.extensions、path/posix、toNamespacedPath、路径拼接与解析、URL、URLSearchParams、本地文件 URL 和路径互转 |
| process、os、perf_hooks | memoryUsage、kill、信号、beforeExit 与 exit、参数、环境变量快照、工作目录、标准输入输出、错误输出、退出码、进程与主机信息、totalmem、hrtime、performance.now、标记、测量和 PerformanceObserver |
| buffer、string_decoder | Uint8Array 派生的 Buffer、Blob、File、isAscii、isUtf8、UTF-8、十六进制、Base64、整数和浮点读写、跨块 UTF-8 解码 |
| fs、fs/promises | writeSync、statfsSync、异步文件读写、FileHandle、位置读写、分块读写流、目录遍历、元数据、链接、watch 与 watchFile，以及对应的常用同步接口 |
| events、timers、timers/promises | EventEmitter、once、异步事件迭代、定时器和可取消的延时 Promise |
| stream/web | 与全局 Web Streams 共享构造函数，包括 TextEncoderStream 和 TextDecoderStream |
| stream、stream/promises | Readable、Writable、Duplex、Transform、PassThrough、pipeline、finished、Web Streams 转换 |
| http、https | createServer、request、get、Agent、HTTP/1.1 请求和响应流、upgrade 事件与原始套接字，HTTPS 服务使用 PEM 证书与私钥 |
| crypto | SHA-1、SHA-256、SHA-384、SHA-512 摘要和 HMAC、timingSafeEqual、随机字节、UUID、getRandomValues、subtle.digest |
| assert、assert/strict、util、util/types、querystring | 常用断言、promisify、callbackify、格式化、类型判断及查询字符串编解码 |
| net、tls | TCP 服务与连接、双工流、半关闭、超时、TLS 客户端与服务端、PEM 证书与密钥、CA 和 ALPN |
| console、readline、vm | Console、终端按键事件、Script、createContext、constants.DONT_CONTEXTIFY、runInContext、runInNewContext、runInThisContext |
| child_process | fork、send、disconnect、spawn、exec、execFile、标准流、超时和信号，以及 spawnSync、execFileSync、execSync |
| worker_threads、v8 | 独立线程与 V8 实例、JS / TS 入口与 eval、workerData、parentPort、postMessage、terminate、进程内 MessageChannel 和 V8 值序列化 |
| inspector、inspector/promises | 进程内 Session、回调与 Promise、协议通知、Runtime、Debugger 和 Profiler 命令 |
| diagnostics_channel | channel、tracingChannel、订阅和 AsyncLocalStorage 绑定 |
| async_hooks、dns、zlib 等 | AsyncLocalStorage、AsyncResource、定时器钩子、lookup、createGzip 和 createGunzip 流及常用压缩接口 |

每个 V8 实例同时支持一个进程内 Inspector 会话，主线程与 worker 各自独立。调用 `session.connect()` 后用 `post()` 发送命令，结束时调用 `disconnect()`。事件循环在 JS 返回后派发命令。Vitest 的 V8 提供方通过 Profiler 采集精确覆盖率。没有开放调试端口，`inspector.url()` 返回 `undefined`，不支持远程附加调试器。

全局 `structuredClone()` 使用 V8 序列化，支持循环引用、Map、Set、类型化数组以及转移 ArrayBuffer。转移列表目前只接受 ArrayBuffer。

Web 全局对象包括 `Event`、`CustomEvent`、`MessageEvent` 和 `EventTarget`。监听器支持 `once`、`passive` 和用 `AbortSignal` 取消。WebSocket 和 AbortSignal 共用事件分发逻辑。

`fork` 在 Gelato 进程之间使用 Unix 套接字对。支持默认 JSON 和 `serialization: "advanced"`，后者可传递循环引用、BigInt 和类型化数组。编码后单帧上限为 128 MiB。协议不能直接与 Node 子进程互通，也不支持传递句柄。`execArgv` 可在子进程中读取，任意 Node 启动参数不会自动生效。

`vm.Script` 在当前 V8 实例中编译，可在独立上下文执行可信代码。它不提供安全隔离、执行超时、`breakOnSigint` 或 `SourceTextModule`。`async_hooks` 的生命周期回调覆盖显式 AsyncResource 和定时器。`syncBuiltinESMExports()` 同步 fs、timers 和 timers/promises 的内置导出。

HTTP/1.1 服务端可以用 `server.on("upgrade", (request, socket, head) => …)` 接手连接。客户端在 `http.request` 或 `https.request` 中设置 Upgrade 和 Connection 请求头，通过 `request.on("upgrade", (response, socket, head) => …)` 接收 101 应答。`head` 是 HTTP 头之后已读取的原始字节，交给上层协议时只消费一次。升级后由应用负责管理套接字。使用 `Gelato.serve` 的 WebSocket 服务仍调用 `server.upgrade(request)`。

异步文件操作交给阻塞线程池，TCP、TLS 和异步子进程接入静态链接的 Tokio。每个 V8 实例通过独立队列接收完成通知，取到事件后在下一个事件循环轮次继续读取，队列为空时按 1 到 8 毫秒退避。Node HTTP 客户端发送前会缓冲请求正文。普通请求的连接池由 fetch 管理，Agent 可以取消等待响应头的请求，尚不支持自定义连接池调度。TLS 客户端始终验证证书，测试自签名服务时请传入 `ca`。暂不支持通过 `rejectUnauthorized: false` 跳过验证、双向认证和 Unix 域套接字。

Worker 在独立的 Scoop 线程中执行，和主线程共用进程。消息经过 V8 序列化，支持循环引用、BigInt 和类型化数组。转移 ArrayBuffer 会分离发送端的缓冲区，接收端获得字节副本。暂不支持在线程间传递 MessagePort 或共享 SharedArrayBuffer。为兼容部分 npm 包的版本检测，`process.versions.node` 报告 `22.14.0`，真实版本使用 `process.versions.gelato` 查询。部分流、定时器、错误类型和事件顺序与 Node 有差异。完整 Web Crypto 仍未提供。

脚本可访问当前用户的文件与环境变量，也可启动子进程，只应运行可信代码。直接运行脚本且未指定 `NODE_ENV` 时默认为 `production`。通过 `gelato run` 启动的包命令和 `gelato x` 保留未设置状态。

## React 服务端渲染

[React 示例](examples/react/main.tsx) 无需安装依赖。第一条命令把页面输出到终端，第二条命令启动服务。在浏览器打开 `http://127.0.0.1:3000/?name=Alice` 可查看页面。

~~~sh
./target/gelato examples/react/main.tsx
./target/gelato examples/react/main.tsx 3000
~~~

~~~tsx
import { useState } from "react"
import { renderToReadableStream } from "react-dom/server"

function Page() {
  const [name] = useState("Gelato")
  return <h1>{name}</h1>
}

Gelato.serve({
  port: 3000,
  async fetch() {
    const stream = await renderToReadableStream(<Page />)
    return new Response(stream, { headers: { "content-type": "text/html; charset=utf-8" } })
  }
})
~~~

自动 JSX 转换默认使用 React。选择 `react-jsxdev` 时，React 在生产环境下使用可执行的 `jsx-runtime`，设置 `NODE_ENV=development` 可启用 `jsx-dev-runtime`。这两种转译结果分别缓存。优先解析项目自己的包，找不到对应包时使用内嵌的 React 和 React DOM 19.3.1 生产版本。可用入口包括 `react`、`react/jsx-runtime`、`react/jsx-dev-runtime`、`react-dom` 和 `react-dom/server`。如需指定版本，请同时安装版本匹配的 React 和 React DOM。内嵌版本的来源、校验和更新步骤见[第三方源码说明](bridge/vendor/react/README.md)。

服务端支持函数组件、Context、服务端可用的 Hooks、`renderToString`、`renderToStaticMarkup`、`renderToReadableStream` 和 Suspense。可以将返回的流直接交给 `Response`，也可等待 `stream.allReady`。内嵌版本不提供浏览器 DOM、客户端水合、React Server Components 或 Node 的 `renderToPipeableStream`。

## TypeScript、TSX 和 JSX

[示例](examples/typescript/main.tsx) 通过别名导入 JSX 组件，从 TypeScript 模块加载菜单，用 TSX 生成 HTML。无参数时输出 HTML，传入端口时启动 HTTP 服务。

~~~sh
./target/gelato examples/typescript/main.tsx
./target/gelato examples/typescript/main.tsx 3000
~~~

~~~sh
curl http://127.0.0.1:3000/
~~~

入口、静态导入和动态 `import()` 共用同一套加载流程。Gelato 按原始文件 URL 缓存模块实例，首次读取 .ts、.mts、.tsx 或 .jsx 时由 [Oxc 0.163.0](https://oxc.rs/docs/guide/usage/transformer/typescript) 生成 ES 模块，随后交给 V8 编译。普通 .js 和 .mjs 不做 TypeScript 转译。可以在 JS 和 TS 之间相互导入。类型、接口、泛型、枚举、命名空间、参数属性和受支持的装饰器可以直接使用。Oxc 按文件转译并报告语法错误，完整类型检查可在开发或 CI 中单独运行 `tsc --noEmit`。

- 优先加载指定的实际文件。本地 ES 模块省略扩展名时依次尝试 .ts、.tsx、.mts、.js、.jsx、.mjs、.cjs 和 .json，也支持目录下的 index 文件。不存在的 .js 可以回退到同名 .ts、.tsx 或 .jsx，.mjs 可以回退到 .mts，.jsx 可以回退到 .tsx。
- 声明文件 .d.ts 和 .d.mts 不能作为可执行模块。类型导入建议使用 `import type`。TypeScript 源文件转译为 ES 模块，暂不支持 .cts。
- 从文件所在目录向上查找最近的 tsconfig.json。也可以用 `--tsconfig path` 或 `--tsconfig=path` 为整个模块图指定配置。每个运行时内缓存目录查询结果，重新启动时读取新配置。

### tsconfig.json

支持注释、尾随逗号以及本地文件的 `extends`，多份基础配置按顺序合并。相对路径按定义它的配置文件所在目录解析。下面是一份可运行的配置，见[示例配置](examples/typescript/tsconfig.json)。

~~~json
{
  "compilerOptions": {
    "target": "ES2022",
    "jsx": "react-jsx",
    "jsxImportSource": "gelato:jsx",
    "paths": { "@ui/*": ["./components/*"] },
    "sourceMap": true
  }
}
~~~

| compilerOptions | 运行时行为 |
| --- | --- |
| target | 默认 ESNext，可用 Oxc 支持的 ES2015 及以上目标。部分降级操作使用内嵌的 Oxc 辅助模块。 |
| baseUrl、paths | 支持精确匹配、单个通配符和多个候选路径。优先精确匹配，否则选择前缀最长的模式。 |
| jsx | 默认 react-jsx，也支持 react-jsxdev、react。preserve 和 react-native 在交给 V8 前仍会执行自动 JSX 转换。 |
| jsxFactory、jsxFragmentFactory | 指定经典 JSX 的工厂及 Fragment 名称。经典模式默认使用 React.createElement 和 React.Fragment，由脚本提供对应变量。 |
| jsxImportSource | 指定自动运行时的模块前缀，默认 react。可以指定 gelato:jsx、本地路径、paths 映射或已安装的包。 |
| experimentalDecorators、emitDecoratorMetadata | 开启传统装饰器及元数据生成。需要 Reflect.metadata 时由应用提供实现。 |
| verbatimModuleSyntax、useDefineForClassFields | 控制纯类型导入的移除和类字段的转换。 |
| sourceMap、inlineSourceMap、inlineSources | 控制位置映射、内联映射和映射中是否包含源码。 |

其他面向类型检查、项目引用或编译输出目录的选项不会触发工程构建。tsconfig 的 extends 暂不支持包名。自动查找配置时到 node_modules 边界为止。

### 可选的轻量 JSX 运行时

在 tsconfig.json 中设置 `"jsxImportSource": "gelato:jsx"` 可沿用内嵌的轻量运行时。它提供 jsx、jsxs、jsxDEV、createElement、Fragment 和 renderToString。默认创建包含 type、props、key 的元素对象。renderToString 可以把同步函数组件、片段和基础 HTML 标签渲染成字符串，转义文本及属性值，忽略事件处理器。它不提供 React、Hooks、DOM、客户端水合或异步组件。

~~~tsx
import { renderToString } from "gelato:jsx"

function Hello({ name }: { name: string }) {
  return <h1>Hello, {name}!</h1>
}

console.log(renderToString(<Hello name="Gelato" />))
~~~

### Source Map 与转译缓存

默认生成 Source Map v3。终端错误和 JS 的 `error.stack` 会映射回原文件的行、列。通过 `Gelato.sourceMap(import.meta.url)` 读取当前模块的映射，没有映射时返回 null。设置 `sourceMap: false` 可关闭映射，`inlineSourceMap: true` 会生成并附加 data URL，`inlineSources: true` 会保留原始源码。正常运行不在项目旁生成 .js 或 .map 文件。

磁盘缓存保存转译后的 JS 和对应映射，独立于进程内的 V8 模块缓存。SHA-256 缓存键包含原始 URL、源码、编译选项、转译实现和 Cargo 依赖锁。写入使用同目录的临时文件和原子替换。条目校验失败会重新编译，磁盘不可写时仍能运行。缓存包含可执行代码，应使用仅自己可写的目录。可在进程结束后直接删除 transpile-v1 目录回收空间。

默认使用 XDG_CACHE_HOME/gelato，否则 macOS 使用 ~/Library/Caches/gelato，Linux 使用 ~/.cache/gelato，Windows 使用 LOCALAPPDATA/Gelato/Cache。使用 `GELATO_CACHE_DIR` 指定根目录，`GELATO_CACHE_DEBUG=1` 将命中情况打印到标准错误。使用 `--no-cache` 或 `GELATO_NO_CACHE=1` 完全关闭磁盘缓存。

~~~sh
GELATO_CACHE_DEBUG=1 ./target/gelato examples/typescript/main.tsx
./target/gelato run --no-cache --tsconfig examples/typescript/tsconfig.json examples/typescript/main.tsx
~~~

## HTTP 服务

[服务示例](examples/http/main.js) 默认监听本机 3000 端口。先启动服务，在另一个终端用 [Gelato 客户端](examples/http/client.js) 或 curl 访问。

~~~sh
./target/gelato examples/http/main.js
~~~

~~~sh
./target/gelato examples/http/client.js
curl 'http://127.0.0.1:3000/hello?name=Scoop'
curl -i -H 'Content-Type: application/json' -d '{"message":"你好"}' http://127.0.0.1:3000/echo
~~~

GET /hello 会返回带有名字的 JSON。POST /echo 会回显 JSON，无效的 JSON 返回 400，其他路径返回 404。示例接受一个端口参数，传 0 时会输出系统分配的地址。

同一进程也能同时运行客户端和服务器。

~~~js
const server = Gelato.serve({
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === "/hello") return Response.json({ message: "Hello, Gelato!" })
    return new Response("Not Found", { status: 404 })
  }
})

try {
  const response = await fetch(new URL("/hello", server.url))
  console.log(await response.json())
} finally {
  await server.stop()
}
~~~

### 服务生命周期

- Gelato.serve({ hostname, port, fetch, error, http2, tls, websocket }) 成功绑定后同步返回服务器对象。默认地址为 127.0.0.1，端口为 3000。hostname 可用 IP 地址或 localhost。传入 0.0.0.0 会监听所有 IPv4 接口。绑定失败时直接抛出异常。
- 通过 server.hostname、server.port 和 server.url 读取地址。fetch(request, server) 应返回 Response 或兑现为 Response 的 Promise。可选的 error(error) 可以接管处理异常，默认记录错误并向客户端返回 500。
- server.stop() 停止接收新连接，给正在处理的请求最多 3 秒完成。server.stop(true) 直接取消在途请求。两者都返回 server.closed 这个 Promise。在处理函数内发起关闭时应先返回响应，在处理函数外等待关闭完成。
- 每个监听器有一条 I/O 线程。所有 JS 处理函数在同一个 V8 线程上执行，可以并发等待网络或定时器。长时间的同步计算会阻塞其他处理函数。

### 请求和响应

- fetch(input, init) 接受 HTTP 或 HTTPS 地址、URL 对象或 Request。init 支持 method、headers、body、http2 和 redirect。重定向默认采用 follow，也可选 manual 或 error。HTTP 4xx 和 5xx 正常返回 Response，网络错误会拒绝 Promise。
- Request 和 Response 的正文支持字符串、ArrayBuffer 和类型化数组。使用 text()、json()、bytes() 或 arrayBuffer() 异步读取。非空正文只能消费一次，需要多次读取时请先 clone()。bodyUsed 表示是否已经消费。Response 提供 status、statusText、ok、url 和 redirected，也可用 Response.json() 与 Response.redirect() 创建响应。
- Headers 支持对象和键值对数组，以不区分大小写的方式查找字段。可用 getSetCookie() 单独读取每个 Set-Cookie。传输层管理 Host、Content-Length 和连接相关字段。
- 全局和 `node:url` 共享 URL、URLSearchParams。支持相对解析、国际化域名、IPv6、可写的 href、host、pathname、search、hash 等属性，以及 URL.canParse 和 URL.parse。
- `url.searchParams` 与 URL 双向同步。URLSearchParams 支持字符串、键值对序列和对象，保留重复键和迭代顺序，支持 append、set、delete、getAll、has、sort、forEach 和 size。作为请求或响应正文时按表单编码，未指定 Content-Type 时使用 `application/x-www-form-urlencoded;charset=UTF-8`。

## 流式 HTTP、WebSocket 和 TLS

[服务示例](examples/live/main.js) 在同一端口提供流式下载、上传计数和 WebSocket 回显。启动服务后，在另一个终端运行[客户端](examples/live/client.js)。

~~~sh
./target/gelato examples/live/main.js 3000
~~~

~~~sh
./target/gelato examples/live/client.js
curl -N http://127.0.0.1:3000/stream
curl --data-binary 'hello' http://127.0.0.1:3000/count
~~~

### HTTP/2 与协议选择

Gelato.serve 默认在同一端口接受 HTTP/1.1 和 HTTP/2。HTTPS 通过 ALPN 优先协商 h2，保留 HTTP/1.1 回退。明文 HTTP/2 需要客户端直接发送连接前言（prior knowledge），不处理 HTTP/1.1 的 h2c Upgrade。WebSocket 和 WSS 使用 HTTP/1.1 升级。设置 `Gelato.serve({ http2: false, ... })` 可以关闭 HTTP/2。

| fetch 或 new Request 的选项 | http 地址 | https 地址 |
| --- | --- | --- |
| 省略 http2 | HTTP/1.1 | 自动协商 HTTP/2 或 HTTP/1.1 |
| `http2: true` | 直接使用 HTTP/2 | 必须协商到 h2 |
| `http2: false` | HTTP/1.1 | HTTP/1.1 |

每种策略独立复用连接。服务器收到的 request.httpVersion 和 fetch 返回的 response.httpVersion 表示实际传输版本，取值为 `"1.0"`、`"1.1"` 或 `"2.0"`。同一条 HTTP/2 连接上的多个请求可以并发处理。服务端通过 HTTP/2 的 `:authority` 和 `:path` 还原请求 URL。

启动上面的服务后，运行[双工示例](examples/live/http2.js)。客户端先发送 hello，等收到 HELLO 再发送第二段，服务端用 TransformStream 逐块转换文本。最后两条命令适用于带 HTTP/2 支持的 curl。

~~~sh
./target/gelato examples/live/http2.js
curl --http2-prior-knowledge http://127.0.0.1:3000/protocol
curl --http1.1 http://127.0.0.1:3000/protocol
~~~

### Web Streams

提供 ReadableStream、WritableStream、TransformStream 及其控制器、默认读取器和写入器、ReadableStreamBYOBReader、ReadableStreamBYOBRequest、ByteLengthQueuingStrategy 和 CountQueuingStrategy。可以使用 ReadableStream.from、tee、pipeTo、pipeThrough 和异步迭代。写入器的 ready、desiredSize 和 closed 用于观察背压和完成状态。pipeTo 和 pipeThrough 接受 AbortSignal，可通过 AbortController 停止管道。

~~~js
const stop = new AbortController()
const response = await fetch("http://127.0.0.1:3000/stream")
await response.body
  .pipeThrough(new TextDecoderStream())
  .pipeThrough(new TransformStream({
    transform(text, controller) { controller.enqueue(text.toUpperCase()) }
  }))
  .pipeTo(new WritableStream({
    write(text) { console.log(text) }
  }), { signal: stop.signal })
~~~

网络正文是可读字节流。通过 `const reader = body.getReader({ mode: "byob" })` 获取读取器，用 `await reader.read(new Uint8Array(4096))` 提供缓冲区，读取返回值里的 value。输入缓冲区的所有权可能已转移。指定 `{ min: 1024 }` 这类最小读取量时，最后一次读取可能同时返回 done 和未满的 value，应先处理剩余字节。锁定读取器后，如需换用其他读取方式，先调用 reader.releaseLock()。流的读取、取消和管道消费会反映到 bodyUsed。

Web Streams 由随可执行文件内嵌的 [web-streams-polyfill 4.5.1](js/vendor/web-streams-polyfill/README.md) 提供。Gelato 额外提供 TextEncoderStream 和 TextDecoderStream。暂不支持跨工作线程转交流或 FormData。

### 按块读写

fetch 收到最终响应头就返回 Response。正文在 request.body 或 response.body 上提供，没有正文时为 null。可用 for await 迭代字节块，也可以用 getReader() 取得读取器，调用 read()、cancel() 和 releaseLock()。不再需要剩余数据时应调用 cancel() 释放连接。提前退出异步迭代也会取消读取。

~~~js
const response = await fetch("http://127.0.0.1:3000/stream")
const decoder = new TextDecoder()
for await (const chunk of response.body) {
  console.log(decoder.decode(chunk, { stream: true }))
}
const tail = decoder.decode()
if (tail) console.log(tail)
~~~

TextEncoder 支持 UTF-8 和 `encodeInto()`。TextDecoder 支持 UTF-8、UTF-16LE、UTF-16BE、Windows-1252、`fatal` 和 `ignoreBOM`。网络分块与字符或业务消息的边界可能不同。跨块解码时使用 stream 选项，最后再调用一次 decode()。

`fetch(url, {signal})` 支持 AbortSignal。取消会终止等待响应头的请求，响应头已到达时会中止仍在读取的响应流。`Request.clone()` 会跟随原请求的取消信号。

Request 和 Response 的构造函数可接收 ReadableStream 或异步可迭代对象，块可以是字符串、ArrayBuffer 或类型化数组。下面的处理函数逐块产生响应。

~~~js
function fetch(request) {
  let n = 0
  return new Response(new ReadableStream({
    async pull(controller) {
      await new Promise(resolve => setTimeout(resolve, 100))
      controller.enqueue("part " + (++n) + "\n")
      if (n === 3) controller.close()
    }
  }))
}
~~~

- ReadableStream 支持 start、pull、cancel、highWaterMark 和 tee()。写入端完成当前块后才会请求下一块。使用 pull 或异步生成器可以让昂贵的生产操作跟随下游速度。使用 clone() 或 tee() 后，较慢分支的未读数据会在内存中排队。
- 服务器默认限制上传为 8 MiB。通过 Gelato.serve 的 maxRequestBodySize 按字节调整。text()、json()、bytes()、arrayBuffer() 整体读取流时限制为 16 MiB。逐块读取响应可以超过这个上限。
- 显式设置 `http2: true` 可以双工传输，在上传结束前读取响应，取消响应也会停止上传。使用自动协商或强制 HTTP/1.1 时按半双工处理。半双工模式下，如果服务端在上传结束前返回 2xx，Gelato 客户端会拒绝该次 fetch，防止误报上传成功。流式正文无法自动重放。

### WebSocket

在 fetch 里检查路径及应用所需的权限，再调用 server.upgrade。成功申请升级时返回 true，握手由传输层验证。可传入 data、headers 和 protocol，data 会保留在服务端 socket.data 上。

~~~js
const server = Gelato.serve({
  port: 3000,
  fetch(req, server) {
    if (new URL(req.url).pathname === "/ws" && server.upgrade(req)) return
    return new Response("Upgrade required", { status: 426 })
  },
  websocket: {
    open(socket) { socket.send("ready") },
    message(socket, value) { socket.send(value) },
    close(socket, code, reason) { console.log(code, reason) }
  }
})
~~~

客户端用 new WebSocket("ws://127.0.0.1:3000/ws") 连接，支持 ws 和 wss。可用 onopen、onmessage、onerror、onclose 或 addEventListener 注册事件。服务端可在 websocket.protocols 中给出子协议偏好，也可定义 error 和 drain 回调。传输层处理分片和 Ping/Pong。

两端都可调用 send 和 close，读取 readyState、protocol 和 bufferedAmount。文本消息为字符串。二进制消息默认在客户端为 ArrayBuffer，服务端为 Uint8Array，可设置 binaryType 为 "arraybuffer" 或 "uint8array"。单条消息和每个连接的待发送数据各限制为 8 MiB，最多排队 64 条消息。发送队列已满时 send 抛出异常。

### HTTPS 和 WSS

向示例传入证书链及私钥路径，同一监听端口即提供 HTTPS 和 WSS。

~~~sh
./target/gelato examples/live/main.js 3443 ./cert.pem ./key.pem
~~~

~~~js
const server = Gelato.serve({
  port: 3443,
  tls: { certFile: "./cert.pem", keyFile: "./key.pem" },
  fetch(req) { return Response.json({ url: req.url }) }
})
~~~

证书链以叶证书开头，私钥需为匹配的未加密 PEM。也可以传 tls.cert 和 tls.key 的 PEM 文本。相对文件路径从启动目录解析。证书和密钥在绑定端口前加载，失败会抛出异常。客户端使用系统信任库，测试自签证书时需在测试客户端明确信任该证书。服务端使用 TLS 1.2 或 1.3，支持 h2 和 HTTP/1.1，暂未提供客户端证书认证。

### 证书热更新

文件配置默认启用 `tls.watch`。每次接受新 TCP 连接时检查证书链和私钥文件的大小、修改时间和状态变更时间。只有文件发生变化才重新读取并构建 TLS 上下文。更新两份文件期间如果恰好有连接到来，文件缺失、损坏或密钥不匹配时会保留上一次可用的证书并输出告警。文件再次改变后自动重试。空闲时没有后台轮询。

程序也可以从受信任的管理逻辑同步调用以下方法。传入完整配置可以换用另一对文件或内联 PEM 文本，无参数则重新加载当前配置。手动重载失败时抛出异常并保留旧配置。

~~~js
server.reloadTLS()
server.reloadTLS({ certFile: "./new-cert.pem", keyFile: "./new-key.pem", watch: false })
server.reloadTLS({ cert: certificatePEM, key: privateKeyPEM })
~~~

设置 `watch: false` 后只手动更新。内联 PEM 不检查文件变化。换证复用原监听端口，后续新连接使用新证书，已建立的 HTTP/1.1、HTTP/2 和 WSS 连接继续使用原会话。可用全新的 curl 进程验证新握手。

~~~sh
curl --http2 --cacert ./cert.pem https://127.0.0.1:3443/protocol
~~~

## 测试

~~~sh
# 按上面的构建步骤生成 target/gelato 后运行以下测试
python3 tests/cli.py target/gelato -v
python3 tests/cli_runtime.py target/gelato -v
python3 tests/typescript.py target/gelato -v
python3 tests/packages.py target/gelato -v
python3 tests/install.py target/gelato -v
python3 tests/commands.py target/gelato -v
python3 tests/node.py target/gelato -v
python3 tests/async_node.py target/gelato -v
python3 tests/frameworks.py target/gelato
python3 tests/frameworks.py target/gelato --vite8
python3 tests/native_addons.py target/gelato
python3 tests/http_runtime.py target/gelato -v
python3 tests/live.py target/gelato -v
python3 tests/development.py target/gelato -v
python3 tests/react_vite.py target/gelato
python3 tests/react_vite.py target/gelato --vite8
python3 tests/react_cli.py target/gelato
python3 tests/react_testing.py target/gelato --offline
~~~

`react_testing.py` 在独立目录中只复制一个可执行文件，从锁文件安装依赖，交叉验证两种 DOM 与两种覆盖率提供方、阈值退出码、TS 和 TSX 源码定位及未导入的文件。首次单独运行时省略 `--offline`。CI 加 `--compare-node`，用 Node 独立运行同一份 Vitest，比较原始文件中的语句、函数和分支位置与命中次数。Gelato 进程的 PATH 始终为空。

`react_cli.py` 在空 PATH 下从锁文件安装，执行类型检查、增量构建、引入类型错误并修复，检查生产预览的 gzip 内容、开发依赖预构建、热更新、Vitest 两种进程或线程模式、失败后重跑、信号退出、端口释放及终端模式恢复。传入 `--browser` 还会点击真实页面并检查两次更新后计数保持不变。

框架测试从固定的 `gelato.lock` 安装真实 npm 包，将单文件程序复制到临时目录并清空 PATH。首次运行需要访问 npm registry，缓存齐全后可加 `--offline`。Express 5.3.0 和 Koa 3.3.1 通过 HTTP 回环请求检查路由与 JSON，Hono 5.0.3 通过 `Gelato.serve` 接收请求。Vite 4.5.14 通过项目依赖中的 esbuild 执行 TypeScript 转换、打包和开发服务器测试，使用默认的 HMR 和依赖预构建设置。Vite 8.4.4 通过 Rolldown 加载原生扩展。

`tests/native_addons.py` 编译独立 C 扩展，检查真实 libuv 定时器、跨线程回调、Worker、清理钩子和无效 ABI。再用锁定的 @napi-rs/canvas 编码 PNG、@swc/core 转换 TypeScript、@node-rs/argon2 计算哈希、Lightning CSS 压缩样式，以及 Rolldown 运行异步插件并生成代码。

[React 示例](tests/frameworks/react-vite) 使用 React 18.3.1、React DOM、Vite 4.5.14 和 @vitejs/plugin-react 4.3.4。可在示例目录运行 `gelato install --frozen-lockfile` 和 `gelato dev.mjs`，访问打印出的本机地址，点击计数按钮后编辑 App.jsx。这里由 Vite 监听源码并推送更新，无需额外启动 `--watch`。esbuild 来自应用的 npm 依赖。

`tests/react_vite.py` 在临时项目中执行生产构建、检查预构建产物并通过 WebSocket 验证更新和重连。加 `--vite8` 会用 [Vite 8 依赖](tests/frameworks/react-vite8) 和 @vitejs/plugin-react 6 运行同一项目。加 `--browser` 可验证生产页面的点击交互和开发时的 React 状态保留。可在 Python 虚拟环境中安装浏览器测试工具。

~~~sh
python3 -m pip install playwright==1.58.0
python3 -m playwright install chromium
python3 tests/react_vite.py target/gelato --browser
python3 tests/react_vite.py target/gelato --browser --vite8
python3 tests/react_cli.py target/gelato --browser
~~~

[GitHub Actions](.github/workflows/ci.yml) 在 macOS arm64、Linux x86_64 和 Linux arm64 上构建和测试。每个平台都会检查动态库依赖，在空 PATH 下验证单文件执行并上传可执行文件与 SHA-256 校验值。macOS 还会执行 Chromium 测试。下载后解压，在同目录运行 `shasum -a 256 -c gelato.sha256` 并执行 `chmod +x gelato`。

命令测试会清空 PATH，验证内联模块、脚本生命周期、参数转义、临时运行、离线缓存、工作区链接与更新。Node 接口测试涵盖 ESM 与 CommonJS 共享内置模块、标准输入输出、管道与定时器、文件、Buffer、哈希、事件、子进程、流和 HTTP 客户端及服务端。

包管理测试使用本机回环仓库和隔离的临时目录，覆盖安装、修改清单、版本冲突、锁文件、离线重装、并发缓存、归档校验和独立可执行文件。包加载测试覆盖条件导出、嵌套依赖、CommonJS 循环、跨模块格式互操作、JSON、React Hooks、Suspense 和无外部依赖的单文件执行。TypeScript 测试覆盖混合模块、JSX 运行时、配置继承、别名、装饰器、堆栈映射、缓存失效、并发写入和单文件运行。Scoop 测试覆盖模块身份、中文和空格路径、参数和定时器。Python 测试用独立的临时目录启动真实的可执行文件，核对输出、退出码、异步顺序和错误诊断。HTTP 集成测试只使用本机回环地址和系统分配的端口，覆盖与 Python 客户端、服务器的互操作，以及同进程并发请求、异常处理、大小限制和关闭行为。

流式与 WebSocket 测试包含双向分块握手、17 MiB 响应、取消、分片文本、二进制、子协议和关闭握手。Web Streams 测试覆盖 BYOB、背压、锁、分支、管道取消、错误传播和跨块 Unicode 编解码。HTTP/2 互操作测试需要 Node.js 18 或更新版本，使用内置 http2 客户端验证明文与 TLS 多路复用、协议协商、证书指纹、自动及手动更新、错误回退和旧会话保留。TLS 测试还需要 PATH 中的 openssl 命令，证书与密钥只在临时目录内生成并自动清理。运行 Gelato 本身无需这些测试工具。
