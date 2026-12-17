import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';

const encryptKey='a-different-encrypt-key';
const verificationToken='verification-for-non-encrypted-challenge';
const value=JSON.stringify({type:'url_verification',token:verificationToken,challenge:'probe'});
test('plaintext challenge uses the verification token even with an encrypt key, and unsigned callbacks are refused',{timeout:3500},async t=>{
 const {FeishuAdapter}=await import(process.env.DSH_FEISHU_AUTH_MODULE??'../lib/channels/feishu/adapter.js');
 const adapter=new FeishuAdapter({appId:'fixture',appSecret:'fixture',transport:'webhook',webhookPort:0,webhookPath:'/hook',verificationToken,encryptKey});
 adapter.channel.fetchBotIdentity=async()=>({openId:'fixture-bot'});
 t.after(()=>adapter.stop());
 await adapter.start();
 const address=adapter.server.address();
 const send=async signature=>{
  const stamp=String(Math.floor(Date.now()/1000)),nonce=randomBytes(8).toString('hex');
  const headers={'content-type':'application/json','x-lark-request-timestamp':stamp,'x-lark-request-nonce':nonce,'x-lark-signature':signature??createHash('sha1').update(stamp+nonce+verificationToken+value).digest('hex')};
  const req=request({host:address.address,port:address.port,path:'/hook',method:'POST',headers,timeout:900});
  req.on('error',()=>{});
  const response=once(req,'response');req.end(value);
  const [res]=await response;
  let reply='';for await(const chunk of res)reply+=chunk;
  return {status:res.statusCode,reply};
 };
 const valid=await send();assert.equal(valid.status,200,valid.reply);
 assert.equal(valid.reply,JSON.stringify({challenge:'probe'}));
 const forged=await send('00'.repeat(20));assert.notEqual(forged.status,200,'wrong signature must not echo a plaintext challenge');
});
