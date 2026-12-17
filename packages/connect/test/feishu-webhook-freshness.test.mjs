import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {verifyWebhookSignature} from '../lib/channels/feishu/webhook-auth.js';

test('Feishu verifier enforces its callback timestamp window',()=>{
  const stamp='1700000000',nonce='nonce-fixture';
  const raw=Buffer.from(JSON.stringify({schema:'2.0',event:'probe'}));
  const encrypted=Buffer.from(JSON.stringify({encrypt:'ciphertext'}));
  const signed=(raw,delta,token,algorithm,key)=>({
    'x-lark-request-timestamp':String(Number(stamp)+delta),'x-lark-request-nonce':nonce,
    'x-lark-signature':createHash(algorithm).update(String(Number(stamp)+delta)+nonce+key).update(raw).digest('hex'),
  });
  const plain=delta=>signed(raw,delta,'verification-token','sha1','verification-token');
  const old=Number(stamp)*1000,realNow=Date.now;
  try {
    Date.now=()=>old;
    assert.equal(verifyWebhookSignature(plain(0),raw,'verification-token',undefined),true,'fixture signature did not use configured token');
    assert.equal(verifyWebhookSignature(plain(0),raw,'other-token',undefined),false);
    Date.now=()=>old+240_000;
    assert.equal(verifyWebhookSignature(plain(0),raw,'verification-token',undefined),true,'fresh signed traffic was rejected');
    Date.now=()=>old-300_000;
    assert.equal(verifyWebhookSignature(plain(0),raw,'verification-token',undefined),true,'a mildly future sender clock must not cause retry storms');
    Date.now=()=>old+3600_000;
    assert.equal(verifyWebhookSignature(plain(0),raw,'verification-token',undefined),false,'an hour-old signed event was accepted again');
    Date.now=()=>old+60_000;
    assert.equal(verifyWebhookSignature({...plain(0),'x-lark-request-timestamp':String(old/1000+3600)},raw,'verification-token',undefined),false,'an hour-future signed event was accepted');
    const enc=signed(encrypted,0,'callback-key','sha256','callback-key');
    Date.now=()=>old;
    assert.equal(verifyWebhookSignature(enc,encrypted,undefined,'callback-key'),true,'control for signed encrypted event');
    Date.now=()=>old+3600_000;
    assert.equal(verifyWebhookSignature(enc,encrypted,undefined,'callback-key'),false,'an hour-old signed encrypted event was accepted again');
    assert.equal(verifyWebhookSignature({'x-lark-signature':'00'.repeat(20),'x-lark-request-nonce':nonce},raw,'verification-token',undefined),false);
  } finally {Date.now=realNow;}
});
