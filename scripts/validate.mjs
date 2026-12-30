import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, relative, isAbsolute } from 'node:path';
import vm from 'node:vm';
export async function validate(root) {
  const idx = JSON.parse(await readFile(resolve(root,'index.json'),'utf8'));
  assert.equal(idx.schemaVersion,1);
  assert.match(idx.generatedAt,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.ok(idx.modules.length);
  const seen = new Set();
  async function asset(a) {
    assert.ok(a && !isAbsolute(a.path) && !a.path.includes('..'));
    const target=resolve(root,a.path);
    assert.ok(!relative(root,target).startsWith('..'));
    const bytes=await readFile(target);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),a.sha256);
    return bytes;
  }
  for(const entry of idx.modules) {
    assert.ok(!seen.has(entry.id));seen.add(entry.id);
    const m=JSON.parse(await asset(entry.manifest));
    for(const k of ['id','familyID','name','version','language','contentType','contentRating','releaseTrack','status']) assert.equal(m[k],entry[k]);
    assert.equal(m.contractVersion,1);
    assert.deepEqual(m.icon,entry.icon);
    assert.equal((await asset(m.icon)).subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.ok(m.allowedHosts.includes(new URL(m.baseURL).hostname));
    const sandbox=vm.createContext({});
    new vm.Script((await asset(m.entry)).toString()).runInContext(sandbox,{timeout:1000});
    const required={pageImages:['extractChapters','extractImages'],text:['extractChapters','extractText'],publication:['extractResources'],audio:['extractChapters','extractAudio']}[m.contentType];
    for(const h of ['searchResults','extractDetails',...required]) assert.equal(typeof sandbox.SynthetiqModule[h],'function');
  }
  return idx;
}
