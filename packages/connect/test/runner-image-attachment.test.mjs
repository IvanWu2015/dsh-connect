import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AgentRunner,resolveConnectConfig} from '../lib/runner.js';

test('images are sent as native image blocks when attachment storage is available, even if the model catalog omits image input',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-image-main-route-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const photo=join(dir,'photo.png');writeFileSync(photo,Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
  const saved=[],seen=[];
  const ctx={get(name){
    if(name==='attachments')return{saveImage:async({data,mediaType})=>{saved.push({data,mediaType});return{id:'photo-1'};}};
    if(name==='llm')return{
      resolveModelInfo:async(provider)=>provider==='main'?{inputModalities:[]}:{inputModalities:['image']},
      listProviders:()=>[{id:'vision'}],listModels:async()=>[{id:'image-model'}],
      stream:async function*(){seen.push('vision');yield{type:'text-delta',text:'a red square'};},
    };
    return undefined;
  }};
  const adapter={id:'telegram',async sendText(){},async sendCard(){},async streamText(){}};
  const runner=new AgentRunner(ctx,resolveConnectConfig({workDir:dir,visionModel:{provider:'vision',model:'image-model'},autoMirror:false}),'telegram','42','p2p',adapter,{get:()=>undefined,put(){}});
  runner.agent={options:{provider:'main',model:'text-plane'}};
  const content=await runner['buildUserContent']({channel:'telegram',chatKey:'42',chatType:'p2p',senderKey:'alice',text:'what is this?',images:[photo]});
  assert.equal(saved.length,1,'fixture did not invoke the attachment service');
  assert.equal(saved[0].mediaType,'image/png','the attachment MIME type was guessed incorrectly');
  assert.equal(saved[0].data[0],0x89,'the staged image bytes were not forwarded');
  const output=content.filter(block=>block.type==='text').map(block=>block.text).join('\n');
  assert.equal(output.includes('photo.png'),true,'the user message did not retain the staged path');
  assert.equal(content.some(block=>block.type==='image'),true,'the attachment service accepted the image but the agent received paths instead');
  assert.equal(seen.length,0,'photo was sent to the transcription fallback even though attachments were available');
});
