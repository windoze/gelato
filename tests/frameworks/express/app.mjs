import express from 'express'
import {once} from 'node:events'
const app=express()
app.get('/items/:id',(req,res)=>res.status(201).json({id:req.params.id}))
const s=app.listen(0,'127.0.0.1')
await once(s,'listening')
const resp=await fetch('http://127.0.0.1:'+s.address().port+'/items/42')
console.log(resp.status,await resp.text())
s.close()
