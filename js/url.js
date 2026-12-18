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
  // Virtual module ids can contain NUL. Encode those ids without turning
  // them into filesystem paths (which must still reject NUL).
  if (path.includes("\0") && sep === "/")
    return new URL("file://" + encodeURI(path + slash).replaceAll("#", "%23").replaceAll("?", "%3F"))
  return new URL(fileUrl(path + slash))
}

export const URLSearchParams=globalThis.URLSearchParams
export function parse(text,query=false,slashes=false) {
  const absolute=/^[\w+.-]+:/.test(text)||(slashes&&text.startsWith("//"))
  const url=new URL(text,"http://localhost/")
  const pathname=absolute?url.pathname:text.split(/[?#]/)[0]
  return {protocol:absolute?url.protocol:null,slashes:absolute||null,host:absolute?url.host:null,
    hostname:absolute?url.hostname:null,port:url.port||null,hash:url.hash||null,auth:null,
    search:url.search||null,query:query?Object.fromEntries(url.searchParams):url.search?url.search.slice(1):null,
    pathname,path:pathname+url.search,href:text}
}
export function format(o){
  if(typeof o==="string")return o
  if(o instanceof URL)return o.href
  const host=o.host||(o.hostname?o.hostname+(o.port?":"+o.port:""):"")
  return (o.protocol||"")+(host?"//"+host:"")+(o.pathname||"")+(o.search||"")+(o.hash||"")
}
export const resolveUrl=(base,rel)=>new URL(rel,base).href
export {resolveUrl as resolve}
export default {URL,URLSearchParams,parse,format,resolve:resolveUrl,fileURLToPath,pathToFileURL}
