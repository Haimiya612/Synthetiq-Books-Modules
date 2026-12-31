import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { validate } from '../scripts/validate.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
test('catalogue schema, identity, asset integrity and handlers',async()=>{assert.equal((await validate(root)).modules.length,5);});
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

const searchHTML=`<!doctype html><html><body>
 <article><a href="https://3asq.online/manga/moon-harbor/"><img data-src="/wp-content/uploads/moon-harbor-cover.jpg" alt="Moon Harbor"></a>
 <h3><a href="https://3asq.online/manga/moon-harbor/">Moon Harbor</a></h3></article>
 <a rel="next" href="https://3asq.online/?post_type=wp-manga&amp;s=Moon+Harbor&amp;paged=2">Next</a>
</body></html>`;
const detailsHTML=`<html><head><meta name="description" content="Synthetic test fixture">
 <meta property="og:image" content="https://3asq.online/wp-content/uploads/moon-harbor-cover.jpg"></head>
 <body><h1>Moon Harbor</h1><select>
 <option value="/manga/moon-harbor/2/">2 - The Beacon</option>
 <option value="/manga/moon-harbor/1/">1 - The Arrival</option>
 </select></body></html>`;
const chapterHTML=`<html><body><h1>Moon Harbor - 2</h1><div class="reading-content">
 <img data-src="https://3asq.online/wp-content/uploads/WP-manga/data/test/chapter/page_001.jpg">
 <img src="https://3asq.online/wp-content/uploads/WP-manga/data/test/chapter/page_002.jpg">
 <img src="https://cdn.invalid/page_003.jpg">
</div></body></html>`;
const bridgeCalls=[];
const fetchv2=async(url,headers,method,body,options)=>{
 const parsed=new URL(String(url));bridgeCalls.push({parsed,headers,method,body,options});
 let html;
 if(parsed.pathname==='/'&&parsed.searchParams.get('post_type')==='wp-manga')html=searchHTML;
 else if(parsed.pathname==='/manga/moon-harbor/')html=detailsHTML;
 else if(parsed.pathname==='/manga/moon-harbor/ajax/chapters/')html=detailsHTML;
 else if(parsed.pathname==='/manga/moon-harbor/2/')html=chapterHTML;
 else throw new Error('Unexpected mocked request: '+parsed.href);
 return {ok:true,status:200,finalUrl:parsed.href,text:async()=>html};
};
const mangaContext=vm.createContext({URL,URLSearchParams,fetchv2});
new vm.Script(await readFile(new URL('../modules/3asq-online/index.js',import.meta.url),'utf8')).runInContext(mangaContext);
const manga=mangaContext.SynthetiqModule;
const mangaManifest=JSON.parse(await readFile(new URL('../modules/3asq-online/manifest.json',import.meta.url),'utf8'));
test('3asq search, discovery, details, chapters and page image URLs',async()=>{
 assert.equal(mangaManifest.limits.maxResponseBytes,16_777_216);
 const results=await manga.searchResults('Moon Harbor',1);
 assert.equal(results.items.length,1);
 assert.equal(results.items[0].id,'moon-harbor');
 assert.equal(results.items[0].title,'Moon Harbor');
 assert.equal(results.items[0].cover,'https://3asq.online/wp-content/uploads/moon-harbor-cover.jpg');
 assert.equal(results.hasMore,true);
 assert.equal(bridgeCalls[0].parsed.searchParams.get('s'),'Moon Harbor');
 assert.equal(bridgeCalls[0].method,'GET');
 assert.ok(bridgeCalls.every(call=>call.options.maxBytesHint===16_777_216));
 await manga.searchResults('__feed:latest',1);
 assert.equal(bridgeCalls.at(-1).parsed.searchParams.get('m_orderby'),'latest');
 await manga.searchResults('__feed:popular',1);
 assert.equal(bridgeCalls.at(-1).parsed.searchParams.get('m_orderby'),'views');
 assert.equal((await manga.discoveryHome()).sections.length,2);
 assert.equal((await manga.discoveryFeed('popular',1)).items.length,1);
 const detail=await manga.extractDetails('moon-harbor');
 assert.equal(detail.title,'Moon Harbor');
 assert.match(detail.description,/Synthetic test fixture/);
 const chapters=await manga.extractChapters('moon-harbor');
 assert.equal(chapters.length,2);
 assert.equal(chapters[0].number,2);
 const images=await manga.extractImages(chapters[0].id);
 assert.equal(images.length,2);
 assert.ok(images.every(url=>new URL(url).hostname==='3asq.online'));
 assert.match(images[0],/page_001\.jpg$/);
 await assert.rejects(manga.extractImages('https://outside.invalid/manga/moon-harbor/2/'),/Unknown chapter identifier/);
});
