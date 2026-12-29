import { expect, test } from 'bun:test';
import { messageDoi, exactPaper } from '../src/answer/doi';
import { sanitizeDeliveredText } from '../src/answer/presentation';
import { intentCapability } from '../src/capabilities/intents';
import { lookupPapers, clearLookupCache } from '../src/lookup';
import { type IntentCapabilityInput } from '../src/capabilities/intents';

const doi = '10.1038/nature12373';
test('DOI control parses one public identifier only and never forwards message text', () => {
  expect(messageDoi(`请把 https://doi.org/${doi} 收藏`)).toBe(doi);
  expect(messageDoi(`DOI: ${doi.toUpperCase()}。`)).toBe(doi);
  expect(messageDoi(`https://doi.org/${doi}\n这是同事发给我的资料`)).toBe(doi);
  expect(messageDoi(`${doi} 10.1111/other`)).toBeNull();
  expect(messageDoi(`https://example.org/${doi}`)).toBeNull();
  expect(messageDoi(`https://doi.org/${doi}?secret=1`)).toBeNull();
});

test('Talk DOI preview has no network or write action, uses verified metadata only and denies external channels', async () => {
  clearLookupCache();
  const cap = intentCapability('paper.identify')!;
  const input = { actor:{ scope:'full',device:'local' }, language:'zh', text:`https://doi.org/${doi}` } as IntentCapabilityInput;
  expect(await cap.run(input)).toContain('尚未核实');
  const result = await lookupPapers(doi, {lookupHost:async()=>[{address:'8.8.8.8'}], request:async()=>Response.json({ id:'https://openalex.org/W1', doi:`https://doi.org/${doi}`,title:'Verified metadata',type:'article',publication_year:2020,authorships:[] })});
  expect(exactPaper(result, doi)?.title).toBe('Verified metadata');
  expect(exactPaper(result, '10.1111/wrong')).toBeNull();
  expect(exactPaper({...result, exact:false}, doi)).toBeNull();
  expect(await cap.run(input)).toContain('Verified metadata');
  expect(await cap.run({...input,actor:{scope:'full',device:'telegram:1'}})).not.toContain('Verified metadata');
  expect(await cap.run({...input,actor:{scope:'standard',device:'local'}})).not.toContain('Verified metadata');
  clearLookupCache();
});

test('normal delivery replaces opaque privacy markers without revealing values or changing examples', () => {
  const marker = '{{ADDRESS_' + 'abcdefgh}}';
  expect(sanitizeDeliveredText(`Mean ${marker}`)).toBe('Mean [redacted]');
  expect(sanitizeDeliveredText(`图注 ${marker}`)).toBe('图注 〔已隐去〕');
  expect(sanitizeDeliveredText(`\`\`\`\n${marker}\n\`\`\``)).toContain(marker);
});
