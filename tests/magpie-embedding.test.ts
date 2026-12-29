import { expect, test } from 'bun:test';
import { magpieEmbedding, projectSimilarities, MISTRAL_EMBED } from '../src/knowledge/magpie-embedding';

function row(index: number, axis = 0) {
  const embedding = Array(1024).fill(0);
  embedding[axis] = 5;
  return { index, embedding };
}

test('project recall sends one bounded batch, restores order and normalizes vectors', async () => {
  let calls = 0;
  const mock = (async (url: string, init: RequestInit) => {
    calls++;
    expect(url).toBe('http://127.0.0.1:3425/v1/embeddings');
    expect(init.redirect).toBe('error');
    expect(JSON.parse(String(init.body))).toEqual({ model: MISTRAL_EMBED, input: ['脑', 'brain', 'fruit'], encoding_format: 'float' });
    return Response.json({data: [row(2, 1), row(0), row(1)]});
  }) as unknown as typeof fetch;
  const provider = magpieEmbedding('test',3425,mock);
  const entries = ['personal:local','proj:a','proj:b','proj:a'].map((scope, i) => ({scope, id: String(i), text: ['private','brain','other','fruit'][i]!}));
  const scores = await projectSimilarities('脑',entries,['personal:local','proj:a'],400,provider,()=>null,new AbortController().signal);
  expect([...scores]).toEqual([['1',1],['3',0]]);
  for (const scopes of [[],['proj:a']]) expect((await projectSimilarities('脑',entries,scopes,400,provider,()=> 'budget',new AbortController().signal)).size).toBe(0);
  expect(calls).toBe(1);
});

test('quota errors, duplicate indices, bad dimensions and zero vectors fail closed', async () => {
  for (const res of [new Response('secret',{status:402}), Response.json({data:[row(0),row(0)]}),
    Response.json({data:[row(0),{index:1,embedding:[1]}]}), Response.json({data:[row(0),row(1,-1)]})]) {
    const provider = magpieEmbedding('test',3425,(async()=>res) as unknown as typeof fetch);
    await expect(provider.embed(['a','b'],'document')).rejects.toThrow(/Embedding HTTP 402|Invalid embedding/);
  }
});
