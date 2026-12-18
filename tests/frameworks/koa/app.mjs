import Koa from 'koa'
import {once} from 'node:events'
const app=new Koa()
app.on('error',e=>console.error(e.stack))
app.use(async ctx=>{ctx.body={ok:42,path:ctx.path,method:ctx.method}})
const s=app.listen(0,'127.0.0.1')
await once(s,'listening')
const resp=await fetch('http://127.0.0.1:'+s.address().port+'/test?foo=1')
console.log(resp.status,await resp.text())
s.close()
