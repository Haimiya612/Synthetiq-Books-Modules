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

import { mkdtemp, cp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
const hash=b=>createHash('sha256').update(b).digest('hex');
async function copyFixture(fn){
 const dir=await mkdtemp(join(tmpdir(),'books-validator-'));
 try{await cp(root,dir,{recursive:true});await fn(dir);}
 finally{await rm(dir,{recursive:true,force:true});}
}
test('candidate scripts are compiled but not executed, and bridge warning is emitted',()=>copyFixture(async dir=>{
 const idx=JSON.parse(await readFile(join(dir,'index.json')));
 const d=idx.modules[0].manifest;
 const m=JSON.parse(await readFile(join(dir,d.path)));
 const source='throw new Error("never execute a candidate"); globalThis.SynthetiqModule={searchResults:()=>fetch("https://example.invalid")};';
 await writeFile(join(dir,m.entry.path),source);
 m.entry.sha256=hash(source);
 const manifest=JSON.stringify(m);
 await writeFile(join(dir,d.path),manifest);
 d.sha256=hash(manifest);
 await writeFile(join(dir,'index.json'),JSON.stringify(idx));
 const v=await validate(dir);
 assert.ok(v.warnings.some(w=>w.code==='UNDOCUMENTED_FETCH'));
}));
test('reject modified asset hashes',()=>copyFixture(async dir=>{
 await writeFile(join(dir,'modules/reader-diagnostic/index.js'),'// changed');
 await assert.rejects(validate(dir),/hash mismatch/i);
}));
test('reject duplicate module identities',()=>copyFixture(async dir=>{
 const idx=JSON.parse(await readFile(join(dir,'index.json')));
 idx.modules.push(idx.modules[0]);
 await writeFile(join(dir,'index.json'),JSON.stringify(idx));
 await assert.rejects(validate(dir),/Duplicate identity/);
}));
test('reject traversal paths',()=>copyFixture(async dir=>{
 const idx=JSON.parse(await readFile(join(dir,'index.json')));
 idx.modules[0].manifest.path='../manifest.json';
 await writeFile(join(dir,'index.json'),JSON.stringify(idx));
 await assert.rejects(validate(dir),/Unsafe asset path/);
}));
