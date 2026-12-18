// 部分框架将 EventEmitter.prototype 混入可调用对象，不能依赖私有字段品牌检查。
const maps=new WeakMap(),limits=new WeakMap()
function listenersFor(obj){
  if(!maps.has(obj))maps.set(obj,new Map())
  return maps.get(obj)
}
function add(type, fn, first, once) {
    if (typeof fn !== "function") throw new TypeError("Expected a listener function")
    this.emit("newListener",type,fn)
    const list = listenersFor(this).get(type) || []
    const handler = once ? Object.assign((...args) => {
      this.off(type,handler)
      return fn.apply(this,args)
    }, {listener:fn}) : fn
    if (first) list.unshift(handler)
    else list.push(handler)
    listenersFor(this).set(type,list)
    return this
  }
export class EventEmitter {
  static defaultMaxListeners = 10
  on(type,fn){ return add.call(this,type,fn,false,false) }
  addListener(type,fn){ return this.on(type,fn) }
  once(type,fn){ return add.call(this,type,fn,false,true) }
  prependListener(type,fn){ return add.call(this,type,fn,true,false) }
  prependOnceListener(type,fn){ return add.call(this,type,fn,true,true) }
  off(type,fn){
    const list=listenersFor(this).get(type)
    if (!list) return this
    const index=list.findLastIndex(v=>v===fn || v.listener===fn)
    if (index>=0) {
      const [item]=list.splice(index,1)
      if (!list.length) listenersFor(this).delete(type)
      this.emit("removeListener",type,item.listener || item)
    }
    return this
  }
  removeListener(type,fn){ return this.off(type,fn) }
  removeAllListeners(type){
    const names=arguments.length?[type]:this.eventNames().filter(n=>n!=="removeListener").concat("removeListener")
    for(const name of names)for(const listener of this.rawListeners(name).reverse())this.off(name,listener)
    return this
  }
  emit(type,...args) {
    const list=this.rawListeners(type)
    if (!list.length && type==="error") throw args[0] instanceof Error ? args[0] : new Error(String(args[0]))
    for (const fn of list) fn.apply(this,args)
    return list.length>0
  }
  rawListeners(type){ return [...(listenersFor(this).get(type)||[])] }
  listeners(type){ return this.rawListeners(type).map(fn=>fn.listener||fn) }
  listenerCount(type,fn){ return fn ? this.listeners(type).filter(f=>f===fn).length : this.rawListeners(type).length }
  eventNames(){ return [...listenersFor(this).keys()] }
  getMaxListeners(){return limits.get(this) ?? EventEmitter.defaultMaxListeners}
  setMaxListeners(limit){ limits.set(this,limit);return this }
}
export const listenerCount = (emitter,type)=>emitter.listenerCount(type)
export const getEventListeners = (emitter,type)=>emitter.listeners(type)
export function once(emitter,type,{signal}={}){
  return new Promise((resolve,reject)=>{
    const target=typeof emitter.addEventListener==="function"&&typeof emitter.once!=="function"
    const cleanup=()=>{
      if(target){
        emitter.removeEventListener(type,success)
        signal?.removeEventListener("abort",abort)
        return
      }
      emitter.off(type,success)
      emitter.off("error",failure)
      signal?.removeEventListener("abort",abort)
    }
    const success=(...args)=>{cleanup();resolve(args)}
    const failure=error=>{cleanup();reject(error)}
    const abort=()=>failure(signal.reason)
    if (signal?.aborted) return abort()
    if(target)emitter.addEventListener(type,success,{once:true})
    else {
      emitter.once(type,success)
      if (type!=="error") emitter.once("error",failure)
    }
    signal?.addEventListener("abort",abort,{once:true})
  })
}
export async function* on(emitter,type,{signal}={}){
  const queue=[]
  let wake,error
  const receive=(...args)=>{queue.push(args);wake?.()}
  const fail=e=>{error=e;wake?.()}
  const abort=()=>fail(signal.reason)
  emitter.on(type,receive).on("error",fail)
  signal?.addEventListener("abort",abort)
  try {
    while (!signal?.aborted && !error) {
      if (queue.length) yield queue.shift()
      else await new Promise(resolve=>{wake=resolve})
    }
    throw error || signal.reason
  } finally {
    emitter.off(type,receive).off("error",fail)
    signal?.removeEventListener("abort",abort)
  }
}
Object.assign(EventEmitter,{EventEmitter,once,on,listenerCount,getEventListeners})
export default EventEmitter
