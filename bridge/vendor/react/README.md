# React 与 React DOM 19.3.1

此目录中的生产模块和许可证原样取自 npm 发布包，使用 MIT 许可证。构建通过 Rust 的 include_str! 内嵌所需源码。服务器使用 Web Streams 版本和传统的同步 HTML 渲染器。

更新时核对两个包的版本和 dist.integrity，更新 scripts/vendor_react.py 中的 SHA-512 以及相关测试和声明。执行下列命令重新提取并校验，不需要安装依赖。

~~~sh
npm pack --ignore-scripts react@19.3.1 react-dom@19.3.1
python3 scripts/vendor_react.py
~~~
