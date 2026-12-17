import { resolve, sep } from "node:path"

const { __gelatoFilename: filename, __gelatoFileUrl: fileUrl } = globalThis
delete globalThis.__gelatoFileUrl
export const URL = globalThis.URL

export function fileURLToPath(input) {
  const url = new URL(input)
  if (url.protocol !== "file:" || url.host || /%2f/i.test(url.pathname) ||
      (sep === "\\" && /%5c/i.test(url.pathname))) {
    throw new TypeError("Expected a local file URL without encoded path separators")
  }
  return filename("file://" + url.pathname)
}

export function pathToFileURL(input) {
  if (typeof input !== "string") throw new TypeError("Expected a filename")
  const path = resolve(input)
  const slash = input.endsWith(sep) && !path.endsWith(sep) ? sep : ""
  return new URL(fileUrl(path + slash))
}

export default { URL, fileURLToPath, pathToFileURL }
