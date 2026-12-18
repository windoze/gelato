import {Hono} from "hono"
const app=new Hono()
app.get('/hello/:name',c=>c.json({hello:c.req.param("name")}))
const s=Gelato.serve({port:0,hostname:"127.0.0.1",fetch:app.fetch})
try{const r=await fetch("http://127.0.0.1:"+s.port+"/hello/Gelato");console.log(r.status,await r.text())}finally{await s.stop()}
