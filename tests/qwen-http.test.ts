import {expect,test} from 'bun:test';
import {QWEN_MODEL,qwenHttpEmbedding} from '../src/knowledge/qwen-http';

test('Qwen HTTP validates the model, restores input order and applies instructions only to queries',async()=>{
  const requests: {instruction?:string}[]=[];
  const row=(index:number)=>({index,embedding:Array.from({length:4096},(_,i)=>i===index?3:0)});
  const server=Bun.serve({hostname:'127.0.0.1',port:0, async fetch(req){
    requests.push(await req.json() as {instruction?:string});
    const data = requests.length===3 ? [row(0),row(0)] : [row(1),row(0)];
    return Response.json({model:requests.length===4?'wrong':QWEN_MODEL,data});
  }});
  try {
    const url=`http://127.0.0.1:${server.port}/v1/embeddings`;
    const provider=qwenHttpEmbedding(url);
    const inputs=['a','b'];
    const query=await provider.embed(inputs,'query');
    expect(query[0]![0]).toBe(1);
    expect(query[1]![1]).toBe(1);
    await provider.embed(inputs,'document');
    expect(requests[0]!.instruction).toBeTruthy();
    expect(requests[1]!.instruction).toBeUndefined();
    await expect(provider.embed(inputs,'query')).rejects.toThrow('Invalid Qwen vector');
    await expect(provider.embed(inputs,'query')).rejects.toThrow('Unexpected Qwen model');
    await expect(qwenHttpEmbedding(url,()=>false).embed(inputs,'query')).rejects.toThrow('authorization');
    expect(requests).toHaveLength(4);
  } finally { server.stop(true); }
});

test('Qwen HTTP rejects untrusted cleartext, redirects in configuration and embedded credentials',()=>{
  for (const host of ['http://example.org','http://100.128.0.1','http://100.63.0.1','https://user@example.org','file:///tmp']) {
    expect(()=>qwenHttpEmbedding(host+'/v1/embeddings')).toThrow();
  }
  expect(()=>qwenHttpEmbedding('http://100.64.0.1:8102/v1/embeddings').dimensions).not.toThrow();
});
