import types from "node:util/types"
export {types}
export const {TextEncoder,TextDecoder}=globalThis
export function promisify(fn){
  if(fn[promisify.custom])return fn[promisify.custom]
  return function(...args){return new Promise((resolve,reject)=>fn.call(this,...args,(err,value)=>err?reject(err):resolve(value)))}
}
promisify.custom=Symbol.for("nodejs.util.promisify.custom")
export function callbackify(fn){
  return function(...args){
    const cb=args.pop()
    Promise.resolve(fn.apply(this,args)).then(v=>process.nextTick(cb,null,v),e=>process.nextTick(cb,e))
  }
}
export function inherits(child,parent){
  Object.setPrototypeOf(child.prototype,parent.prototype)
  child.super_=parent
}
export function isDeepStrictEqual(a,b,seen=new WeakMap()){
  if(Object.is(a,b))return true
  if(!a||!b||typeof a!=="object"||typeof b!=="object"||Object.getPrototypeOf(a)!==Object.getPrototypeOf(b))return false
  if(seen.has(a))return seen.get(a)===b
  seen.set(a,b)
  if(a instanceof Date)return +a===+b
  if(a instanceof RegExp)return String(a)===String(b)
  if(a instanceof Set||a instanceof Map)return a.size===b.size&&[...a.keys()].every(k=>b.has(k)&&(!(a instanceof Map)||isDeepStrictEqual(a.get(k),b.get(k),seen)))
  if(Array.isArray(a)&&a.length!==b.length)return false
  const keys=Object.keys(a)
  return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&isDeepStrictEqual(a[k],b[k],seen))
}
export function inspect(x,options={},seen=new Set()){
  if(typeof x==="string")return "'"+x.replaceAll("'","\\'")+"'"
  if(typeof x!=="object"||x===null)return String(x)
  if(x instanceof Error)return x.stack
  if(seen.has(x))return "[Circular]"
  if(typeof x[inspect.custom]==="function")return x[inspect.custom](options.depth??2,options,inspect)
  seen.add(x)
  const result=Array.isArray(x)?"[ "+x.map(v=>inspect(v,options,seen)).join(", ")+" ]":
    "{ "+Object.entries(x).map(([k,v])=>k+": "+inspect(v,options,seen)).join(", ")+" }"
  seen.delete(x)
  return result
}
inspect.custom=Symbol.for("nodejs.util.inspect.custom")
export function format(...args){
  let text=typeof args[0]==="string"?args.shift().replace(/%[sdifjoO%]/g,k=>{
    if(k==="%%")return "%"
    if(!args.length)return k
    const x=args.shift()
    if(k==="%s")return String(x)
    if(k==="%j"){try{return JSON.stringify(x)}catch{return "[Circular]"}}
    if(k==="%i")return parseInt(x,10)
    if(k==="%f")return parseFloat(x)
    return k==="%d"?Number(x):inspect(x)
  }):""
  return [...(text?[text]:[]),...args.map(v=>typeof v==="string"?v:inspect(v))].join(" ")
}
export const deprecate=(fn,message)=>{let warned=false;return function(...args){if(!warned){warned=true;process.emitWarning(message)}return fn.apply(this,args)}}
export function debuglog(name){
  const enabled=(process.env.NODE_DEBUG||"").toLowerCase().split(",").includes(name.toLowerCase())
  return Object.assign((...args)=>{if(enabled)console.error(name,format(...args))},{enabled})
}
export const formatWithOptions=(opts,...args)=>format(...args)
export const stripVTControlCharacters=s=>String(s).replace(/\x1b\[[0-9;]*[a-zA-Z]/g,"")
export const styleText=(_,s)=>String(s)
export function parseEnv(text){
  const result={}
  for(const line of text.split(/\r?\n/)){
    const match=/^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*?)\s*$/.exec(line)
    if(match)result[match[1]]=match[2].replace(/^(['"])(.*)\1$/,"$2")
  }
  return result
}
export default {debuglog,formatWithOptions,stripVTControlCharacters,styleText,parseEnv,types,TextEncoder,TextDecoder,promisify,callbackify,inherits,isDeepStrictEqual,format,inspect,deprecate}
