import net from "node:net"
import {Buffer} from "node:buffer"
const pem=value=>Array.isArray(value)?value.map(pem).join("\n"):value?.toString()
export function createSecureContext(opts={}){
  return {cert:pem(opts.cert),key:pem(opts.key),ca:pem(opts.ca),ALPNProtocols:opts.ALPNProtocols,servername:opts.servername,tls:true}
}
export class TLSSocket extends net.Socket {
  encrypted=true
  _secure(data){
    this.authorized=!!data.peer
    this.alpnProtocol=data.alpn||false
    this._session=data
  }
  getProtocol(){return this._session?.protocol?.replace("TLSv1_","TLSv1.")||null}
  getCipher(){return {name:this._session?.cipher,version:this.getProtocol()}}
  getPeerCertificate(){return this._session?.peer?{raw:Buffer.from(this._session.peer,"base64")}:{}}
}
export class Server extends net.Server {
  constructor(opts,listener){super({...opts,_tls:opts.secureContext||createSecureContext(opts),socketType:TLSSocket},listener)}
}
export const createServer=(opts,listener)=>new Server(opts,listener)
export function connect(...args){
  const opts=args.find(x=>typeof x==="object")||{}
  return new TLSSocket({_tls:opts.secureContext||createSecureContext(opts)}).connect(...args)
}
export default {TLSSocket,Server,createServer,connect,createSecureContext}
