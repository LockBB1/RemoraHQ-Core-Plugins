'use strict';
const { test } = require('node:test'), assert = require('node:assert/strict');
const { remoraCore } = require('../remoraCore.js');
const mesh = 'mesh/test/group', owner = 'ugrp/test/old', next = 'ugrp/test/new';
function fixture({ visual = true, rights = 0xffffffff, error = false, omitType = false } = {}) {
  const actor = { _id: 'user/test/actor', domain: 'test', siteadmin: 0 };
  const legacy = { _id: 'remoraGroupOwner', type: 'remoraGroupOwner', owners: { [mesh]: owner, 'mesh/test/hidden': next }, lastTransfers: { preserve: true } };
  const store = { remoraGroupOwner: legacy }, writes = [], native = [];
  const deviceGroup = { _id: mesh, domain: 'test', links: { [owner]: { rights: 0xffffffff }, [actor._id]: { rights } } };
  const web = { users: { [actor._id]: actor }, meshes: { [mesh]: deviceGroup }, userGroups: { [owner]: { domain: 'test' }, [next]: { domain: 'test' } }, remoraGroupOwnerVisualOnly: visual ? 1 : undefined, GetAllMeshWithRights: () => [deviceGroup], GetMeshRights: () => rights };
  const plugin = remoraCore({ parent: { webserver: web, db: {
    Get(id, callback) { callback(error ? Error('unavailable') : null, store[id] ? [structuredClone(store[id])] : []); },
    GetAllIdsOfType(ids, domain, type, callback) { assert.equal(domain, 'test'); assert.equal(type, 'remoraGroupOwnerLabel'); assert(ids.length <= 256); callback(error ? Error('unavailable') : null, ids.map(id => store[id]).filter(Boolean).map(value => { const doc = structuredClone(value); if (omitType) delete doc.type; return doc; })); },
    Set(document, callback) { writes.push(structuredClone(document)); if (!error) store[document._id] = structuredClone(document); callback(error ? Error('unavailable') : null); },
  } } });
  async function request(action, parameters = {}, extra = {}) {
    let response;
    const session = { user: actor, send(value) { assert.equal(response, undefined); response = value; }, remoraGroupOwnerTransfer() { native.push('transfer'); }, remoraGroupOwnerValidate() { native.push('validate'); }, ...extra };
    plugin.serveraction({ pluginaction: action, tag: 'synthetic', responseid: 'synthetic', ...parameters }, session);
    await new Promise(resolve => setImmediate(resolve));
    assert(response); assert.equal(response.tag, 'synthetic'); return response;
  }
  return { actor, legacy, store, writes, deviceGroup, web, plugin, request, native };
}
test('legacy visible UG label is retained read-only; hidden meshes and User owners are never guessed', async () => {
  const f = fixture();
  assert.deepEqual((await f.request('groupOwnerList')).owners, { [mesh]: owner });
  f.legacy.owners[mesh] = 'user/test/old';
  assert.deepEqual((await f.request('groupOwnerList')).owners, {});
  assert.equal(f.writes.length, 0);
});
test('visual set/clear only writes per-mesh labels and a tombstone permanently suppresses legacy fallback', async () => {
  const f = fixture(), before = structuredClone(f.deviceGroup), legacy = structuredClone(f.legacy);
  for (const id of [next, null]) {
    const result = await f.request('groupOwnerLabelSet', { groupId: mesh, ownerId: id, userid: 'user/test/spoof' });
    assert.equal(result.result, 'ok'); assert.equal(result.ownerId, id);
    assert.deepEqual((await f.request('groupOwnerList')).owners, id ? { [mesh]: id } : {});
  }
  assert.deepEqual(f.deviceGroup, before); assert.deepEqual(f.legacy, legacy); assert.deepEqual(f.native, []);
  assert(f.writes.every(doc => doc.type === 'remoraGroupOwnerLabel' && doc._id === 'remoraGroupOwnerLabel:' + mesh));
});
test('old transfer setters/preflight never delegate and expose no transfer capability even with old native hooks', async () => {
  const f = fixture();
  for (const action of ['groupOwnerSet', 'groupOwnerValidate']) assert.equal((await f.request(action, { groupId: mesh, ownerId: next, expectedOwner: owner, operationId: 'a'.repeat(32) })).error, 'owner_client_upgrade_required');
  assert.equal(f.plugin.groupOwnerTransferProtocol, 0); assert.equal((await f.request('groupOwnerList')).transferVersion, 0);
  assert.deepEqual(f.native, []); assert.equal(f.writes.length, 0);
});
test('old native guard keeps labels read-only until the visual successor is loaded', async () => {
  const f = fixture({ visual: false });
  assert.equal((await f.request('groupOwnerList')).labelVersion, 0);
  assert.equal((await f.request('groupOwnerLabelSet', { groupId: mesh, ownerId: next })).error, 'owner_native_upgrade_required');
  assert.equal(f.writes.length, 0);
});
test('native edit-mesh rights, live actor, same-domain visible mesh and exact User Group are required', async () => {
  for (const rights of [0, 2, 0x20000e]) {
    const f = fixture({ rights });
    assert.equal((await f.request('groupOwnerLabelSet', { groupId: mesh, ownerId: next })).error, 'forbidden'); assert.equal(f.writes.length, 0);
  }
  const f = fixture();
  for (const id of ['user/test/old', 'ugrp/foreign/team', 'ugrp/test/missing', '', undefined]) assert.equal((await f.request('groupOwnerLabelSet', { groupId: mesh, ownerId: id })).result, 'error');
  delete f.web.users[f.actor._id];
  assert.equal((await f.request('groupOwnerLabelSet', { groupId: mesh, ownerId: next })).error, 'forbidden'); assert.equal(f.writes.length, 0);
});
test('failed reads and writes never claim a saved label', async () => {
  const f = fixture({ error: true });
  assert.equal((await f.request('groupOwnerList')).error, 'owner_state_unavailable');
  assert.equal((await f.request('groupOwnerLabelSet', { groupId: mesh, ownerId: next })).error, 'owner_state_unavailable');
  assert.equal(f.store['remoraGroupOwnerLabel:' + mesh], undefined);
});
test('SQLite projections without type preserve visual labels and clear tombstones', async () => {
  const f = fixture({ omitType: true });
  assert.equal((await f.request('groupOwnerLabelSet', { groupId: mesh, ownerId: next })).result, 'ok');
  assert.deepEqual((await f.request('groupOwnerList')).owners, { [mesh]: next });
  assert.equal((await f.request('groupOwnerLabelSet', { groupId: mesh, ownerId: null })).result, 'ok');
  assert.deepEqual((await f.request('groupOwnerList')).owners, {});
});
