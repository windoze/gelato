const context=globalThis.__scoopContinuation
delete globalThis.__scoopContinuation
export class AsyncLocalStorage {
  #key=Symbol()
  getStore(){return context()?.get(this.#key)}
  disable(){this.#key=Symbol()}
  enterWith(value){context(new Map(context()).set(this.#key,value))}
  run(value,fn,...args){
    const prev=context()
    this.enterWith(value)
    try{return fn(...args)}finally{context(prev)}
  }
  exit(fn,...args){return this.run(undefined,fn,...args)}
  static bind(fn){const saved=context();return function(...args){
    const prev=context(saved)
    try{return fn.apply(this,args)}finally{context(prev)}
  }}
  static snapshot(){return this.bind((fn,...args)=>fn(...args))}
}
const hooks=new Set()
let next=1,active=1,trigger=0
export function createHook(callbacks){
  const hook={enable(){hooks.add(callbacks);return hook},disable(){hooks.delete(callbacks);return hook}}
  return hook
}
export const executionAsyncId=()=>active, triggerAsyncId=()=>trigger
export class AsyncResource {
  #id=++next
  #parent
  #store=context()
  #destroyed=false
  constructor(type,opts={}){
    this.#parent=typeof opts==="number"?opts:opts.triggerAsyncId??active
    for(const hook of hooks)hook.init?.(this.#id,type,this.#parent,this)
  }
  asyncId(){return this.#id}
  triggerAsyncId(){return this.#parent}
  runInAsyncScope(fn,receiver,...args){
    const prev=active,parent=trigger,store=context(this.#store)
    active=this.#id;trigger=this.#parent
    try{
      for(const hook of hooks)hook.before?.(active)
      return fn.apply(receiver,args)
    }finally{
      for(const hook of hooks)hook.after?.(active)
      active=prev;trigger=parent;context(store)
    }
  }
  emitDestroy(){
    if(!this.#destroyed){
      this.#destroyed=true
      for(const hook of hooks)hook.destroy?.(this.#id)
    }
    return this
  }
}
globalThis.__gelatoTimers(()=>hooks.size||context()?new AsyncResource("Timeout"):null)
delete globalThis.__gelatoTimers
export default {AsyncLocalStorage,AsyncResource,createHook,executionAsyncId,triggerAsyncId}
