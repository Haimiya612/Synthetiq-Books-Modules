import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { validate } from '../scripts/validate.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
test('catalogue schema, identity, asset integrity and handlers',async()=>{assert.equal((await validate(root)).modules.length,1);});
const ctx=vm.createContext({});
new vm.Script(await readFile(new URL('../modules/reader-diagnostic/index.js',import.meta.url),'utf8')).runInContext(ctx);
const a=ctx.SynthetiqModule;
test('discovery and search, empty matches and pagination',async()=>{
 assert.equal((await a.discoveryHome()).sections[0].items.length,1);
 assert.equal((await a.searchResults('reader')).items.length,1);
 assert.equal((await a.searchResults('other')).items.length,0);
 assert.equal((await a.searchResults('',2)).items.length,0);
});
test('details, chapter and PNG page order',async()=>{
 const title=(await a.searchResults('reader')).items[0];
 const detail=await a.extractDetails(title.id);
 assert.equal(detail.id,title.id);
 const chapters=await a.extractChapters(title.id);
 const images=await a.extractImages(chapters[0].id);
 assert.equal(images.length,2);
 for(let i=0;i<images.length;i++) {
   const filename=String(i+1).padStart(2,'0')+'.png';
   assert.ok(images[i].endsWith('/'+filename));
   const bytes=await readFile(new URL('../modules/reader-diagnostic/pages/'+filename,import.meta.url));
   assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
 }
});
test('invalid IDs never resolve other content',async()=>{
 await assert.rejects(a.extractDetails('wrong'));
 assert.equal((await a.extractChapters('wrong')).length,0);
 assert.equal((await a.extractImages('wrong')).length,0);
});
