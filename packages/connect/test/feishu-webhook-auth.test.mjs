import assert from 'node:assert/strict';
import { createHash, createCipheriv, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';

// Characterization of the adapter's webhook HTTP boundary. No credentials leave
// this process. The challenge assertions characterize an unfixed package-level
// SDK risk; they do not claim that autoChallenge verifies request signatures.
const key = Buffer.from('0123456789abcdef0123456789abcdef');
const secret = 'fixture-verification-token';
const appId = 'cli_fixture_only', appSecret = 'fixture-not-a-secret';
function cipher(text) {
  const iv = randomBytes(16), c = createCipheriv('aes-256-cbc', createHash('sha256').update(key).digest(), iv);
  return Buffer.concat([iv, c.update(text, 'utf8'), c.final()]).toString('base64');
}
function signedHeaders(value, bad = false, stamp = String(Math.floor(Date.now()/1000)), nonce = randomBytes(8).toString('hex'), encrypted = false) {
  // Unencrypted Feishu callbacks use the verification token with SHA-1;
  // encrypted callbacks use the encryption key with SHA-256.
  const signatureKey = encrypted ? key.toString('utf8') : secret;
  const given = createHash(encrypted ? 'sha256' : 'sha1').update(stamp+nonce+signatureKey+value).digest('hex');
  return {
    'content-type':'application/json', 'x-lark-request-timestamp':stamp, 'x-lark-request-nonce':nonce,
    'x-lark-signature': bad ? given.slice(0,-1)+(given.endsWith('0') ? '1' : '0') : given,
  };
}
const envelope = payload => ({schema:'2.0',header:{event_id:'evt_fixture',event_type:'im.message.receive_v1',token:secret},event:payload});
function message(text) {
  return {sender:{sender_id:{open_id:'ou_sender'}},message:{create_time:String(Date.now()),message_id:'om_fixture',chat_id:'oc_fixture',chat_type:'p2p',message_type:'text',content:JSON.stringify({text})}};
}
async function adapter(t) {
  const { FeishuAdapter } = await import(process.env.DSH_FEISHU_DIAGNOSTIC_MODULE ?? '../lib/channels/feishu/adapter.js');
  let delivered = 0;
  const a = new FeishuAdapter({appId,appSecret,transport:'webhook',verificationToken:secret,encryptKey:key.toString('utf8'),webhookPort:0,webhookPath:'/hook'});
  a.channel.on('message',() => { delivered++; });
  // The SDK's bot identity endpoint uses defaultHttpInstance, not the adapter's
  // client. Stub that single lookup so the fixture never sends a network call.
  a.channel.fetchBotIdentity = async () => ({openId:'ou_bot',name:'fixture'});
  const events=[];
  const invoke=a.channel.dispatcher.invoke.bind(a.channel.dispatcher);
  a.channel.dispatcher.invoke=async function(data){const result=await invoke(data);events.push({headers:data.headers,result});return result};
  t.after(async () => { await a.stop(); });
  await a.start();
  const {port} = a.server.address();
  async function post(body, invalidSignature = false, transport = {}) {
    const value = JSON.stringify(body);
    const headers={...signedHeaders(value,invalidSignature,transport.stamp,transport.nonce,Object.hasOwn(body,'encrypt')),...(transport.headers ?? {})};
    const req = request({host:'127.0.0.1',port,path:'/hook',method:'POST',headers});
    const responded = once(req,'response');
    // The server may reject and close early while the client is still writing
    // its deliberately large body. Do not turn a completed HTTP rejection into
    // an unrelated unhandled socket error; unexpected success still fails.
    req.on('error',()=>{});
    if (transport.chunked) { req.write(value.slice(0,10)); req.end(value.slice(10)); } else req.end(value);
    const [res] = await responded;
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    return {status:res.statusCode,body:Buffer.concat(chunks).toString(),headers};
  }
  return {a,post,deliveries:()=>delivered,events};
}

for (const kind of ['plaintext','encrypted']) {
  test(`the adapter does not return a challenge from a forged ${kind} request`, async t => {
    const {post,deliveries} = await adapter(t);
    const challenge = value => kind==='plaintext' ? {type:'url_verification',challenge:value,token:secret} : {encrypt:cipher(JSON.stringify({type:'url_verification',challenge:value,token:secret}))};
    const valid = await post(challenge('challenge-'+'a'.repeat(100)));
    const forged = await post(challenge('forged-challenge'),true);
    assert.equal(deliveries(),0);
    assert.equal(valid.status,200,kind);
    assert.notEqual(forged.status,200, `${kind}: HTTP ${forged.status} ${forged.body.slice(0,80)}`);
  });
}
test('the adapter refuses oversized webhook requests before invoking the SDK dispatcher', async t => {
  const {post,deliveries,events} = await adapter(t);
  const data = {type:'url_verification',challenge:'too-large',padding:'x'.repeat(2*1024*1024+1),token:secret};
  const response = await post(data,false,{headers:{'content-type':'application/json','content-length':String(2*1024*1024+1)},chunked:true});
  assert.equal(response.status,413);
  assert.equal(deliveries(),0);
  assert.equal(events.length,0,'the dispatcher did not receive the oversized HTTP body');
});
test('the adapter reaches normal SDK verification for a validly signed encrypted message and suppresses a duplicate delivery', async t => {
  const {post,deliveries,events} = await adapter(t);
  const data={encrypt:cipher(JSON.stringify(envelope(message('valid duplicate control'))))};
  const stamp=String(Math.floor(Date.now()/1000)),nonce=randomBytes(8).toString('hex');
  const first=await post(data,false,{stamp,nonce});
  assert.equal(first.status,200);
  assert.equal(events.length,1,'the signed event reached the SDK dispatcher');
  const validSignature=events[0].headers['x-lark-signature'];
  assert.equal(first.headers['x-lark-signature'],validSignature,'test used the same signature for the dispatched request');
  const received=deliveries();
  const second=await post(data,false,{stamp,nonce});
  assert.equal(second.status,200);
  assert.equal(deliveries(),received,'a replay with identical transport signature is not delivered twice');
});
