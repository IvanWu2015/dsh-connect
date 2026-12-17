import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { Readable } from 'node:stream';
import { createWebhookServer } from '../lib/webhook-body.js';

function request(server, method, body, headers={}) {
  const address=server.address();
  return new Promise((resolve,reject) => {
    const req=http.request({host:address.address,port:address.port,path:'/',method,headers,timeout:700},res=>{
      const chunks=[]; res.on('data',c=>chunks.push(c)); res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(chunks).toString()}));
    });
    req.on('error',reject); req.on('timeout',()=>req.destroy(new Error('test request timeout'))); req.end(body);
  });
}
function response() { return {statusCode:200,headers:{},headersSent:false,writableEnded:false,ended:null,setHeader(k,v){this.headers[k]=v;},end(value=''){this.headersSent=true;this.writableEnded=true;this.ended=value;},once(){}}; }

test('webhook guard rejects oversized bodies and methods before consuming dispatch bytes', {
  skip: process.env.DSH_OLD_WEBHOOK_ORACLE === '1',
},async t => {
  const called=[];
  const server=createWebhookServer((req,res)=>{called.push(true);res.end('dispatched');},1024);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  for (const [method,body,headers] of [
    ['POST',Buffer.from('hello '.repeat(190)),{'Transfer-Encoding':'chunked'}],
    ['POST',Buffer.alloc(1025),{'Content-Length':'1025'}],
    ['POST',Buffer.alloc(1024),{'Content-Length':'2048'}],
  ]) {
    const res=await request(server,method,body,headers);
    assert.equal(res.status,413,`${method} raw limit`);
  }
  assert.equal(called.length,0);
});

test('webhook guard runs dispatch after request bytes are complete and does not consume a partial event', async () => {
  let seen='';
  const server=createWebhookServer((req,res)=>{const parts=[];req.on('data',c=>parts.push(c));req.on('end',()=>{seen=Buffer.concat(parts).toString();res.end('ok');});},1024);
  // Exercise the handler callback directly because no socket is bound.
  const listeners=server.listeners('request');
  assert.equal(listeners.length,1);
  const req=Readable.from(['{"chunk":','"value"}']); Object.assign(req,{method:'POST',url:'/',headers:{}});
  const res=response();
  req.setTimeout=()=>req;
  listeners[0](req,res);
  await new Promise(resolve=>setTimeout(resolve,60));
  assert.equal(seen,'{"chunk":"value"}');
});
