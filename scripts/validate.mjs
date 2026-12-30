import assert from 'node:assert/strict';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
const idRE=/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const versionRE=/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const byType={pageImages:['chapters','images'],text:['chapters','text'],publication:['resources'],audio:['chapters','audio']};
export async function validate(root) {
  root=await realpath(root);
  async function local(path) {
    assert.ok(typeof path==='string' && !path.includes('\\') && !isAbsolute(path) && !path.split('/').some(s=>s==='..'||s==='.'||!s),'Unsafe asset path');
    const target=await realpath(resolve(root,path));
    assert.ok(target.startsWith(root+sep),'Asset resolves outside repository');
    return await readFile(target);
  }
  async function asset(a) {
    assert.ok(a && /^[a-f0-9]{64}$/.test(a.sha256),'Invalid SHA-256 descriptor');
    const bytes=await local(a.path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),a.sha256,'Asset hash mismatch');
    return bytes;
  }
  const idx=JSON.parse(await local('index.json'));
  assert.equal(idx.schemaVersion,1);
  assert.match(idx.generatedAt,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(new Date(idx.generatedAt).toISOString(), idx.generatedAt.replace('Z','.000Z'));
  assert.match(idx.repository.id,idRE);
  for(const field of ['homepage','universalLink'])assert.equal(new URL(idx.repository[field]).protocol,'https:');
  assert.ok(Array.isArray(idx.modules)&&idx.modules.length,'Catalogue must contain at least one entry');
  const seen=new Set(), warnings=[];
  for(const entry of idx.modules) {
    for(const id of new Set([entry.id,entry.familyID])){assert.match(id,idRE);assert.ok(!seen.has(id),'Duplicate identity');seen.add(id);}
    assert.match(entry.version,versionRE);
    const m=JSON.parse(await asset(entry.manifest));
    for(const k of ['id','familyID','name','version','language','contentType','contentRating','releaseTrack','status']) assert.equal(m[k],entry[k],'Manifest/index mismatch: '+k);
    assert.equal(m.contractVersion,1);
    assert.match(m.minimumAppVersion,versionRE);
    assert.ok(Array.isArray(m.legacyIDs)&&Array.isArray(m.capabilities)&&m.attribution);
    assert.deepEqual(m.icon,entry.icon);
    assert.equal((await asset(m.icon)).subarray(0,8).toString('hex'),'89504e470d0a1a0a','Invalid PNG signature');
    assert.equal(new URL(m.baseURL).protocol,'https:');
    assert.equal(new URL(m.universalLink).protocol,'https:');
    assert.ok(Array.isArray(m.allowedHosts)&&m.allowedHosts.some(x=>x.replace(/^\*\./,'')===new URL(m.baseURL).hostname),'Base host missing from allowlist');
    for(const [key,min,max] of [['timeoutMilliseconds',1000,30000],['maxConcurrentRequests',1,4],['maxResponseBytes',1024,16777216],['maxScriptBytes',1024,524288],['cacheTTLSeconds',0,86400]]) {
      assert.ok(Number.isInteger(m.limits?.[key])&&m.limits[key]>=min&&m.limits[key]<=max,'Invalid limit: '+key);
    }
    const caps=byType[m.contentType];
    assert.ok(caps,'Unknown content type');
    for(const c of ['search','details',...caps])assert.ok(m.capabilities.includes(c),'Missing capability: '+c);
    const bytes=await asset(m.entry);
    assert.ok(bytes.length<=m.limits.maxScriptBytes,'Entry exceeds size limit');
    const source=bytes.toString('utf8');
    // Compile for syntax only. Never run candidate JavaScript.
    new vm.Script(source,{filename:m.entry.path});
    if(/\bfetch\s*\(/.test(source)&&!/\bfetchv2\s*\(/.test(source))
      warnings.push({id:m.id,code:'UNDOCUMENTED_FETCH',message:'Plain fetch detected without fetchv2. Verify bridge support before publishing.'});
    if(/\b(mature|adult|explicit)\b/i.test(String(m.contentRating)))
      warnings.push({id:m.id,code:'CONTENT_REVIEW',message:'Review content classification and scope before publishing.'});
    if(!/\bSynthetiqModule\b/.test(source))
      warnings.push({id:m.id,code:'EXPORT_REVIEW',message:'No SynthetiqModule export marker; verify handler exports.'});
  }
  return {...idx,warnings};
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  validate(process.argv[2]||process.cwd()).then(r=>{
    console.log(JSON.stringify({modules:r.modules.length,warnings:r.warnings},null,2));
    if(r.warnings.length) process.exitCode=2;
  }).catch(e=>{console.error(e.message);process.exitCode=1;});
}
