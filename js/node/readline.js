export function cursorTo(stream,x,y){return stream.write("\x1b["+(y==null?(x+1)+"G":(y+1)+";"+(x+1)+"H"))}
export const clearScreenDown=stream=>stream.write("\x1b[0J")
export const clearLine=(stream,dir)=>stream.write("\x1b["+(dir<0?1:dir>0?0:2)+"K")
import {EventEmitter} from "node:events"
import {StringDecoder} from "node:string_decoder"
export const moveCursor=(stream,x,y)=>stream.write((x?"\x1b["+Math.abs(x)+(x<0?"D":"C"):"")+(y?"\x1b["+Math.abs(y)+(y<0?"A":"B"):""))

export class Interface extends EventEmitter {
  constructor(input,output){
    super()
    if(input?.input)({input,output}=input)
    this.input=input
    this.output=output
    this.line=""
    const decoder=new StringDecoder()
    let cr=false
    this._data=chunk=>{
      for(const c of typeof chunk==="string"?chunk:decoder.write(chunk)){
        if(c==="\r"||c==="\n"){
          const text=this.line
          this.line=""
          if(!cr||c!=="\n")this.emit("line",text)
        }else this.line+=c
        cr=c==="\r"
      }
    }
    this._end=()=>{
      this.line+=decoder.end()
      if(this.line)this.emit("line",this.line)
      this.close()
    }
    input.on("data",this._data).once("end",this._end)
  }
  question(prompt,callback){this.output?.write(prompt);this.once("line",callback)}
  pause(){this.input.pause();return this}
  resume(){this.input.resume();return this}
  close(){
    if(this.closed)return
    this.closed=true
    this.input.off("data",this._data).off("end",this._end)
    this.pause()
    this.emit("close")
  }
}
export const createInterface=(...args)=>new Interface(...args)
const keySources=new WeakMap()
export function emitKeypressEvents(input,rl){
  if(keySources.has(input))return
  const decoder=new StringDecoder()
  const ondata=chunk=>{
    const text=typeof chunk==="string"?chunk:decoder.write(chunk)
    for(const sequence of text.match(/\x1b\[[ABCD]|[\s\S]/gu)??[]){
      const code=sequence.charCodeAt(0)
      const name=({"\r":"return","\n":"enter","\t":"tab"," ":"space","\x7f":"backspace","\x1b":"escape",
        "\x1b[A":"up","\x1b[B":"down","\x1b[C":"right","\x1b[D":"left"})[sequence]
      const ctrl=!name&&code>0&&code<27
      input.emit("keypress",sequence,{sequence,name:name??(ctrl?String.fromCharCode(96+code):sequence.toLowerCase()),
        ctrl,shift:/^[A-Z]$/.test(sequence),meta:false})
    }
  }
  keySources.set(input,ondata)
  input.on("data",ondata)
  rl?.once("close",()=>{input.off("data",ondata);keySources.delete(input)})
}
export default {cursorTo,moveCursor,clearScreenDown,clearLine,Interface,createInterface,emitKeypressEvents}
