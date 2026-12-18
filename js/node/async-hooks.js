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
export default {AsyncLocalStorage}
