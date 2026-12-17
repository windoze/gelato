// 自动 JSX 运行时。用户可以通过 jsxImportSource 改用自己的实现。
export const Fragment = Symbol.for("gelato.fragment")

export function jsx(type, props, key) {
  const { key: propKey, ...rest } = props ?? {}
  return { type, props: rest, key: propKey ?? key ?? null }
}

export { jsx as jsxs, jsx as jsxDEV }

export function createElement(type, props, ...children) {
  if (!children.length) return jsx(type, props)
  return jsx(type, { ...props, children: children.length === 1 ? children[0] : children })
}

const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }
const escape = text => String(text).replace(/[&<>"']/g, ch => entities[ch])
const voidElement = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i

// 只渲染同步函数组件及普通 HTML。没有 DOM 或客户端事件绑定。
export function renderToString(node) {
  if (node == null || typeof node === "boolean") return ""
  if (Array.isArray(node)) return node.map(renderToString).join("")
  if (typeof node !== "object") return escape(node)
  const { type, props } = node
  if (type === Fragment || type === Symbol.for("react.fragment")) return renderToString(props.children)
  if (typeof type === "function") return renderToString(type(props))
  if (typeof type !== "string" || !/^[a-zA-Z][a-zA-Z0-9:.-]*$/.test(type)) {
    throw new TypeError("Expected a JSX element")
  }
  let html = "<" + type
  for (const [key, value] of Object.entries(props)) {
    if (key === "children" || key === "ref" || /^on/i.test(key) || value == null ||
        value === false || typeof value === "function") continue
    const name = key === "className" ? "class" : key === "htmlFor" ? "for" : key
    if (!/^[a-zA-Z_:][a-zA-Z0-9_:.-]*$/.test(name) || key === "dangerouslySetInnerHTML") {
      throw new TypeError("Unsupported JSX attribute " + key)
    }
    html += " " + name
    if (value !== true) html += '="' + escape(value) + '"'
  }
  html += ">"
  if (voidElement.test(type)) return html
  return html + renderToString(props.children) + "</" + type + ">"
}

export default { Fragment, createElement }
