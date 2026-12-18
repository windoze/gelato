// 本地路径工具，按当前平台处理分隔符。
export const sep = globalThis.__gelatoPlatform === "win32" ? "\\" : "/"
export const delimiter = sep === "/" ? ":" : ";"
function path(value) {
  if (typeof value !== "string") throw new TypeError("Expected a string path")
  return sep === "/" ? value : value.replaceAll("/", sep)
}
function root(p) {
  const drive = sep === "\\" && /^[a-z]:\\/i.exec(p)
  return drive ? drive[0] : p.startsWith(sep) ? sep : ""
}
export function isAbsolute(value) { return !!root(path(value)) }
export function normalize(value) {
  const p = path(value)
  const prefix = root(p)
  const parts = []
  for (const part of p.slice(prefix.length).split(sep)) {
    if (part === "." || part === "") continue
    if (part !== "..") parts.push(part)
    else if (parts.length && parts.at(-1) !== "..") parts.pop()
    else if (!prefix) parts.push(part)
  }
  const result = prefix + parts.join(sep) || "."
  return p.endsWith(sep) && !result.endsWith(sep) ? result + sep : result
}
export function join(...values) { return normalize(values.map(path).filter(Boolean).join(sep)) }
export function resolve(...values) {
  let out = ""
  for (let i = values.length - 1; i >= -1; --i) {
    const part = path(i < 0 ? process.cwd() : values[i])
    if (!part) continue
    out = out ? part + sep + out : part
    if (isAbsolute(part)) break
  }
  const result = normalize(out)
  return result.length > root(result).length && result.endsWith(sep) ? result.slice(0,-1) : result
}
export function relative(from, to) {
  const a = resolve(from), b = resolve(to)
  if (root(a) !== root(b)) return b
  const x = a.split(sep).filter(Boolean), y = b.split(sep).filter(Boolean)
  let common = 0
  while (common < x.length && x[common] === y[common]) common++
  return [...Array(x.length - common).fill(".."), ...y.slice(common)].join(sep)
}
function trimmed(value) {
  let p = path(value)
  const n = root(p).length
  while (p.length > n && p.endsWith(sep)) p = p.slice(0,-1)
  return p
}
export function dirname(value) {
  const p = trimmed(value)
  return p.slice(0, Math.max(root(p).length, p.lastIndexOf(sep))) || "."
}
export function basename(value, suffix = "") {
  const p = trimmed(value)
  const name = p.slice(p.lastIndexOf(sep) + 1)
  return suffix && name.endsWith(suffix) ? name.slice(0,-suffix.length) : name
}
export function extname(value) {
  const name = basename(value)
  const dot = name.lastIndexOf(".")
  return dot < 1 || name === ".." ? "" : name.slice(dot)
}
export function parse(value) {
  const p = trimmed(value)
  const ext = extname(p)
  return {root: root(p), dir: p.includes(sep) ? dirname(p) : "", base: basename(p), ext, name: basename(p, ext)}
}
export function format({ dir, root, base, name = "", ext = "" }) {
  const file = base || name + (ext && !ext.startsWith(".") ? "." : "") + ext
  return dir || root ? join(dir || root, file) : file
}
export function toNamespacedPath(value) {
  if (sep === '/' || typeof value !== 'string' || !value) return value
  const full = resolve(value)
  if (/^[a-z]:\\/i.test(full)) return '\\\\?\\' + full
  return /^\\\\[^?.]/.test(full) ? '\\\\?\\UNC\\' + full.slice(2) : value
}
export const posix={toNamespacedPath,sep, delimiter, isAbsolute, normalize, join, resolve, relative, dirname, basename, extname, parse, format}

export const win32={...posix,sep:"\\",delimiter:";",
  isAbsolute:p=>/^(?:[A-Za-z]:[\\/]|[\\/])/.test(p),
  normalize:p=>normalize(p.replaceAll("\\","/")).replaceAll("/","\\"),
  join:(...items)=>win32.normalize(items.join("\\"))}
posix.posix=posix;posix.win32=win32
export default posix
