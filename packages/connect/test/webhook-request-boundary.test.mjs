import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { createWebhookServer } from '../lib/webhook-body.js';

test('a chunked request that exceeds the raw body cap never reaches the webhook handler', { timeout: 4000 }, async t => {
  let calls=0;
  const server=createWebhookServer((req,res)=>{calls++;res.end('unexpected');},256);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const address=server.address();
  const result=await new Promise((resolve,reject)=>{
    const req=http.request({host:address.address,port:address.port,path:'/',method:'POST',headers:{'transfer-encoding':'chunked'},timeout:700},res=>{
      let body='';res.on('data',x=>body+=x);res.on('end',()=>resolve({status:res.statusCode,body}));
    });
    req.on('error',reject);req.on('timeout',()=>req.destroy(new Error('fixture timeout')));
    req.write('a'.repeat(150));req.write('b'.repeat(150));req.end();
  });
  assert.equal(result.status,413);
  assert.equal(result.body,'payload too large');
  assert.equal(calls,0);
});
