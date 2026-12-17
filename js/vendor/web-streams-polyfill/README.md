# web-streams-polyfill

使用 [web-streams-polyfill 4.5.1](https://www.npmjs.com/package/web-streams-polyfill/v/4.5.1) 的原始浏览器构建，按 [MIT 许可证](LICENSE) 分发。polyfill.js 来自 npm 包的 dist/polyfill.js，LICENSE 来自包根目录。无需在用户机器上安装 npm。

npm 发布包 web-streams-polyfill-4.5.1.tgz 的完整性值为

~~~text
sha512-pFmV/G8K9uKW3I3xx3vqpKYLBer7K1wZej5uU66zhtjzG1bfE6e+OHNxhmGb9UsXe+geX4/lndxJDgs7wbYO9g==
~~~

升级时在空目录内运行 `npm pack --ignore-scripts web-streams-polyfill@版本号`，核对 npm 发布的 SHA-512 后替换上述两个文件并更新版本记录。src/http.scoop 通过 includeStr 内嵌构建。js/streams.js 读取该版本的内部标记 `_disturbed` 来实现 Fetch 的 bodyUsed，升级时需复核该标记并运行 tests/live.py。
