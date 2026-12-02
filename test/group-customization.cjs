'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { remoraCore } = require('../remoraCore.js');

const userId = 'user/test/member';
const groupId = 'ugrp/test/team';
const otherGroupId = 'ugrp/test/other';
const foreignGroupId = 'ugrp/elsewhere/team';
const meshId = 'mesh/test/main';
const otherMeshId = 'mesh/test/other';
const hiddenMeshId = 'mesh/test/hidden';
const foreignMeshId = 'mesh/elsewhere/main';
const ownNodeId = 'node/test/legacy_-@+=id';
const otherNodeId = 'node/test/other';
const foreignNodeId = 'node/elsewhere/foreign';
const legacyId = 'remoraDeviceFolders';
const entryId = id => 'remoraDeviceFolder:' + id;
const metaId = id => 'remoraGroupMeta:' + id;
const entry = (name, assignments = {}) => ({ folders: [name], assignments });

function fixture() {
    const actor = { _id: userId, domain: 'test', siteadmin: 0, links: { [groupId]: { rights: 1 }, [otherMeshId]: { rights: 4 } } };
    const account = structuredClone(actor);
    const group = { _id: groupId, domain: 'test', links: { [userId]: { rights: 1 }, [meshId]: { rights: 1 } } };
    const userGroups = {
        [groupId]: group,
        [otherGroupId]: { _id: otherGroupId, domain: 'test' },
        [foreignGroupId]: { _id: foreignGroupId, domain: 'elsewhere' },
    };
    const meshes = Object.fromEntries([meshId, otherMeshId, hiddenMeshId, foreignMeshId].map(id => [id, { _id: id, domain: id.split('/')[1] }]));
    const legacy = { _id: legacyId, type: legacyId, meshes: {
        [meshId]: entry('First', { [ownNodeId]: 'First', [otherNodeId]: 'First', [foreignNodeId]: 'First' }),
        [otherMeshId]: entry('Other'),
        [hiddenMeshId]: entry('Hidden'),
        [foreignMeshId]: entry('Foreign'),
    } };
    const meta = { _id: metaId(groupId), type: 'remoraGroupMeta', ugrpId: groupId, notes: 'Private notes' };
    const store = new Map([
        [legacyId, legacy], [meta._id, meta],
        [ownNodeId, { _id: ownNodeId, type: 'node', domain: 'test', meshid: meshId }],
        [otherNodeId, { _id: otherNodeId, type: 'node', domain: 'test', meshid: otherMeshId }],
        [foreignNodeId, { _id: foreignNodeId, type: 'node', domain: 'elsewhere', meshid: foreignMeshId }],
    ]);
    const writes = [], reads = [];
    const controls = { failRead: false, failWrite: false, loseWrite: false, omitBatchType: false };
    const db = {
        Get(id, reply) {
            reads.push(id);
            const docs = store.has(id) ? [structuredClone(store.get(id))] : [];
            queueMicrotask(() => reply(controls.failRead ? Error('storage error') : null, docs));
        },
        GetAllIdsOfType(ids, domain, type, reply) {
            reads.push(...ids);
            const docs = ids.map(id => store.get(id))
                .filter(doc => doc && doc.domain === domain && doc.type === type)
                .map(doc => {
                    const copy = structuredClone(doc);
                    if (controls.omitBatchType) delete copy.type;
                    return copy;
                });
            queueMicrotask(() => reply(controls.failRead ? Error('storage error') : null, docs));
        },
        Set(doc, reply) {
            writes.push(structuredClone(doc));
            if (!controls.failWrite && !controls.loseWrite) store.set(doc._id, structuredClone(doc));
            queueMicrotask(() => reply(controls.failWrite ? Error('storage error') : null));
        },
    };
    const web = {
        users: { [userId]: actor }, meshes, userGroups,
        GetAllMeshIdWithRights(user) { return Object.keys(this.meshes).filter(id => this.IsMeshViewable(user, id)); },
        IsMeshViewable(user, id) {
            return user.siteadmin === 0xffffffff || user.links[id] != null ||
                Object.keys(user.links).some(ugrpId => this.userGroups[ugrpId]?.links?.[id] != null);
        },
        GetMeshRights(user, id) {
            if (user.siteadmin === 0xffffffff) return 0xffffffff;
            const inherited = Object.keys(user.links).reduce((rights, ugrpId) => rights | (this.userGroups[ugrpId]?.links?.[id]?.rights ?? 0), 0);
            return (user.links[id]?.rights ?? 0) | inherited;
        },
    };
    const plugin = remoraCore({ parent: { db, webserver: web } });

    function request(pluginaction, payload = {}, instance = plugin) {
        const tag = 'fixture';
        return new Promise(resolve => instance.serveraction({ pluginaction, tag, ...payload }, {
            user: account, domain: { id: 'test' },
            send(message) {
                assert.equal(message.tag, tag);
                assert.equal(message.responseid, tag);
                assert.equal(message.pluginaction, pluginaction);
                resolve(message);
            },
        }));
    }

    return { actor, group, web, db, store, reads, writes, controls, request };
}

function expectError(reply, code) {
    assert.equal(reply.result, 'error');
    assert.equal(reply.error, code);
    assert.equal(reply.meta, undefined);
    assert.equal(reply.meshes, undefined);
}

test('only current same-domain User Group members or managers can read extended metadata', async () => {
    const f = fixture();
    assert.equal((await f.request('groupMetaGet', { ugrpId: groupId })).meta.notes, 'Private notes');
    for (const id of [otherGroupId, foreignGroupId, 'ugrp/test/deleted']) {
        expectError(await f.request('groupMetaGet', { ugrpId: id }), 'forbidden');
    }
    delete f.actor.links[groupId];
    expectError(await f.request('groupMetaGet', { ugrpId: groupId }), 'forbidden');
    f.actor.siteadmin = 0x100;
    assert.equal((await f.request('groupMetaGet', { ugrpId: otherGroupId })).result, 'ok');
    f.actor.siteadmin = 0xffffffff;
    expectError(await f.request('groupMetaGet', { ugrpId: foreignGroupId }), 'forbidden');
    assert(!f.reads.includes(metaId(foreignGroupId)));
    delete f.web.users[userId];
    expectError(await f.request('groupMetaGet', { ugrpId: groupId }), 'forbidden');
});

test('a metadata write requires current management rights and never reports storage errors as saved or empty', async () => {
    const f = fixture();
    const update = { ugrpId: groupId, meta: { notes: 'Updated', owner: 'user/elsewhere/hidden' } };
    expectError(await f.request('groupMetaSet', update), 'forbidden');
    f.actor.siteadmin = 0x100;
    expectError(await f.request('groupMetaSet', { ...update, ugrpId: foreignGroupId }), 'forbidden');
    f.controls.failRead = true;
    expectError(await f.request('groupMetaGet', update), 'group-state-unavailable');
    expectError(await f.request('groupMetaSet', update), 'group-state-unavailable');
    assert.equal(f.writes.length, 0);
    f.controls.failRead = false;
    f.controls.failWrite = true;
    expectError(await f.request('groupMetaSet', update), 'write-unconfirmed');
    assert.equal(f.store.get(metaId(groupId)).notes, 'Private notes');
    f.controls.failWrite = false;
    assert.equal((await f.request('groupMetaSet', update)).meta.owner, null);
    assert.equal((await f.request('groupMetaGet', update)).meta.notes, 'Updated');
});

test('folder replies include only native-visible local groups and assignments still in the exact group', async () => {
    const f = fixture();
    f.actor.links[otherMeshId].rights = 0;
    assert.deepEqual((await f.request('deviceFoldersGet')).meshes, {
        [meshId]: entry('First', { [ownNodeId]: 'First' }), [otherMeshId]: entry('Other'),
    });
    const links = f.actor.links;
    f.actor.links = {};
    f.reads.length = 0;
    assert.deepEqual((await f.request('deviceFoldersGet')).meshes, {});
    assert.deepEqual(f.reads, []);
    f.actor.links = links;
    f.actor.siteadmin = 0xffffffff;
    assert(!Object.hasOwn((await f.request('deviceFoldersGet')).meshes, foreignMeshId));
    delete f.web.IsMeshViewable;
    expectError(await f.request('deviceFoldersGet'), 'group-state-unavailable');
});

test('only same-domain native edit-mesh permission can replace folders, with exact assignment membership', async () => {
    const f = fixture();
    expectError(await f.request('deviceFoldersSet', { meshId: otherMeshId, ...entry('Denied') }), 'forbidden');
    expectError(await f.request('deviceFoldersSet', { meshId: hiddenMeshId, ...entry('Denied') }), 'forbidden');
    for (const id of [otherNodeId, foreignNodeId, "node/test/bad'id"]) {
        expectError(await f.request('deviceFoldersSet', { meshId, ...entry('Wrong', { [id]: 'Wrong' }) }), 'invalid-assignment');
    }
    assert(!f.reads.includes("node/test/bad'id"));
    f.actor.siteadmin = 0xffffffff;
    expectError(await f.request('deviceFoldersSet', { meshId: foreignMeshId, ...entry('Wrong') }), 'forbidden');
    f.actor.siteadmin = 0;
    assert.equal(f.writes.length, 0);
    assert.deepEqual((await f.request('deviceFoldersSet', { meshId, ...entry('Allowed', { [ownNodeId]: 'Allowed' }) })).meshes, {
        [meshId]: entry('Allowed', { [ownNodeId]: 'Allowed' }), [otherMeshId]: entry('Other'),
    });
    delete f.group.links[meshId];
    expectError(await f.request('deviceFoldersSet', { meshId, ...entry('Revoked') }), 'forbidden');
    assert.equal(f.writes.length, 1);
    delete f.web.GetMeshRights;
    expectError(await f.request('deviceFoldersSet', { meshId, ...entry('No ACL API') }), 'group-state-unavailable');
});

test('revocations during storage I/O prevent the write and any stale read response', async () => {
    const f = fixture();
    f.actor.siteadmin = 0x100;
    const metaWrite = f.request('groupMetaSet', { ugrpId: groupId, meta: { notes: 'Denied' } });
    f.actor.siteadmin = 0;
    expectError(await metaWrite, 'forbidden');
    const metaRead = f.request('groupMetaGet', { ugrpId: groupId });
    delete f.actor.links[groupId];
    expectError(await metaRead, 'forbidden');
    f.actor.links[groupId] = { rights: 1 };
    const folderWrite = f.request('deviceFoldersSet', { meshId, ...entry('Denied', { [ownNodeId]: 'Denied' }) });
    delete f.group.links[meshId];
    expectError(await folderWrite, 'forbidden');
    assert.equal(f.writes.length, 0);
    f.group.links[meshId] = { rights: 1 };
    const foldersRead = f.request('deviceFoldersGet');
    delete f.group.links[meshId];
    assert(!Object.hasOwn((await foldersRead).meshes, meshId));
});

test('revoking User Group management after storage accepts the metadata write leaves the outcome unconfirmed', async () => {
    const f = fixture();
    f.actor.siteadmin = 0x100;
    const set = f.db.Set;
    f.db.Set = (doc, reply) => set(doc, error => {
        f.actor.siteadmin = 0;
        reply(error);
    });
    expectError(await f.request('groupMetaSet', { ugrpId: groupId, meta: { notes: 'Updated' } }), 'write-unconfirmed');
    assert.equal(f.store.get(metaId(groupId)).notes, 'Updated');
});

test('revoking Machine Group management after storage accepts the folder write leaves the outcome unconfirmed', async () => {
    const f = fixture();
    const set = f.db.Set;
    f.db.Set = (doc, reply) => set(doc, error => {
        f.group.links[meshId].rights = 4;
        reply(error);
    });
    expectError(await f.request('deviceFoldersSet', { meshId, ...entry('Updated') }), 'write-unconfirmed');
    assert.deepEqual(f.store.get(entryId(meshId)).folders, ['Updated']);
});

test('revoking Machine Group management during folder readback leaves the outcome unconfirmed', async () => {
    const f = fixture();
    const getRows = f.db.GetAllIdsOfType;
    f.db.GetAllIdsOfType = (ids, domain, type, reply) => getRows(ids, domain, type, (error, rows) => {
        if (type === 'remoraDeviceFolder') f.group.links[meshId].rights = 4;
        reply(error, rows);
    });
    expectError(await f.request('deviceFoldersSet', { meshId, ...entry('Updated') }), 'write-unconfirmed');
    assert.deepEqual(f.store.get(entryId(meshId)).folders, ['Updated']);
});

test('legacy fallback is read-only and writes on distinct groups stay independent across Core instances', async () => {
    const f = fixture();
    const secondCore = remoraCore({ parent: { db: f.db, webserver: f.web } });
    const legacyBefore = structuredClone(f.store.get(legacyId));
    f.actor.links[otherMeshId].rights = 1;
    f.controls.omitBatchType = true;
    const [cleared, updated] = await Promise.all([
        f.request('deviceFoldersSet', { meshId, folders: [], assignments: {} }),
        f.request('deviceFoldersSet', { meshId: otherMeshId, ...entry('Updated') }, secondCore),
    ]);
    assert.equal(cleared.result, 'ok');
    assert.equal(updated.result, 'ok');
    assert.deepEqual((await f.request('deviceFoldersGet')).meshes, { [otherMeshId]: entry('Updated') });
    assert.deepEqual(f.store.get(legacyId), legacyBefore);
    assert.deepEqual(f.writes.map(doc => doc._id).sort(), [entryId(meshId), entryId(otherMeshId)].sort());
});

test('folder lookup and write failures return errors without leaking stored values', async () => {
    const f = fixture();
    const update = { meshId, ...entry('Change', { [ownNodeId]: 'Change' }) };
    f.controls.failRead = true;
    expectError(await f.request('deviceFoldersGet'), 'group-state-unavailable');
    expectError(await f.request('deviceFoldersSet', update), 'group-state-unavailable');
    assert.equal(f.writes.length, 0);
    f.controls.failRead = false;
    f.controls.failWrite = true;
    expectError(await f.request('deviceFoldersSet', update), 'write-unconfirmed');
    f.controls.failWrite = false;
    f.controls.loseWrite = true;
    expectError(await f.request('deviceFoldersSet', update), 'write-unconfirmed');
    assert.equal((await f.request('deviceFoldersGet')).meshes[meshId].folders[0], 'First');
});

test('a damaged current folder record cannot expose its legacy value or be overwritten', async () => {
    const f = fixture();
    f.store.set(entryId(meshId), { _id: entryId(meshId), type: 'different-type', domain: 'test', meshid: meshId });
    expectError(await f.request('deviceFoldersGet'), 'group-state-unavailable');
    expectError(await f.request('deviceFoldersSet', { meshId, folders: [], assignments: {} }), 'group-state-unavailable');
    assert.equal(f.writes.length, 0);
});

test('a same-group overwrite before readback is reported as unconfirmed', async () => {
    const f = fixture();
    const secondCore = remoraCore({ parent: { db: f.db, webserver: f.web } });
    const [first, second] = await Promise.all([
        f.request('deviceFoldersSet', { meshId, ...entry('First writer') }),
        f.request('deviceFoldersSet', { meshId, ...entry('Second writer') }, secondCore),
    ]);
    expectError(first, 'write-unconfirmed');
    assert.equal(second.result, 'ok');
    assert.deepEqual((await f.request('deviceFoldersGet')).meshes[meshId], entry('Second writer'));
});

test('a device moved during the write is filtered from reads and prevents success for its assignment', async () => {
    const f = fixture();
    const set = f.db.Set;
    f.db.Set = (doc, reply) => set(doc, error => {
        f.store.get(ownNodeId).meshid = otherMeshId;
        reply(error);
    });
    expectError(await f.request('deviceFoldersSet', { meshId, ...entry('New', { [ownNodeId]: 'New' }) }), 'write-unconfirmed');
    assert.deepEqual((await f.request('deviceFoldersGet')).meshes[meshId], entry('New'));
});
