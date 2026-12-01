const test = require('node:test');
const assert = require('node:assert/strict');
const { workerHarness, galleryFixture: initial } = require('./helpers.cjs');

test('creating repeated untitled solo shows never overwrites an existing exhibition or biography', async () => {
  const h = workerHarness();
  const original = structuredClone(h.data);
  const show = { artist: 'Amelia Cross', title: '', startISO: '2027-03-01', endISO: '2027-03-31' };
  const ids = [];
  for (let n = 0; n < 2; n++) {
    const response = await h.save(show, undefined, n === 0 ? {} : { artistBio: '' });
    assert.equal(response.status, 200);
    ids.push((await response.json()).id);
  }
  assert.equal(new Set(ids).size, 2);
  assert.equal(h.data.exhibitions.length, original.exhibitions.length + 2);
  for (const ex of original.exhibitions) assert.deepEqual(h.data.exhibitions.find(e => e.id === ex.id), ex);
  assert.deepEqual(h.data.artists, original.artists);
});

test('new group shows avoid hidden and archived IDs, and edits keep their original ID', async () => {
  const data = structuredClone(initial);
  data.exhibitions.push({ id: 'test-group', isGroup: true, title: 'Test Group', hidden: true });
  data.archive.push({ id: 'test-group-2', title: 'Test Group', isGroup: true });
  const h = workerHarness(data);
  const group = { title: 'Test Group', isGroup: true, groupArtists: ['Amelia Cross'] };
  const response = await h.save(group);
  assert.equal(response.status, 200);
  const { id } = await response.json();
  assert.equal(id, 'test-group-3');
  assert.equal((await h.save({ ...group, id, title: 'Renamed Group' })).status, 200);
  assert.equal(h.data.exhibitions.filter(e => e.id === id).length, 1);
  assert.equal(h.data.exhibitions.find(e => e.id === id).title, 'Renamed Group');
  assert.deepEqual(h.data.archive, data.archive);
  assert.equal(h.data.exhibitions.find(e => e.id === 'test-group').hidden, true);
});

test('concurrent create retries select a fresh ID without overwriting the intervening save', async () => {
  const other = { id: 'amelia-cross-2', artist: 'Amelia Cross', title: 'Another editor saved this' };
  const h = workerHarness(initial, { conflictOnce: data => data.exhibitions.push(other) });
  const response = await h.save({ artist: 'Amelia Cross', title: '' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).id, 'amelia-cross-3');
  assert.deepEqual(h.data.exhibitions.find(e => e.id === other.id), other);
});

test('an edit of a missing show cannot silently create or resurrect it', async () => {
  const h = workerHarness();
  const response = await h.save({ id: 'no-longer-exists', artist: 'Amelia Cross', title: 'New' });
  assert.equal(response.status, 404);
  assert.equal(h.writes, 0);
});

test('explicitly clearing hero and biography persists; omitted fields preserve content', async () => {
  const h = workerHarness();
  const original = structuredClone(h.data.exhibitions.find(e => e.id === 'amelia-cross'));
  const originalBio = structuredClone(h.data.artists.find(a => a.id === original.artistId).bio);
  const omitted = { ...original }; delete omitted.heroImage;
  assert.equal((await h.save(omitted)).status, 200);
  assert.equal(h.data.exhibitions.find(e => e.id === original.id).heroImage, original.heroImage);
  assert.deepEqual(h.data.artists.find(a => a.id === original.artistId).bio, originalBio);
  const cleared = await h.save({ ...original, heroImage: '' }, undefined, { artistBio: '<p><br></p>' });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).artistBio, '');
  assert.equal(h.data.exhibitions.find(e => e.id === original.id).heroImage, undefined);
  assert.equal(h.data.artists.find(a => a.id === original.artistId).bio, '');
  assert.equal((await h.save(omitted)).status, 200);
  assert.equal(h.data.exhibitions.find(e => e.id === original.id).heroImage, undefined);
  assert.equal(h.data.artists.find(a => a.id === original.artistId).bio, '');
});

test('stale edits to the same field require a decision, and retries recover the original create', async () => {
  const harness = workerHarness();
  const original = structuredClone(harness.data.exhibitions[0]);
  await harness.save({...original,title:'First revision'},undefined,{baseShow:original});
  const conflict = await harness.save({...original,title:'Second revision'},undefined,{baseShow:original});
  assert.equal(conflict.status,409);
  assert.equal(harness.data.exhibitions[0].title,'First revision');
  const key='e702a608-f35c-4a20-856e-6dad251e4252';
  const a=await harness.save({artist:'Same draft'},undefined,{requestId:key});
  const b=await harness.save({artist:'Same draft'},undefined,{requestId:key});
  assert.equal((await a.json()).id,(await b.json()).id);
  assert.equal(harness.writes,2);
});

test('an artist biography survives moving their final solo appearance to a group', async () => {
  const harness=workerHarness();
  const first=harness.data.exhibitions[0];
  const res=await harness.save({...first,isGroup:true,title:'Group',groupArtists:[first.artist]});
  assert.equal(res.status,200);
  assert.equal(harness.data.artists.find(a=>a.id===first.artistId).bio,'<p>Biography.</p>');
});

test('editing a note preserves the gallery’s established artist URL, bio and palette', async () => {
  const h=workerHarness({exhibitions:[{id:'autumn',artist:'Alicja Biała',artistId:'alicja-biala',title:'Autumn',palette:'rose'}],artists:[{id:'alicja-biala',name:'Alicja Biała',bio:'Saved biography'}]});
  const original=structuredClone(h.data.exhibitions[0]);
  const res=await h.save({id:original.id,artist:original.artist,title:original.title,openingNote:'Friday'},{},{});
  assert.equal(res.status,401);
  for(const settings of [{},{baseShow:original}]) {
    const result=await h.save({id:original.id,artist:original.artist,title:original.title,openingNote:'Friday'},undefined,settings);
    assert.equal(result.status,200);assert.equal(h.data.exhibitions[0].artistId,'alicja-biala');
    assert.equal(h.data.exhibitions[0].palette,'rose');assert.equal(h.data.artists[0].bio,'Saved biography');
  }
});
test('retrying a changed create requests reconciliation and never reports the revisions as saved', async()=>{
  const h=workerHarness();const fields={requestId:'916b4d95-f412-4d02-97d4-d45a67449e01'};
  const first=await (await h.save({artist:'Eve',title:'Original'},undefined,fields)).json();
  const revised=await h.save({artist:'Eve',title:'Changed'},undefined,fields);
  assert.equal(revised.status,409);assert.equal((await revised.json()).existingId,first.id);assert.equal(h.writes,1);
});
test('a short-lived session can read content but cannot renew itself',async()=>{
  const h=workerHarness(); const url='https://example.org/admin/';
  const send=(path,method,auth)=>h.fetch(new Request(url+path,{method,headers:{Origin:h.env.ALLOWED_ORIGINS,...auth}}));
  const {session}=await (await send('login','POST',{'X-Admin-Password':h.env.ADMIN_PASSWORD})).json();
  assert.ok(session);assert.equal((await send('content','GET',{Authorization:'Bearer '+session})).status,200);
  assert.equal((await send('login','POST',{Authorization:'Bearer '+session})).status,401);
});
