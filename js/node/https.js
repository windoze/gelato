import {Server as HttpServer,ClientRequest,Agent as HttpAgent} from "node:http"
import tls from "node:tls"
export class Agent extends HttpAgent {
  get protocol(){ return "https:" }
  get defaultPort(){ return 443 }
  createConnection(options,callback){ return tls.connect(options,callback) }
}
export const globalAgent = new Agent({keepAlive:true})
export class Server extends HttpServer {
  constructor(options,handler){
    if(!options?.key||!options?.cert)throw new TypeError("Expected PEM cert and key")
    super({tls:{key:String(options.key),cert:String(options.cert)}},handler)
  }
}
export const createServer=(options,fn)=>new Server(options,fn)
export function request(input,options,cb){
  if(typeof options==="function"){cb=options;options={}}
  return new ClientRequest(input,{agent:input?.agent??globalAgent,...options},cb,"https:")
}
export const get=(...args)=>request(...args).end()
export default {Agent,globalAgent,Server,createServer,get,request}
