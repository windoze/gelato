import {formatWithOptions,inspect} from "node:util"
export class Console {
  constructor(stdout,stderr=stdout){
    const opts=stdout?.stdout?stdout:{stdout,stderr}
    this._stdout=opts.stdout
    this._stderr=opts.stderr??opts.stdout
    if(!this._stdout?.write||!this._stderr?.write)throw new TypeError("Expected a writable stream")
    const timers=new Map(),counts=new Map()
    let indent=""
    const out=stream=>(...args)=>stream.write(indent+formatWithOptions(opts.inspectOptions??{},...args)+"\n")
    this.log=this.info=this.debug=out(this._stdout)
    this.error=this.warn=out(this._stderr)
    this.dir=(obj,opts)=>this.log(inspect(obj,opts))
    this.trace=(...args)=>this.error(new Error(formatWithOptions({},...args)).stack)
    this.assert=(value,...args)=>{if(!value)this.error("Assertion failed",...args)}
    this.group=this.groupCollapsed=(...args)=>{if(args.length)this.log(...args);indent+="  "}
    this.groupEnd=()=>{indent=indent.slice(2)}
    this.count=(name="default")=>{counts.set(name,(counts.get(name)??0)+1);this.log(name+": "+counts.get(name))}
    this.countReset=(name="default")=>counts.delete(name)
    this.time=(name="default")=>timers.set(name,performance.now())
    this.timeLog=(name="default",...args)=>this.log(name+": "+(performance.now()-timers.get(name)).toFixed(3)+"ms",...args)
    this.timeEnd=(name="default")=>{this.timeLog(name);timers.delete(name)}
  }
}
console.Console=Console
export const {log,info,error,warn,debug,trace,dir,assert,time,timeEnd}=console
export default console
