import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TelegramAdapter, markdownToTelegramHtml } from '../lib/channels/telegram/index.js';

const boundary='**bold** and <s>' + 'word & '.repeat(450) + '😀 **end**\n';
const multiline='**bold** and <b>as text</b> '+ 'word & '.repeat(200)+'😀 **end**\n';
const render=markdownToTelegramHtml;
function capture() {
  const live=new Map(),calls=[];let next=0,posting=new Map();
  const adapter=new TelegramAdapter({botToken:'test-only'});
  adapter.client.call=async(name,body)=>{
    const messageId=name==='sendMessage'?++next:body.message_id;
    calls.push({name,messageId,text:body.text,parseMode:body.parse_mode,body});
    if(name==='sendMessage')posting.set(messageId,{text:body.text,rendered:[body.text]});
    if(name==='editMessageText'){const posted=posting.get(messageId);if(posted){posted.text=body.text;posted.rendered.push(body.text);}}
    if(name==='sendMessage'||name==='editMessageText')live.set(messageId,body.text);
    return name==='sendMessage'?{message_id:messageId}:true;
  };
  return {adapter,live,calls,posting};
}

test('long formatted Telegram streams stay bounded after an edit rejection and continue with new text', async () => {
  const {adapter,live,calls,posting}=capture();
  const text=boundary, rendered=render(text);
  assert.ok(rendered.length>4096);
  let edits=0,failed=false;const original=adapter.client.call;
  adapter.client.call=async(name,body)=>{
    if(name==='editMessageText'){edits++;if(live.size>=2&&!failed){failed=true;throw Error('one update rejected');}}
    return original(name,body);
  };
  await adapter.streamText({chatKey:'42',chatType:'p2p',replyRef:'9'},(async function*(){
    yield text;
    await new Promise(resolve=>setTimeout(resolve,730));
    yield '\nAdditional text after the first page. '.repeat(22);
    await new Promise(resolve=>setTimeout(resolve,730));
    yield boundary.repeat(6);
  })());
  const sends=calls.filter(x=>x.name==='sendMessage');
  assert.ok(sends.length>1);
  assert.ok(calls.every(x=>x.parseMode==='HTML'&&x.text.length<=4096));
  assert.ok(failed&&edits>=2);
  assert.ok(calls.at(-1).text.endsWith('</b>\n'),'the last page displays the complete final formatted tail');
  const sentContents = [...posting.values()].map(page => page.rendered.join('\n'));
  assert.ok(sentContents.some(content => content.includes('Additional text after the first page.')), 'checking update contents, not only API call counts');
  const boldDisplayed=live.size&&[...live.values()].every(page=>(page.match(/<b>/g)??[]).length===(page.match(/<\/b>/g)??[]).length);
  assert.ok(boldDisplayed);
  assert.equal(sends.length,new Set(sends.map(x=>x.messageId)).size);
  // Every page of one streamed answer belongs to the same originating message.
  assert.deepEqual(sends.map(x=>x.body.reply_to_message_id),new Array(sends.length).fill(9));
});

test('a long body with escaped entities is paged in HTML and never sent as raw source slices', async t => {
  const {adapter,calls}=capture();t.after(()=>adapter.stop());
  const source='[]<>& '.repeat(720);
  assert.ok(render(source).length>4096);
  await adapter.streamText({chatKey:'42',chatType:'p2p'},(async function*(){yield source;})());
  const sends=calls.filter(x=>x.name==='sendMessage');
  assert.ok(sends.length>1);
  assert.ok(sends.every(x=>x.parseMode==='HTML'&&x.text.length<=3900));
  const readable=html=>html.replace(/&(amp|lt|gt);/g,(_,x)=>({amp:'&',lt:'<',gt:'>'}[x]));
  assert.equal(readable(sends.map(x=>x.text).join('')),source,'observe actual delivered text rather than assuming a particular page count');
});

test('a single styled span longer than the bot limit remains rich across self-contained pages', async t => {
  const {adapter,calls}=capture();t.after(()=>adapter.stop());
  const source='**'+'bold x '.repeat(900)+'** and `'+'code & '.repeat(800)+'` plus *'+'italic '.repeat(600)+'*';
  const expected=render(source);
  const html=page=>page.replace(/<\/?(?:b|i|code|pre)>/g,'').replace(/&amp;/g,'&');
  await adapter.streamText({chatKey:'42',chatType:'p2p'},(async function*(){yield source;})());
  const sends=calls.filter(x=>x.name==='sendMessage');
  assert.ok(sends.length>1);
  assert.ok(sends.every(x=>x.parseMode==='HTML'&&x.text.length<=3900));
  assert.equal(html(sends.map(x=>x.text).join('')),html(expected));
  assert.ok(sends.some(x=>x.text.startsWith('<b>'))&&sends.some(x=>x.text.startsWith('<code>'))&&sends.some(x=>x.text.endsWith('</i>')));
});

test('a late formatting marker that overflows is updated without exceeding the API limit', async t => {
  const {adapter,live,calls}=capture();t.after(()=>adapter.stop());
  const initial='a'.repeat(3898)+'**bold',added='**';
  await adapter.streamText({chatKey:'42',chatType:'p2p'},(async function*(){yield initial;yield added;})());
  assert.ok(calls.some(x=>x.name==='editMessageText'));
  assert.ok(calls.every(x=>x.text.length<=3900));
  assert.ok([...live.values()].some(x=>x.endsWith('**')||x.endsWith('</b>')),'the final update keeps the closing mark visible or formatted, not an open half tag');
  assert.ok([...live.values()].join('').includes('bold'));
});

test('adding content at the end preserves rich text already displayed', async () => {
  const {adapter,posting,calls}=capture();
  const initial=multiline.repeat(28), added='Added **text** at the end.';
  await adapter.streamText({chatKey:'42',chatType:'p2p'},(async function*(){
    yield initial;await new Promise(resolve=>setTimeout(resolve,730));yield added;
  })());
  const expected=render(initial+added), first=[...posting.values()];
  assert.ok(first.length>1);
  const visible=html=>html.replace(/<\/?[abi]>|<\/?code>|<\/?pre>/g,'').replace(/&(?:amp|lt|gt|quot);/g,(_,x)=>({amp:'&',lt:'<',gt:'>',quot:'"'}[x]));
  assert.equal(visible(first.map(x=>x.text).join('')).trimEnd(),visible(expected).trimEnd(),'adding a short suffix must not remove an already-shown page');
  assert.ok(calls.some(x=>x.name==='editMessageText'));
});
