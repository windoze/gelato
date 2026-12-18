export class EventEmitter {
  #listeners = new Map()
  #limit
  static defaultMaxListeners = 10
  #add(type, fn, first, once) {
    if (typeof fn !== "function") throw new TypeError("Expected a listener function")
    this.emit("newListener",type,fn)
    const list = this.#listeners.get(type) || []
    const handler = once ? Object.assign((...args) => {
      this.off(type,handler)
      return fn.apply(this,args)
    }, {listener:fn}) : fn
    if (first) list.unshift(handler)
    else list.push(handler)
    this.#listeners.set(type,list)
    return this
  }
  on(type,fn){ return this.#add(type,fn,false,false) }
  addListener(type,fn){ return this.on(type,fn) }
  once(type,fn){ return this.#add(type,fn,false,true) }
  prependListener(type,fn){ return this.#add(type,fn,true,false) }
  prependOnceListener(type,fn){ return this.#add(type,fn,true,true) }
  off(type,fn){
    const list=this.#listeners.get(type)
    if (!list) return this
    const index=list.findLastIndex(v=>v===fn || v.listener===fn)
    if (index>=0) {
      const [item]=list.splice(index,1)
      if (!list.length) this.#listeners.delete(type)
      this.emit("removeListener",type,item.listener || item)
    }
    return this
  }
  removeListener(type,fn){ return this.off(type,fn) }
  removeAllListeners(type){
    if (arguments.length) this.#listeners.delete(type)
    else this.#listeners.clear()
    return this
  }
  emit(type,...args) {
    const list=this.rawListeners(type)
    if (!list.length && type==="error") throw args[0] instanceof Error ? args[0] : new Error(String(args[0]))
    for (const fn of list) fn.apply(this,args)
    return list.length>0
  }
  rawListeners(type){ return [...(this.#listeners.get(type)||[])] }
  listeners(type){ return this.rawListeners(type).map(fn=>fn.listener||fn) }
  listenerCount(type,fn){ return fn ? this.listeners(type).filter(f=>f===fn).length : this.rawListeners(type).length }
  eventNames(){ return [...this.#listeners.keys()] }
  getMaxListeners(){return this.#limit ?? EventEmitter.defaultMaxListeners}
  setMaxListeners(limit){ this.#limit=limit;return this }
}
export const listenerCount = (emitter,type)=>emitter.listenerCount(type)
export const getEventListeners = (emitter,type)=>emitter.listeners(type)
export function once(emitter,type,{signal}={}){
  return new Promise((resolve,reject)=>{
    const cleanup=()=>{
      emitter.off(type,success)
      emitter.off("error",failure)
      signal?.removeEventListener("abort",abort)
    }
    const success=(...args)=>{cleanup();resolve(args)}
    const failure=error=>{cleanup();reject(error)}
    const abort=()=>failure(signal.reason)
    if (signal?.aborted) return abort()
    emitter.once(type,success)
    if (type!=="error") emitter.once("error",failure)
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
