# Gelato 的 Node-API 桥

`vendor/` 中的 `node_api{,_types}.h`、`js_native_api{,_types}.h` 和 `js_native_api_v8.{cc,h}` 来自 [Node.js v24.14.0](https://github.com/nodejs/node/tree/v24.14.0/src)，沿用 [MIT 许可](vendor/LICENSE)。V8 实现去掉了对 `env-inl.h` 和 `util-inl.h` 的依赖，使用当前已进入的 isolate。`js_native_api_v8_internals.h` 为本项目的适配层。宿主自行实现模块加载、Buffer、生命周期、异步任务、线程安全函数和 libuv 接口。

`v8/*.rsp` 与 scoop.v8 0.1.2 的 V8 配置对应。升级时使用各目标的 scoop-v8 SDK 核对 `defines.rsp`，同步更新构建脚本中的版本和摘要。扩展与宿主共用一份 V8。

每个运行线程的首次加载会创建独立的 libuv 循环。Scoop 的事件驱动器在所属线程进入 V8，非阻塞推进扩展循环，并在微任务结束后重新检查存活状态。生产线程只投递数据，JS 调用及 V8 句柄释放都在所属线程执行。关闭时先处理异步工作、清理钩子与引用终结器，再释放线程安全函数和环境。
