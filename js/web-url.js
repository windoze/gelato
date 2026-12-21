((invoke) => {
  "use strict"
  function call(op,...args) {
    const {value,error} = JSON.parse(invoke(op,JSON.stringify(args)))
    if (error !== undefined) throw new TypeError("Invalid URL: "+error)
    return value
  }
  function string(value) {
    if (typeof value === "symbol") throw new TypeError("Cannot convert a Symbol to a string")
    return String(value).toWellFormed()
  }
  const pairs = new WeakMap(), owners = new WeakMap(), parts = new WeakMap()
  function required(count, n) {
    if (count < n) throw new TypeError("Missing required argument")
  }
  function list(params) {
    const data = pairs.get(params)
    if (!data) throw new TypeError("Invalid URLSearchParams receiver")
    return data
  }
  function changed(params) {
    const owner = owners.get(params)
    if (owner) parts.set(owner, call("url", owner.href, null, "search", params.toString()))
  }
  function encode(value) {
    return encodeURIComponent(value).replace(/[!'()~]/g, c=>"%"+c.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g,"+")
  }
  class URLSearchParams {
    constructor(init = "") {
      const data = []
      if (init != null && (typeof init === "object" || typeof init === "function")) {
        if (init[Symbol.iterator] != null) {
          for (const pair of init) {
            if (pair == null || typeof pair === "string" || typeof pair[Symbol.iterator] !== "function")
              throw new TypeError("Expected an iterable pair")
            const fields = Array.from(pair,string)
            if (fields.length !== 2) throw new TypeError("Expected exactly two values")
            data.push(fields)
          }
        } else for (const k of Object.keys(init)) data.push([string(k),string(init[k])])
      } else if (init != null) {
        pairs.set(this,call("urlParams",string(init).replace(/^\?/,"")))
        return
      }
      pairs.set(this,data)
    }
    get size() { return list(this).length }
    append(name,value) {
      required(arguments.length,2)
      list(this).push([string(name),string(value)])
      changed(this)
    }
    delete(name,value) {
      required(arguments.length,1)
      name=string(name)
      if (value!==undefined) value=string(value)
      pairs.set(this,list(this).filter(([k,v])=>k!==name || value!==undefined && v!==value))
      changed(this)
    }
    get(name) {
      required(arguments.length,1)
      name=string(name)
      return list(this).find(([k])=>k===name)?.[1] ?? null
    }
    getAll(name) {
      required(arguments.length,1)
      name=string(name)
      return list(this).filter(([k])=>k===name).map(([,v])=>v)
    }
    has(name,value) {
      required(arguments.length,1)
      name=string(name)
      if (value!==undefined) value=string(value)
      return list(this).some(([k,v])=>k===name && (value===undefined || value===v))
    }
    set(name,value) {
      required(arguments.length,2)
      name=string(name)
      value=string(value)
      const data=list(this)
      const i=data.findIndex(([k])=>k===name)
      if (i===-1) data.push([name,value])
      else {
        data[i][1]=value
        pairs.set(this,data.filter(([k],n)=>n===i || k!==name))
      }
      changed(this)
    }
    sort() {
      list(this).sort(([a],[b])=>a<b?-1:a>b?1:0)
      changed(this)
    }
    *entries() { for (let i=0;i<list(this).length;i++) yield list(this)[i].slice() }
    *keys() { for (const [k] of this.entries()) yield k }
    *values() { for (const [,v] of this.entries()) yield v }
    forEach(fn,ctx) {
      if (typeof fn!=="function") throw new TypeError("Expected callback")
      for (const [k,v] of this.entries()) fn.call(ctx,v,k,this)
    }
    toString() { return list(this).map(([k,v])=>encode(k)+"="+encode(v)).join("&") }
    get [Symbol.toStringTag]() { return "URLSearchParams" }
  }
  Object.defineProperty(URLSearchParams.prototype,Symbol.iterator,{value:URLSearchParams.prototype.entries,configurable:true,writable:true})

  const live = new WeakMap()
  // URL setters replace the parts record. Reuse one canonical HTTP parse,
  // keeping each instance's mutable URLSearchParams entirely separate.
  let lastHttp
  class URL {
    constructor(input,base) {
      required(arguments.length,1)
      input=string(input)
      if (base===undefined && lastHttp?.href===input) {
        parts.set(this,lastHttp)
        return
      }
      const parsed=call("url",input,base===undefined?null:string(base))
      if (base===undefined && input.length<=2048 && parsed.href===input &&
          (parsed.protocol==="http:" || parsed.protocol==="https:") &&
          !parsed.username && !parsed.password && !parsed.search && !parsed.hash)
        lastHttp=parsed
      parts.set(this,parsed)
    }
    static parse(input,base) {
      required(arguments.length,1)
      input=string(input)
      if (base!==undefined) base=string(base)
      try {return new URL(input,base)} catch {return null}
    }
    static canParse(input,base) {
      required(arguments.length,1)
      return URL.parse(input,base)!==null
    }
    get origin() {return parts.get(this).origin}
    get searchParams() {
      if(!live.has(this)) {
        const params = new URLSearchParams(this.search)
        live.set(this,params)
        owners.set(params,this)
      }
      return live.get(this)
    }
    toString() { return this.href }
    toJSON() { return this.href }
    get [Symbol.toStringTag]() { return "URL" }
  }
  for (const key of ["href","protocol","username","password","host","hostname","port","pathname","search","hash"]) {
    Object.defineProperty(URL.prototype,key,{
      enumerable:true,configurable:true,
      get(){return parts.get(this)[key]},
      set(value) {
        value=string(value)
        const updated=key==="href"?call("url",value):call("url",this.href,null,key,value)
        parts.set(this,updated)
        if ((key==="href"||key==="search") && live.has(this))
          pairs.set(live.get(this),call("urlParams",updated.search.slice(1)))
      }
    })
  }
  Object.assign(globalThis,{URL,URLSearchParams})
})(__gelatoNode)
