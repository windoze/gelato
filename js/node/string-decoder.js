import {Buffer} from "node:buffer"
export class StringDecoder {
  constructor(encoding="utf8"){
    this.encoding=encoding.toLowerCase().replace("-","")
    if(this.encoding==="utf8")this.decoder=new TextDecoder("utf8",{ignoreBOM:true})
  }
  write(bytes){
    if(typeof bytes==="string")return bytes
    return this.decoder?this.decoder.decode(bytes,{stream:true}):Buffer.from(bytes).toString(this.encoding)
  }
  end(bytes){return (bytes?this.write(bytes):"")+(this.decoder?.decode()||"")}
}
export default {StringDecoder}
