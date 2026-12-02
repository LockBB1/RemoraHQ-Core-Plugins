/**
 * RemoraHQ - Core MeshCentral plugin.
 *
 * MeshCentral loads this file via pluginHandler.js as:
 *     require('<pluginPath>/remoraCore/remoraCore.js').remoraCore(parent);
 *
 * The shortName is a clean camelCase JS identifier (no hyphens) — Mesh injects
 * `obj.<shortName>` into client-side JS via dot-notation, so any hyphen in
 * shortName produces a SyntaxError that breaks the entire frontend.
 *
 * Wire protocol (RemoraHQ ↔ Mesh ↔ this plugin):
 *   client → server: { action:'plugin', plugin:'remoraCore',
 *                      pluginaction:'<verb>', tag:'<correlation>',
 *                      responseid:'<correlation>', ...payload }
 *   server → client: { action:'plugin', plugin:'remoraCore',
 *                      pluginaction:'<verb>', tag, responseid,
 *                      result:'ok'|'error', ...data }
 *
 * The RemoraHQ MeshCentralTransport matches responses purely by `tag`/`responseid`,
 * so action/pluginaction echo is informational. We still echo both to keep traces
 * readable in DevTools.
 *
 * Server startup also runs a Mesh-patch verifier. The MeshCentral 1.3.1 overlay
 * lives in .setup/modules/meshcentral-overlay/. If a source marker or required MongoDB
 * pre-image setting is missing, the plugin dispatches a Critical event that
 * surfaces in the RemoraHQ Alerts feed.
 */

'use strict';

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

var PLUGIN_SHORT_NAME = 'remoraCore';
// 0.14.1 (RC-15.SEC) — register two new Mesh patches in REMORA_PATCHES:
//   meshuser-groupowner-enforce (SEC-1/2) + meshuser-changeuserpass-guard (SEC-3).
// 0.16.0 (Users Groups redesign Фаза 2 #88/#90) — groupMeta get/set (per-group
//   extended metadata: owner/workEmail/messengers/notes) + deviceFolders get/set
//   (shared per-machine-group folder view). New DB docs remoraGroupMeta:<ugrpId>
//   and remoraDeviceFolders. No Mesh-patch changes.
// 0.16.1 — monitor required SPA step-up, Chat, Event Logs and Desktop source anchors.
var PLUGIN_VERSION = '0.20.1';

// The cursor is local to this Core process. A different peer/restart requires Refresh.
async function userEventsPage(command, session, meshServer, cursorKey) {
    var user = session.user;
    function error(code) { return { result: 'error', error: code }; }
    function allowed() {
        var current = meshServer && meshServer.webserver && meshServer.webserver.users ? meshServer.webserver.users[user._id] : session.user;
        return !!session.user && session.user._id === user._id && !!current && ((current.siteadmin || 0) & 2) !== 0 && (current.domain || '') === domain;
    }
    if (!user || typeof user._id !== 'string' || ((user.siteadmin || 0) & 2) === 0) return error('forbidden');
    var domain = user.domain || '';
    if (!allowed()) return error('forbidden');
    var target = command.targetUser;
    var filter = command.filter == null ? null : command.filter;
    if (typeof target !== 'string' || target.length > 256 || target.split('/').length !== 3 || target.split('/')[0] !== 'user' || target.split('/')[1] !== domain || !target.split('/')[2]) return error('invalid-target');
    if (filter !== null && ['agentlog', 'relaylog'].indexOf(filter) < 0) return error('invalid-filter');
    if (command.pageSize != null && command.pageSize !== 50) return error('invalid-page-size');
    var db = meshServer && meshServer.db;
    if (!db || db.databaseType !== 3 || !db.eventsfile || typeof db.eventsfile.find !== 'function') return error('unsupported-db');
    var ObjectId;
    try { ObjectId = require(require.resolve('mongodb', { paths: [path.dirname(meshServer.webPublicPath)] })).ObjectId; }
    catch (_) { return error('unsupported-db'); }
    var now = Date.now(), state = { v: 1, actor: user._id, domain: domain, target: target, filter: filter, upper: now, expires: now + 1800000 };
    if (command.cursor != null) {
        try {
            if (typeof command.cursor !== 'string' || command.cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(command.cursor)) return error('invalid-cursor');
            var bytes = Buffer.from(command.cursor, 'base64url');
            var decipher = crypto.createDecipheriv('aes-256-gcm', cursorKey, bytes.subarray(0, 12));
            decipher.setAuthTag(bytes.subarray(12, 28));
            state = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
            if (state.v !== 1 || state.actor !== user._id || state.domain !== domain || state.target !== target || state.filter !== filter || !Number.isFinite(state.upper) || !Number.isFinite(state.expires) || state.expires < now || state.upper > now || !Number.isFinite(state.time) || !/^[a-f0-9]{24}$/.test(state.id) || ['next', 'previous'].indexOf(state.direction) < 0) return error('invalid-cursor');
        } catch (_) { return error('invalid-cursor'); }
    }
    var scope = { domain: domain, $or: [{ ids: { $in: [target] } }, { userid: target }] };
    if (filter !== null) scope.action = filter;
    function query(predicate, sort, limit, projection) {
        return db.eventsfile.find(predicate).project(projection).sort(sort).limit(limit).maxTimeMS(5000).toArray();
    }
    try {
        // Fail honestly on incompatible historical keys instead of silently losing records.
        if (!state.id) {
            var invalid = await query({ $and: [scope, { $or: [{ time: { $not: { $type: 'date' } } }, { _id: { $not: { $type: 'objectId' } } }] }] }, { _id: 1 }, 1, { _id: 1 });
            if (!allowed()) return error('forbidden');
            if (invalid.length) return error('unsupported-history');
        }
        var backwards = state.direction === 'previous';
        var timeBounds = { $lte: new Date(state.upper) };
        if (state.id) {
            if (backwards) timeBounds.$gte = new Date(state.time);
            else timeBounds.$lte = new Date(Math.min(state.upper, state.time));
        }
        var predicates = [scope, { time: timeBounds }];
        if (state.id) {
            var compare = backwards ? '$gt' : '$lt';
            var byTime = {}, byId = {};
            byTime[compare] = new Date(state.time); byId[compare] = new ObjectId(state.id);
            predicates.push({ $or: [{ time: byTime }, { time: new Date(state.time), _id: byId }] });
        }
        var docs = [], events = [], more = false, eventBytes = 2;
        function cursor(doc, direction) {
            var next = Object.assign({}, state, { time: doc.time.getTime(), id: doc._id.toHexString(), direction: direction });
            var iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', cursorKey, iv);
            var encrypted = Buffer.concat([cipher.update(JSON.stringify(next), 'utf8'), cipher.final()]);
            return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
        }
        function displayEvent(doc) {
            var event = { time: doc.time.toISOString(), payloadTruncated: false };
            ['action', 'etype', 'userid', 'nodeid', 'meshid', 'username', 'msg', 'ipaddr'].forEach(function (field) {
                if (doc[field] == null) return;
                if (typeof doc[field] !== 'string') { event.payloadTruncated = true; return; }
                // Bound response bytes even for a pathological historical event; keep its row/cursor.
                var max = field === 'msg' ? 8192 : 256;
                event[field] = doc[field].slice(0, max);
                if (doc[field].length > max) event.payloadTruncated = true;
            });
            if (doc.msgid != null) {
                if (Number.isFinite(doc.msgid)) event.msgid = doc.msgid; else event.payloadTruncated = true;
            }
            if (doc.msgArgs != null) {
                if (!Array.isArray(doc.msgArgs)) { event.payloadTruncated = true; }
                else {
                    if (doc.msgArgs.length > 32) event.payloadTruncated = true;
                    event.msgArgs = doc.msgArgs.slice(0, 32).map(function (value) {
                        try { if (Buffer.byteLength(JSON.stringify(value), 'utf8') <= 4096) return value; } catch (_) { }
                        event.payloadTruncated = true;
                        return null;
                    });
                }
            }
            if (doc.account != null) {
                event.account = {};
                ['name', 'realname'].forEach(function (field) {
                    if (doc.account[field] == null) return;
                    if (typeof doc.account[field] === 'string') {
                        event.account[field] = doc.account[field].slice(0, 256);
                        if (doc.account[field].length > 256) event.payloadTruncated = true;
                    } else event.payloadTruncated = true;
                });
                if (Number.isFinite(doc.account.siteadmin)) event.account.siteadmin = doc.account.siteadmin;
                else if (doc.account.siteadmin != null) event.payloadTruncated = true;
            }
            return event;
        }
        // Stream one BSON document per batch; never retain 51 potentially 16-MiB raw documents.
        var reader = db.eventsfile.find({ $and: predicates }).project({ _id: 1, time: 1, action: 1, etype: 1, userid: 1, nodeid: 1, meshid: 1, username: 1, msg: 1, ipaddr: 1, msgid: 1, msgArgs: 1, 'account.name': 1, 'account.realname': 1, 'account.siteadmin': 1 }).sort({ time: backwards ? 1 : -1, _id: backwards ? 1 : -1 }).limit(51).maxTimeMS(5000).batchSize(1);
        try {
            for await (var doc of reader) {
                if (!allowed()) return error('forbidden');
                if (events.length === 50) { more = true; break; }
                var event = displayEvent(doc);
                var bytesUsed = Buffer.byteLength(JSON.stringify(event), 'utf8') + 1;
                if (events.length && eventBytes + bytesUsed > 524288) { more = true; break; }
                events.push(event); eventBytes += bytesUsed;
                docs.push({ time: doc.time, _id: doc._id });
            }
        } finally { await reader.close(); }
        if (!allowed()) return error('forbidden');
        if (backwards) { docs.reverse(); events.reverse(); }
        return { result: 'ok', protocol: 1, targetUser: target, filter: filter, events: events,
            nextCursor: docs.length && (backwards || more) ? cursor(docs[docs.length - 1], 'next') : null,
            previousCursor: docs.length && (backwards ? more : !!state.id) ? cursor(docs[0], 'previous') : null };
    } catch (_) { return error('history-query-failed'); }
}

// RC-13.17 — Mesh-native default for event TTL (.meshcentral/origin/meshcentral/db.js:51).
// Mirrored here so we can report a meaningful retention value when the admin
// has not set `dbexpire.events` in config.json.
var DEFAULT_EVENTS_EXPIRE_DAYS = 20;

// Cap on per-user notifications history. FIFO — oldest items are dropped on
// append. Mesh DB stores the whole array under a single doc so we keep it
// small enough to read/write cheaply on every change.
var NOTIFICATIONS_CAP = 100;

// v0.8.0 (RC-14.24). Cap on per-user client-error history. Frontend
// ErrorBoundary fires reportClientError on operator request; we FIFO-cap
// to keep the DB doc small while still preserving recent triage info.
var CLIENT_ERRORS_CAP = 50;

function clientErrorsDocId(userid) { return 'remoraClientErrors:' + userid; }

// v0.10.0 (RC-14.26). Per-user saved-filter cap. Each entry is small
// (name + scope + flat params record) so the cap is mostly to keep
// the dropdown UI usable rather than to bound DB size.
var SAVED_FILTERS_CAP = 30;

function savedFiltersDocId(userid) { return 'remoraSavedFilters:' + userid; }

// v0.12.0 (RC-14.29). RemoraHQ permission model — a thin RBAC layer ON TOP of
// Mesh siteadmin/per-mesh rights for RemoraHQ-specific capabilities Mesh has no
// notion of. A super-admin (siteadmin === full) grants individual flags to
// individual users. Stored in ONE site-wide doc (not per-user): grants is a map
// `{ <userid>: { <flag>: true } }`. Super-admins implicitly hold every flag and
// are never stored. The whitelist below is the authoritative flag set — the
// frontend mirror lives in src/lib/contracts/remoraPermissions.ts. First
// consumer: canUseSystemTerminal gates the SYSTEM terminal option (was an
// interim role check in TerminalToolbar). NOTE: this is UI-authority only for
// now; true server-enforce of the SYSTEM shell (meshcore) is slot 14.14.
//   v0.12.6 (RC-15.13) — second flag canRemoteInstall gates the Remote Install
//   (WAC-style push) feature. Server-enforced in remoraTerminalBridge.serveraction
//   (the privileged plugin that runs the WinRM push), mirroring the
//   canUseSystemTerminal enforce point. Registering it here makes it appear in
//   permissionsSelf / permissionsList / the Access Policy UI automatically.
//   v0.13.0 (RC-15.M.1) - Access rework: flags become "per-role default +
//   per-user override". The doc gains a `roleDefaults` map
//   `{ <role>: { <flag>: bool } }` alongside the per-user `grants`. Effective
//   value = override (grants[user][flag], tri-state) ?? roleDefault[role][flag]
//   ?? false. Resolution by RemoraHQ role lives client-side (UI gating) and,
//   for the two server-enforced flags, independently in remoraTerminalBridge
//   (security boundary). roleDefaults starts empty and has no setter UI before
//   slot M.5, so effective == override == prior behaviour until then (additive,
//   zero regression). permissionsSetFlag now accepts explicit `false`
//   (force-off override) and `null` (clear -> inherit default).
// v0.15.0 (N.1 #12) — third flag canManageDeviceSessions gates the operator
//   "disconnect another user's session on a node" action (enforced + performed
//   in remoraTerminalBridge.endDeviceSession). Registering it here makes it
//   appear in the permission management UI (grants + roleDefaults). Default for
//   every non-super-admin role is OFF (super-admin holds it implicitly).
var REMORA_PERMISSIONS_DOC_ID = 'remoraPermissions';
var REMORA_PERMISSION_FLAGS = ['canRemoteInstall', 'canManageDeviceSessions'];
// Public read projection only: retired permission data stays in the DB but
// cannot be granted, inherited, or echoed as an active capability.
function publicPermissionMaps(maps) {
    var out = Object.create(null);
    if (!maps || typeof maps !== 'object') return out;
    Object.keys(maps).forEach(function (key) {
        var values = maps[key], clean = Object.create(null);
        if (!values || typeof values !== 'object') return;
        REMORA_PERMISSION_FLAGS.forEach(function (flag) {
            if (typeof values[flag] === 'boolean') clean[flag] = values[flag];
        });
        out[key] = clean;
    });
    return out;
}
// Roles a super-admin may set defaults for. super_admin is excluded - it holds
// every flag implicitly and is locked-on in the UI. Mirrors REMORA_ROLES in
// src/lib/contracts/role.ts (minus super_admin).
var REMORA_ROLE_KEYS = ['administrator', 'operator', 'viewer', 'auditor'];

// Legacy ownership stays read-only. Visual UG labels use separate per-mesh docs.
var REMORA_GROUP_OWNER_DOC_ID = 'remoraGroupOwner';
// Loose id validators (mesh/<domain>/<seg>, ugrp/<domain>/<seg>; default domain
// is empty so the middle segment may be blank). Capped to bound the input.
var REMORA_MESH_ID_RE = /^mesh\/[^/]*\/[^/]{1,256}$/;
var REMORA_UGRP_ID_RE = /^ugrp\/[^/]*\/[^/]{1,256}$/;
function isSuperAdminUser(u) { return !!u && u.siteadmin === 0xFFFFFFFF; }

// v0.16.0 (Users Groups redesign, Фаза 2 #88) — extended per-user-group
// metadata Mesh has no notion of (Owner / Work Email / Messenger Links / Notes;
// assets land later). Stored per group in its own doc, shared across the group
// so every member sees the same data (replaces the Phase-1 localStorage view).
// SITERIGHT_USERGROUPS (0x100) = "can manage user groups" — the write gate
// alongside super-admin.
var SITERIGHT_USERGROUPS = 0x100;
var SITERIGHT_LOCKED = 0x20;
var MESHRIGHT_EDITMESH = 1;
function groupMetaDocId(ugrpId) { return 'remoraGroupMeta:' + ugrpId; }
function canManageUserGroupsUser(u) { return isSuperAdminUser(u) || (!!u && ((u.siteadmin || 0) & SITERIGHT_USERGROUPS) !== 0); }
function clampStr(v, max) { return (typeof v === 'string') ? v.slice(0, max) : ''; }
// Reject javascript:/data:/etc. messenger hrefs server-side (defence in depth
// with the client safeUrl). Allow only navigable schemes; scheme-less is fine
// (client prefixes https). Returns '' for an unsafe url so the label survives.
var REMORA_SAFE_URL_SCHEMES = ['http:', 'https:', 'mailto:', 'tel:', 'sms:', 'tg:', 'skype:', 'whatsapp:', 'msteams:'];
function safeMessengerUrl(raw) {
    var v = clampStr(raw, 512).trim();
    if (v.length === 0) return '';
    var m = /^([a-z][a-z0-9+.-]*):/i.exec(v);
    if (!m) return v; // scheme-less — client treats as https
    return (REMORA_SAFE_URL_SCHEMES.indexOf(m[1].toLowerCase() + ':') !== -1) ? v : '';
}
function sanitizeGroupMeta(raw) {
    var src = (raw && typeof raw === 'object') ? raw : {};
    var messengers = [];
    if (Array.isArray(src.messengers)) {
        for (var i = 0; i < src.messengers.length && messengers.length < 20; i++) {
            var m = src.messengers[i];
            if (!m || typeof m !== 'object') continue;
            var label = clampStr(m.label, 64).trim();
            var url = safeMessengerUrl(m.url);
            if (label.length === 0 && url.length === 0) continue;
            messengers.push({ label: label, url: url });
        }
    }
    return {
        owner: (typeof src.owner === 'string' && src.owner) ? src.owner.slice(0, 256) : null,
        workEmail: clampStr(src.workEmail, 256).trim(),
        messengers: messengers,
        notes: clampStr(src.notes, 4000)
    };
}

// Folder entries are scoped to a native Machine Group. The original shared
// document is a read-only fallback for groups with no replacement entry.
var REMORA_DEVICE_FOLDERS_DOC_ID = 'remoraDeviceFolders';
var REMORA_DEVICE_FOLDER_TYPE = 'remoraDeviceFolder';
// Native mesh/node keys use modified base64. Some DB adapters interpolate
// GetAllIdsOfType IDs into SQL, so callers must only pass safe IDs here.
var REMORA_FOLDER_MESH_ID_RE = /^mesh\/[A-Za-z0-9._-]*\/[A-Za-z0-9.@$+=_-]{1,256}$/;
var REMORA_FOLDER_NODE_ID_RE = /^node\/[A-Za-z0-9._-]*\/[A-Za-z0-9.@$+=_-]{1,256}$/;
var REMORA_META_OWNER_ID_RE = /^user\/[^/]*\/[^/]{1,256}$/;

function isRecord(value) { return value != null && typeof value === 'object' && !Array.isArray(value); }
function isScopedId(id, pattern, domain) {
    return typeof id === 'string' && pattern.test(id) && id.split('/')[1] === domain;
}
function deviceFolderDocId(meshId) { return REMORA_DEVICE_FOLDER_TYPE + ':' + meshId; }
function isDeviceFolderEntry(value) { return isRecord(value) && Array.isArray(value.folders) && isRecord(value.assignments); }

function sanitizeFolderEntry(raw) {
    var src = (raw && typeof raw === 'object') ? raw : {};
    var folders = [];
    if (Array.isArray(src.folders)) {
        for (var i = 0; i < src.folders.length && folders.length < 100; i++) {
            var name = clampStr(src.folders[i], 64).trim();
            if (name.length > 0 && folders.indexOf(name) === -1) folders.push(name);
        }
    }
    var assignments = {};
    var rawAssign = (src.assignments && typeof src.assignments === 'object') ? src.assignments : {};
    var keys = Object.keys(rawAssign);
    for (var k = 0; k < keys.length && k < 2000; k++) {
        var nodeId = keys[k];
        if (!REMORA_FOLDER_NODE_ID_RE.test(nodeId)) continue;
        var folder = clampStr(rawAssign[nodeId], 64).trim();
        if (folder.length > 0 && folders.indexOf(folder) !== -1) assignments[nodeId] = folder;
    }
    return { folders: folders, assignments: assignments };
}

function groupCustomizationError(error) { return { result: 'error', error: error }; }

function groupDbCall(db, method, args) {
    return new Promise(function (resolve, reject) {
        db[method].apply(db, args.concat(function (error, docs) {
            if (error) reject(error); else resolve(docs);
        }));
    });
}

async function getGroupCustomizationDoc(db, id, type) {
    var docs = await groupDbCall(db, 'Get', [id]);
    if (!Array.isArray(docs) || docs.length > 1 || (docs.length === 1 && (!docs[0] || docs[0]._id !== id || docs[0].type !== type))) {
        throw Error('Invalid group customization record');
    }
    return docs[0];
}

async function readGroupCustomizationRows(db, ids, domain, type) {
    var rows = new Map();
    for (var start = 0; start < ids.length; start += 256) {
        var batch = new Set(ids.slice(start, start + 256));
        var docs = await groupDbCall(db, 'GetAllIdsOfType', [Array.from(batch), domain, type]);
        if (!Array.isArray(docs)) throw Error('Invalid group customization query');
        for (var doc of docs) {
            // SQLite omits type from this projection, but filters on it in SQL.
            if (!doc || !batch.has(doc._id) || doc.domain !== domain || (doc.type != null && doc.type !== type) || rows.has(doc._id)) {
                throw Error('Invalid scoped group customization record');
            }
            rows.set(doc._id, doc);
        }
    }
    return rows;
}

function validGroupTarget(target, id, domain) {
    return !!target && target._id === id && target.domain === domain && target.deleted == null;
}

async function customizeGroupMeta(command, db, web, domain, currentActor) {
    var id = command.ugrpId;
    var write = command.pluginaction === 'groupMetaSet';
    if (typeof id !== 'string' || !REMORA_UGRP_ID_RE.test(id) || (write && !isRecord(command.meta))) return groupCustomizationError('invalid-input');
    function allowed() {
        var actor = currentActor();
        var group = web.userGroups[id];
        return actor && isScopedId(id, REMORA_UGRP_ID_RE, domain) && validGroupTarget(group, id, domain) &&
            (canManageUserGroupsUser(actor) || (!write && actor.links && actor.links[id] != null && group.links && group.links[actor._id] != null));
    }
    if (!allowed()) return groupCustomizationError('forbidden');
    var docId = groupMetaDocId(id);
    var doc = await getGroupCustomizationDoc(db, docId, 'remoraGroupMeta');
    if (doc && doc.ugrpId !== id) return groupCustomizationError('group-state-unavailable');
    if (!allowed()) return groupCustomizationError('forbidden');
    var meta = sanitizeGroupMeta(write ? command.meta : doc);
    if (!isScopedId(meta.owner, REMORA_META_OWNER_ID_RE, domain)) meta.owner = null;
    if (write) {
        var writeId = crypto.randomBytes(16).toString('hex');
        var next = Object.assign({}, doc, meta, { _id: docId, type: 'remoraGroupMeta', ugrpId: id, updatedAt: Date.now(), writeId: writeId });
        try {
            await groupDbCall(db, 'Set', [next]);
            if (!allowed()) return groupCustomizationError('write-unconfirmed');
            doc = await getGroupCustomizationDoc(db, docId, 'remoraGroupMeta');
            if (!allowed() || !doc || doc.writeId !== writeId) return groupCustomizationError('write-unconfirmed');
        } catch (_) { return groupCustomizationError('write-unconfirmed'); }
    }
    return { result: 'ok', meta: meta };
}

async function customizeDeviceFolders(command, db, web, domain, currentActor) {
    var write = command.pluginaction === 'deviceFoldersSet';
    var meshId = command.meshId;
    function canUseMesh(actor, id, manage) {
        var mesh = web.meshes[id];
        return actor && isScopedId(id, REMORA_FOLDER_MESH_ID_RE, domain) && validGroupTarget(mesh, id, domain) &&
            (manage ? (web.GetMeshRights(actor, id) & MESHRIGHT_EDITMESH) !== 0 : web.IsMeshViewable(actor, id) === true);
    }
    if (typeof web.GetAllMeshIdWithRights !== 'function' || typeof web.IsMeshViewable !== 'function' ||
        (write && typeof web.GetMeshRights !== 'function')) return groupCustomizationError('group-state-unavailable');

    var writeId;
    if (write) {
        if (typeof meshId !== 'string' || !REMORA_MESH_ID_RE.test(meshId) || !Array.isArray(command.folders) || !isRecord(command.assignments)) {
            return groupCustomizationError('invalid-input');
        }
        if (!canUseMesh(currentActor(), meshId, true)) return groupCustomizationError('forbidden');
        var entry = sanitizeFolderEntry(command);
        var ids = Object.keys(entry.assignments);
        if (ids.length !== Object.keys(command.assignments).length || ids.some(function (id) { return !isScopedId(id, REMORA_FOLDER_NODE_ID_RE, domain); })) {
            return groupCustomizationError('invalid-assignment');
        }
        var existing = await getGroupCustomizationDoc(db, deviceFolderDocId(meshId), REMORA_DEVICE_FOLDER_TYPE);
        if (!canUseMesh(currentActor(), meshId, true)) return groupCustomizationError('forbidden');
        if (existing && (existing.domain !== domain || existing.meshid !== meshId || !isDeviceFolderEntry(existing))) {
            return groupCustomizationError('group-state-unavailable');
        }
        var nodes = await readGroupCustomizationRows(db, ids, domain, 'node');
        if (!canUseMesh(currentActor(), meshId, true)) return groupCustomizationError('forbidden');
        if (ids.some(function (id) { var node = nodes.get(id); return !node || node.meshid !== meshId || node.deleted != null; })) {
            return groupCustomizationError('invalid-assignment');
        }
        writeId = crypto.randomBytes(16).toString('hex');
        var record = Object.assign({ _id: deviceFolderDocId(meshId), type: REMORA_DEVICE_FOLDER_TYPE, domain: domain, meshid: meshId, writeId: writeId }, entry);
        try { await groupDbCall(db, 'Set', [record]); }
        catch (_) { return groupCustomizationError('write-unconfirmed'); }
    }

    try {
        var actor = currentActor();
        if (!actor || (write && !canUseMesh(actor, meshId, true))) return groupCustomizationError(write ? 'write-unconfirmed' : 'forbidden');
        var visible = web.GetAllMeshIdWithRights(actor).filter(function (id) { return canUseMesh(actor, id, false); });
        var stored = await readGroupCustomizationRows(db, visible.map(deviceFolderDocId), domain, REMORA_DEVICE_FOLDER_TYPE);
        if (write) {
            var saved = stored.get(deviceFolderDocId(meshId));
            if (!saved || saved.writeId !== writeId) return groupCustomizationError('write-unconfirmed');
        }
        var legacy;
        if (visible.some(function (id) { return !stored.has(deviceFolderDocId(id)); })) {
            legacy = await getGroupCustomizationDoc(db, REMORA_DEVICE_FOLDERS_DOC_ID, REMORA_DEVICE_FOLDERS_DOC_ID);
            if (legacy && !isRecord(legacy.meshes)) throw Error('Invalid legacy device folders');
        }
        if (legacy) {
            // A typed lookup cannot distinguish a missing ID from a record with
            // bad type/domain. Confirm IDs before exposing any legacy value.
            var fallback = visible.filter(function (id) {
                return !stored.has(deviceFolderDocId(id)) && Object.prototype.hasOwnProperty.call(legacy.meshes, id);
            });
            for (var start = 0; start < fallback.length; start += 32) {
                await Promise.all(fallback.slice(start, start + 32).map(async function (id) {
                    var key = deviceFolderDocId(id);
                    var doc = await getGroupCustomizationDoc(db, key, REMORA_DEVICE_FOLDER_TYPE);
                    if (doc) stored.set(key, doc);
                }));
            }
        }
        var meshes = {}, lookup = new Set();
        for (var id of visible) {
            var doc = stored.get(deviceFolderDocId(id));
            var source = doc || (legacy && legacy.meshes[id]);
            if (source == null) continue;
            if (!isDeviceFolderEntry(source) || (doc && (doc.meshid !== id || doc.domain !== domain))) throw Error('Invalid device folder entry');
            var folder = sanitizeFolderEntry(source);
            if (folder.folders.length === 0) continue;
            meshes[id] = folder;
            for (var nodeId of Object.keys(folder.assignments)) {
                if (isScopedId(nodeId, REMORA_FOLDER_NODE_ID_RE, domain)) lookup.add(nodeId);
            }
        }
        var members = await readGroupCustomizationRows(db, Array.from(lookup), domain, 'node');
        actor = currentActor();
        if (!actor || (write && !canUseMesh(actor, meshId, true))) return groupCustomizationError(write ? 'write-unconfirmed' : 'forbidden');
        for (var id of Object.keys(meshes)) {
            if (!canUseMesh(actor, id, false)) { delete meshes[id]; continue; }
            for (var nodeId of Object.keys(meshes[id].assignments)) {
                var member = members.get(nodeId);
                if (!member || member.meshid !== id || member.deleted != null) {
                    if (write && id === meshId) return groupCustomizationError('write-unconfirmed');
                    delete meshes[id].assignments[nodeId];
                }
            }
        }
        return { result: 'ok', meshes: meshes };
    } catch (error) {
        if (write) return groupCustomizationError('write-unconfirmed');
        throw error;
    }
}

async function groupCustomization(command, session, meshServer) {
    var user = session.user;
    var domain = session.domain && session.domain.id;
    var web = meshServer && meshServer.webserver, db = meshServer && meshServer.db;
    var metadata = command.pluginaction === 'groupMetaGet' || command.pluginaction === 'groupMetaSet';
    var write = command.pluginaction === 'groupMetaSet' || command.pluginaction === 'deviceFoldersSet';
    if (!web || !db || !web.users || !(metadata ? web.userGroups : web.meshes) || typeof db.Get !== 'function' ||
        (!metadata && typeof db.GetAllIdsOfType !== 'function') || (write && typeof db.Set !== 'function')) {
        return groupCustomizationError('group-state-unavailable');
    }
    if (!user || typeof user._id !== 'string' || typeof domain !== 'string' || user.domain !== domain) return groupCustomizationError('forbidden');
    var userId = user._id;
    function currentActor() {
        var actor = web.users[userId];
        if (!session.user || session.user._id !== userId || !session.domain || session.domain.id !== domain ||
            !validGroupTarget(actor, userId, domain) || (!isSuperAdminUser(actor) && (actor.siteadmin & SITERIGHT_LOCKED) !== 0)) return null;
        return actor;
    }
    if (!currentActor()) return groupCustomizationError('forbidden');
    return metadata ? customizeGroupMeta(command, db, web, domain, currentActor) : customizeDeviceFolders(command, db, web, domain, currentActor);
}

// v0.9.0 (RC-14.23). CSV cell escape — wraps in quotes and doubles inner
// quotes when the value contains a delimiter, quote or newline. Numbers
// and bools pass through as their string form, null/undefined → "".
function csvCell(v) {
    if (v === null || v === undefined) return '';
    var s = (typeof v === 'string') ? v : String(v);
    if (s.indexOf(',') >= 0 || s.indexOf('"') >= 0 || s.indexOf('\n') >= 0 || s.indexOf('\r') >= 0) {
        return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
}

// RC-13.8.1 — msgid for "Signed in from new IP" notification, mirrors
// `REMORA_NOTIFICATION_LOGIN_NEW_IP` on the frontend side.
var NOTIFICATION_LOGIN_NEW_IP_MSGID = 9102;

// Cap on per-user stored login-IP set. Old entries are dropped FIFO when a
// fresh IP pushes the list over the limit, so a user who legitimately roams
// between many networks doesn't bloat their record indefinitely.
var LOGIN_IPS_CAP = 20;

// v0.12.3 (RC-14.8). Rate-limit for verifyAccountPassword. Without it an
// authenticated session can spam re-auth attempts → LDAP saturation + a
// timing oracle on the user's own password (pentest MED-1, CVSS 4.2). Keyed
// by user._id (the action only ever verifies the session user's OWN password,
// so per-user is the right granularity). In-memory only; resets on restart.
var VERIFY_PW_MAX = 5;
var VERIFY_PW_WINDOW_MS = 60000;
var verifyPwAttempts = {}; // userid -> { count, resetAt }

// Returns { allowed, retryAfterSec }. Counts the attempt when allowed.
function checkVerifyPwRateLimit(userid) {
    var now = Date.now();
    var e = verifyPwAttempts[userid];
    if (!e || now >= e.resetAt) {
        verifyPwAttempts[userid] = { count: 1, resetAt: now + VERIFY_PW_WINDOW_MS };
        return { allowed: true, retryAfterSec: 0 };
    }
    if (e.count >= VERIFY_PW_MAX) {
        return { allowed: false, retryAfterSec: Math.ceil((e.resetAt - now) / 1000) };
    }
    e.count++;
    return { allowed: true, retryAfterSec: 0 };
}

// Own-account TOTP verification has the same small attempt budget as password
// re-auth, but a separate bucket so the two gates do not starve each other.
var verifyTotpAttempts = Object.create(null);
function checkVerifyTotpRateLimit(userid) {
    var now = Date.now();
    var entry = verifyTotpAttempts[userid];
    if (!entry || now >= entry.resetAt) { entry = verifyTotpAttempts[userid] = { count: 0, resetAt: now + 60000 }; }
    if (entry.count >= 5) return false;
    entry.count++;
    return true;
}

function notificationsDocId(userId) {
    return 'remoraNotifications:' + String(userId);
}

function loginIpsDocId(userId) {
    return 'remoraLoginIps:' + String(userId);
}

function generateNotificationId() {
    return String(Date.now()) + '-' + Math.random().toString(36).slice(2, 10);
}

/**
 * Strip the `::ffff:` IPv4-in-IPv6 prefix that Node.js attaches to dual-stack
 * sockets. Mirrors meshuser.js::cleanRemoteAddr so the IP we persist matches
 * what Mesh displays elsewhere in the UI.
 */
function cleanRemoteAddr(addr) {
    if (typeof addr !== 'string') return '';
    if (addr.indexOf('::ffff:') === 0) return addr.substring(7);
    return addr;
}

/**
 * RC-13.8.1 — append a single notification straight to the DB doc.
 * Mirrors the `notificationsAppend` pluginaction handler but skips the WS
 * round-trip — useful from server-side hooks where there is no `session.send`.
 */
function appendNotificationDirect(obj, userId, msgid, kind, payload, cb) {
    var docId = notificationsDocId(userId);
    obj.meshServer.db.Get(docId, function (err, docs) {
        var items = [];
        if (!err && docs && docs.length > 0 && Array.isArray(docs[0].items)) {
            items = docs[0].items;
        }
        items.unshift({
            id: generateNotificationId(),
            msgid: msgid,
            kind: kind,
            ts: Date.now(),
            payload: payload || null,
            read: false
        });
        if (items.length > NOTIFICATIONS_CAP) items = items.slice(0, NOTIFICATIONS_CAP);
        obj.meshServer.db.Set({
            _id: docId,
            type: 'remoraNotifications',
            userid: userId,
            items: items
        }, function () { if (typeof cb === 'function') cb(null); });
    });
}

/**
 * Patches we expect to find present in the deployed Mesh install.
 * RETIRED 2026-06-02 (RC-15): webserver-spa-remorahq dropped — RemoraHQ now runs
 * behind nginx serving the SPA static from disk (try_files), so the Mesh SPA mount
 * is shadowed and no longer a dependency. Patch file kept for rollback. See
 * .documentation/RemoraHQ 2/INFRA/NGINX-SETUP.md.
 */
var MESH_PATCH_HINT = 'Verify the matching MeshCentral 1.3.1 setup module and follow its README before reapplying the overlay. Preserve Device Policy enforcement; base Install is not supported over policy. Restart MeshCentral after an approved update; source checks do not confirm endpoint delivery.';
var REMORA_PATCHES = [
    {
        name: 'pluginhandler-getpluginpermissions-guard',
        module: 'meshcentral/pluginHandler.js',
        marker: '// [REMORAHQ-PATCH pluginhandler-getpluginpermissions-guard v1.0.0 BEGIN]',
        hint: MESH_PATCH_HINT
    },
    {
        name: 'db-changestream-delete',
        module: 'meshcentral/db.js',
        marker: 'MODIFIED FOR REMORAHQ',
        hint: MESH_PATCH_HINT
    },
    {
        name: 'meshuser-addplugin-allowlist',
        module: 'meshcentral/meshuser.js',
        marker: '// [REMORAHQ-PATCH meshuser-addplugin-allowlist v1.0.0 BEGIN]',
        hint: MESH_PATCH_HINT
    },
    {
        name: 'meshuser-groupowner-enforce',
        module: 'meshcentral/meshuser.js',
        marker: '// [REMORAHQ-PATCH meshuser-groupowner-enforce v1.0.0 BEGIN]',
        hint: MESH_PATCH_HINT
    },
    {
        name: 'meshuser-changeuserpass-guard',
        module: 'meshcentral/meshuser.js',
        marker: '// [REMORAHQ-PATCH meshuser-changeuserpass-guard v1.0.0 BEGIN]',
        hint: MESH_PATCH_HINT
    },
    {
        name: 'meshuser-session-security-stepup',
        module: 'meshcentral/meshuser.js',
        marker: "'sessionSecurityStepUp': serverCommandSessionSecurityStepUp,",
        hint: MESH_PATCH_HINT
    },
    {
        name: 'webserver-stepup-persist',
        module: 'meshcentral/webserver.js',
        marker: "obj.app.post(url + 'stepup-persist.ashx', obj.bodyParser.urlencoded({ extended: false, limit: '4kb' }), handleStepUpPersistRequest);",
        hint: MESH_PATCH_HINT
    },
    {
        name: 'meshcore-chat-protocol11',
        module: 'meshcentral/agents/meshcore.js',
        marker: 'remoraChatStart(this, _chatOp);',
        hint: MESH_PATCH_HINT
    },
    {
        name: 'meshcore-eventlog',
        module: 'meshcentral/agents/meshcore.js',
        marker: "mesh.SendCommand({ action: 'msg', type: 'eventlog', sessionid: elSession, tag: elTag,",
        hint: MESH_PATCH_HINT
    },
    {
        name: 'meshcore-eventlog-native-buffer',
        module: 'meshcentral/agents/meshcore.js',
        marker: "var buffer = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.concat([chunk]);",
        hint: MESH_PATCH_HINT
    },
    {
        name: 'meshcore-desktop-local-end',
        module: 'meshcentral/agents/meshcore.js',
        marker: 'remoraEndDesktopByLocalUser(this.httprequest.desktop.kvm);',
        hint: MESH_PATCH_HINT
    },
    {
        name: 'meshrelay-desktop-local-end',
        module: 'meshcentral/meshrelay.js',
        marker: 'this.peer.send(\'{"ctrlChannel":"102938","type":"remoraDesktopEnded","version":1}\', finishLocalEnd);',
        hint: MESH_PATCH_HINT
    }
];

/**
 * Resolve the on-disk path of a Mesh module from the plugin's process. Returns
 * null if the module can't be located — caller treats null as "patch missing".
 */
function resolveModulePath(moduleName, meshServer) {
    // MeshCentral may run directly from a Git checkout, where it is not an
    // installed package and require.resolve('meshcentral/...') cannot find it.
    if (meshServer && typeof meshServer.webPublicPath === 'string' && moduleName.indexOf('meshcentral/') === 0) {
        var relative = moduleName.substring('meshcentral/'.length);
        if (!/^[A-Za-z0-9/_-]+\.js$/.test(relative)) return null;
        var root = path.dirname(meshServer.webPublicPath);
        var candidate = path.resolve(root, relative);
        if (fs.existsSync(candidate)) return candidate;
    }
    try {
        return require.resolve(moduleName);
    } catch (_e) {
        return null;
    }
}

/**
 * Read each patch target and check for the expected marker. Returns an object
 * { ok: boolean, missing: Array<{name, hint, reason}>, present: string[] }.
 * The check never throws — anything we can't verify is reported as missing,
 * so a stale Mesh install doesn't silently boot in degraded mode.
 */
function verifyMeshPatches(meshServer) {
    var missing = [];
    var present = [];
    for (var i = 0; i < REMORA_PATCHES.length; i++) {
        var patch = REMORA_PATCHES[i];
        var modulePath = resolveModulePath(patch.module, meshServer);
        if (!modulePath) {
            missing.push({ name: patch.name, hint: patch.hint, reason: 'module-not-resolved' });
            continue;
        }
        try {
            var content = fs.readFileSync(modulePath, 'utf8');
            if (content.indexOf(patch.marker) !== -1) {
                present.push(patch.name);
            } else {
                missing.push({ name: patch.name, hint: patch.hint, reason: 'marker-missing' });
            }
        } catch (e) {
            // v0.12.2 (RC-14.7): never expose the resolved filesystem path in the
            // response/alert — it leaks server FS structure to any viewer. Report
            // only the error code (ENOENT/EACCES/...), no path, no raw message.
            missing.push({ name: patch.name, hint: patch.hint, reason: 'read-error: ' + (e && e.code ? e.code : 'unknown') });
        }
    }
    // A source marker alone cannot prove that MongoDB can supply delete
    // pre-images. The db.js overlay inspects the server and collection first.
    if (meshServer && meshServer.db && meshServer.db.remoraDbDeleteEventsRequired === true && meshServer.db.remoraDbDeleteEventsReady !== true) {
        missing.push({
            name: 'db-changestream-delete-runtime',
            hint: 'Use MongoDB 6.0+ and enable changeStreamPreAndPostImages on the MeshCentral main collection before restarting MeshCentral.',
            reason: 'pre-images-unavailable'
        });
    }
    return { ok: missing.length === 0, missing: missing, present: present };
}

function getDomainIds(meshServer) {
    var domains = meshServer && meshServer.config && meshServer.config.domains;
    if (!domains || typeof domains !== 'object') return [''];

    var domainIds = Object.keys(domains);
    if (domainIds.length === 0) return [''];
    return domainIds;
}

function dispatchMissingPatchAlert(obj, report, missingNames) {
    var domainIds = getDomainIds(obj.meshServer);
    for (var i = 0; i < domainIds.length; i++) {
        obj.meshServer.DispatchEvent(['*', 'server-users'], obj, {
            etype: 'server',
            action: 'remora-mesh-patch-missing',
            msg: 'RemoraHQ Mesh patches missing: ' + missingNames + '. Review the matching MeshCentral 1.3.1 setup module before reapplying patches. See server log for fix hints.',
            msgArgs: report.missing,
            domain: domainIds[i]
        });
    }
}

module.exports.remoraCore = function (parent) {
    var obj = {};
    obj.parent = parent;
    obj.meshServer = parent.parent;
    // Retire transfer capability even while an older native successor is loaded.
    obj.groupOwnerTransferProtocol = 0;
    var userEventsCursorKey = crypto.randomBytes(32);

    obj.exports = ['serveraction'];

    /**
     * On startup, verify that all RemoraHQ Mesh patches are still applied.
     * If any are missing (typical scenario: Mesh was upgraded and the patches
     * were not re-applied), dispatch a Critical event so the RemoraHQ Alerts
     * page shows it within ~30 seconds of server start.
     */
    obj.server_startup = function () {
        console.log('[remoraCore] v' + PLUGIN_VERSION + ' loaded.');
        var report = verifyMeshPatches(obj.meshServer);
        if (report.ok) {
            console.log('[remoraCore] Mesh patches verified: ' + report.present.join(', '));
            return;
        }
        var missingNames = report.missing.map(function (m) { return m.name; }).join(', ');
        var hints = report.missing.map(function (m) { return '  - ' + m.name + ': ' + m.hint; }).join('\n');
        console.warn('[remoraCore] Mesh patches MISSING: ' + missingNames + '\n' + hints);

        if (!obj.meshServer || typeof obj.meshServer.DispatchEvent !== 'function') {
            console.warn('[remoraCore] DispatchEvent unavailable — alert NOT published.');
            return;
        }
        try {
            dispatchMissingPatchAlert(obj, report, missingNames);
        } catch (e) {
            console.warn('[remoraCore] DispatchEvent failed: ' + (e && e.message));
        }
    };

    /**
     * RC-13.8.1 — fires on every successful WebSocket login (meshuser.js:688).
     * We pull the user's source IP from the freshly-registered ws session,
     * compare with the stored set in `remoraLoginIps:<userid>`, and append a
     * notification if this IP is new. The very first login for a user
     * (no doc yet) is treated as initial registration — silent.
     */
    obj.hook_userLoggedIn = function (user) {
        try {
            if (!user || typeof user._id !== 'string') return;
            if (!obj.meshServer || !obj.meshServer.webserver || !obj.meshServer.db) return;
            var sessions = obj.meshServer.webserver.wssessions
                ? obj.meshServer.webserver.wssessions[user._id]
                : null;
            if (!Array.isArray(sessions) || sessions.length === 0) return;
            // Last entry is the ws that just connected (meshuser.js:407 pushes
            // before the callHook). `ws.clientIp` is stamped at line 399.
            var freshWs = sessions[sessions.length - 1];
            var ip = cleanRemoteAddr(freshWs && freshWs.clientIp);
            if (!ip) return;

            var docId = loginIpsDocId(user._id);
            obj.meshServer.db.Get(docId, function (err, docs) {
                var existing = (!err && docs && docs.length > 0 && Array.isArray(docs[0].ips))
                    ? docs[0].ips : null;
                var isFirstEver = existing === null;
                var ips = existing || [];
                var alreadyKnown = ips.indexOf(ip) >= 0;
                if (alreadyKnown) {
                    // Touch lastSeenAt only — no notification, no list mutation.
                    obj.meshServer.db.Set({
                        _id: docId, type: 'remoraLoginIps', userid: user._id,
                        ips: ips, lastIp: ip, lastSeenAt: Date.now()
                    }, function () {});
                    return;
                }
                // Append IP. Trim FIFO if we exceed the cap.
                ips.push(ip);
                if (ips.length > LOGIN_IPS_CAP) ips = ips.slice(ips.length - LOGIN_IPS_CAP);
                obj.meshServer.db.Set({
                    _id: docId, type: 'remoraLoginIps', userid: user._id,
                    ips: ips, lastIp: ip, lastSeenAt: Date.now()
                }, function () {
                    // First-ever login for this user — silent registration so
                    // existing accounts don't get a "new IP" notification on
                    // their very next login after plugin install.
                    if (isFirstEver) return;
                    appendNotificationDirect(
                        obj, user._id,
                        NOTIFICATION_LOGIN_NEW_IP_MSGID, 'login',
                        { ip: ip }
                    );
                });
            });
        } catch (e) {
            console.warn('[remoraCore] hook_userLoggedIn failed: ' + (e && e.message));
        }
    };

    /**
     * MeshCentral routes all `{action:'plugin', plugin:'<shortName>', ...}` WS
     * messages here. We dispatch on `command.pluginaction`.
     */
    obj.serveraction = function (command, dbGet, ws) {
        var session = dbGet || ws;
        if (!session || typeof session.send !== 'function') {
            return;
        }

        var pluginAction = String(command.pluginaction || '');
        var tag = command.tag;
        var responseid = command.responseid || tag;

        switch (pluginAction) {
            case 'ping': {
                session.send({
                    action: 'plugin',
                    plugin: PLUGIN_SHORT_NAME,
                    pluginaction: 'ping',
                    tag: tag,
                    responseid: responseid,
                    result: 'ok',
                    pong: true,
                    version: PLUGIN_VERSION,
                    capabilities: { userEventsPage: 1 },
                    server_time: new Date().toISOString()
                });
                return;
            }
            case 'userEventsPage': {
                userEventsPage(command, session, obj.meshServer, userEventsCursorKey).then(function (result) {
                    try { session.send(Object.assign({ action: 'plugin', plugin: PLUGIN_SHORT_NAME, pluginaction: 'userEventsPage', tag: tag, responseid: responseid }, result)); } catch (_) { }
                }).catch(function () {
                    try { session.send({ action: 'plugin', plugin: PLUGIN_SHORT_NAME, pluginaction: 'userEventsPage', tag: tag, responseid: responseid, result: 'error', error: 'history-query-failed' }); } catch (_) { }
                });
                return;
            }
            case 'verifyMeshPatches': {
                var report = verifyMeshPatches(obj.meshServer);
                session.send({
                    action: 'plugin',
                    plugin: PLUGIN_SHORT_NAME,
                    pluginaction: 'verifyMeshPatches',
                    tag: tag,
                    responseid: responseid,
                    result: 'ok',
                    report: report
                });
                return;
            }
            case 'verifyOwnTotp': {
                // v0.4.0 (RC-13.4): re-verify the signed-in user's currently
                // enrolled TOTP code. Used as the second factor in the gate
                // before disable / regenerate / clear backup codes.
                // Read the stored secret from the authenticated user's record.
                var sessionObj = dbGet;
                var token = typeof command.token === 'string' ? command.token : '';
                var failTotp = {
                    action: 'plugin',
                    plugin: PLUGIN_SHORT_NAME,
                    pluginaction: 'verifyOwnTotp',
                    tag: tag,
                    responseid: responseid,
                    result: 'ok',
                    valid: false
                };
                if (!/^\d{6}$/.test(token)) { session.send(failTotp); return; }
                var u = sessionObj && sessionObj.user;
                if (!u || typeof u.otpsecret !== 'string') { session.send(failTotp); return; }
                if (!checkVerifyTotpRateLimit(u._id)) { session.send(failTotp); return; }
                var otplib = null;
                try { otplib = require(require.resolve('otplib', { paths: [path.dirname(obj.meshServer.webPublicPath)] })); } catch (e) { otplib = null; }
                if (otplib == null) { session.send(failTotp); return; }
                try {
                    var verified = otplib.verifySync({ secret: u.otpsecret, token: token, epochTolerance: 60 });
                    session.send({
                        action: 'plugin',
                        plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'verifyOwnTotp',
                        tag: tag,
                        responseid: responseid,
                        result: 'ok',
                        valid: verified.valid === true
                    });
                } catch (e) {
                    session.send(failTotp);
                }
                return;
            }
            case 'verifyAccountPassword': {
                // v0.4.2 (RC-13.4.2): adds `pluginVersion` to every reply +
                // structured console logging so we can tell from one HAR
                // (a) which build of the plugin is actually loaded and
                // (b) why a re-auth attempt failed. Never logs the password.
                var sessionObj = dbGet;
                var webserver = ws;
                var password = typeof command.password === 'string' ? command.password : '';
                // Captured before we hand off to `authenticate` so the failure
                // reply can echo *what we tried* without leaking the password.
                // v0.12.3 (RC-14.8): dropped authMode/domainId from the reply —
                // they exposed the domain's auth backend + id to the client.
                // Kept server-side only (console.log below). The remaining
                // fields are username shape-hints, no PII beyond the caller's
                // own session.
                var diag = { usernameLen: 0, usernameHasDot: false, usernameHasAt: false, usernameSource: null };
                function sendVerifyReply(valid, reason, extra) {
                    var reply = {
                        action: 'plugin',
                        plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'verifyAccountPassword',
                        tag: tag,
                        responseid: responseid,
                        result: 'ok',
                        valid: valid === true,
                        pluginVersion: PLUGIN_VERSION,
                        reason: reason,
                        diag: diag
                    };
                    if (extra && typeof extra === 'object') {
                        for (var k in extra) { if (extra.hasOwnProperty(k)) reply[k] = extra[k]; }
                    }
                    session.send(reply);
                }
                if (!password) { sendVerifyReply(false, 'empty-password'); return; }
                if (!webserver) { sendVerifyReply(false, 'no-webserver'); return; }
                if (typeof webserver.authenticate !== 'function') { sendVerifyReply(false, 'no-authenticate-fn'); return; }
                var user = sessionObj && sessionObj.user;
                if (!user) { sendVerifyReply(false, 'no-session-user'); return; }
                // RC-14.8 rate-limit: 5 attempts / 60s per user. Checked before
                // the (expensive) LDAP bind to blunt brute-force + LDAP saturation.
                var rl = checkVerifyPwRateLimit(user._id);
                if (!rl.allowed) {
                    console.log('[remoraCore] verifyAccountPassword RATE-LIMITED: ' + user._id + ' retryAfter=' + rl.retryAfterSec + 's');
                    sendVerifyReply(false, 'rate-limited', { retryAfterSec: rl.retryAfterSec });
                    return;
                }
                var domainId = user.domain;
                var domain = null;
                try {
                    domain = webserver.parent && webserver.parent.config && webserver.parent.config.domains
                        ? webserver.parent.config.domains[domainId]
                        : null;
                } catch (e) { /* leave null */ }
                if (!domain) { sendVerifyReply(false, 'no-domain'); return; }
                try {
                    // v0.4.5 (RC-13.4.4): derive the LDAP bind handle from
                    // `user.email`. Rationale: LDAP-only Mesh deployments
                    // store user records keyed by opaque SID hex, so neither
                    // `user._id`'s shortname nor `user.name` (= display name
                    // from LDAP) is a valid bind handle. But the email
                    // address is mirrored from AD where the local-part is
                    // identical to sAMAccountName (corporate convention).
                    // Fallbacks (in order):
                    //   1) `user.email.split('@')[0]`   — primary path.
                    //   2) `user._id.split('/').pop()`  — legacy local accounts.
                    //   3) `user.name`                  — last-ditch.
                    var username = '';
                    var usernameSource = 'none';
                    if (typeof user.email === 'string' && user.email.indexOf('@') > 0) {
                        username = user.email.split('@')[0];
                        usernameSource = 'email-localpart';
                    } else if (user._id && user._id.indexOf('/') >= 0) {
                        username = user._id.split('/').pop();
                        usernameSource = 'id-shortname';
                    } else if (typeof user.name === 'string' && user.name) {
                        username = user.name;
                        usernameSource = 'user.name';
                    }
                    var authMode = (domain.auth || 'default'); // server-side log only
                    diag.usernameLen = username.length;
                    diag.usernameHasDot = username.indexOf('.') >= 0;
                    diag.usernameHasAt = username.indexOf('@') >= 0;
                    diag.usernameSource = usernameSource;
                    if (!username) { sendVerifyReply(false, 'no-username-source'); return; }
                    console.log('[remoraCore] verifyAccountPassword: sessionUser=' + user._id + ', auth=' + authMode + ', usernameSource=' + usernameSource + ', usernameLen=' + username.length);
                    webserver.authenticate(username, password, domain, function (err, returnedUserid) {
                        if (err) {
                            var errStr = (typeof err === 'string') ? err : (err && err.message) || 'auth-error';
                            console.log('[remoraCore] verifyAccountPassword FAIL: ' + errStr);
                            sendVerifyReply(false, 'auth-error:' + errStr);
                            return;
                        }
                        if (typeof returnedUserid !== 'string') {
                            console.log('[remoraCore] verifyAccountPassword FAIL: no-userid (auth=' + authMode + ')');
                            sendVerifyReply(false, 'no-returned-userid');
                            return;
                        }
                        if (returnedUserid !== user._id) {
                            console.log('[remoraCore] verifyAccountPassword FAIL: id-mismatch session=' + user._id + ' returned=' + returnedUserid);
                            sendVerifyReply(false, 'id-mismatch');
                            return;
                        }
                        console.log('[remoraCore] verifyAccountPassword OK');
                        sendVerifyReply(true, 'ok');
                    });
                } catch (e) {
                    console.log('[remoraCore] verifyAccountPassword EXCEPTION: ' + (e && e.message));
                    sendVerifyReply(false, 'exception');
                }
                return;
            }
            case 'getMeshVersion': {
                // v0.3.0 (RC-13.2): expose `meshServer.currentVer` to the frontend
                // so the RemoraHQ version-gate banner can decide supported / unsupported
                // without requiring SITERIGHT_UPDATESRV (Mesh's native `serverversion`
                // action is admin-gated). All callers are read-only — no side effects.
                var meshVersion = null;
                try {
                    if (obj.meshServer && typeof obj.meshServer.currentVer === 'string') {
                        meshVersion = obj.meshServer.currentVer;
                    }
                } catch (e) { /* ignore — return null */ }
                session.send({
                    action: 'plugin',
                    plugin: PLUGIN_SHORT_NAME,
                    pluginaction: 'getMeshVersion',
                    tag: tag,
                    responseid: responseid,
                    result: 'ok',
                    version: meshVersion
                });
                return;
            }
            case 'auditRetentionInfo': {
                // v0.7.0 (RC-13.17, P.8). Surfaces Mesh's `dbexpire.events`
                // retention policy so the RemoraHQ /audit page can warn the
                // admin when events older than N days are auto-purged.
                // Read-only, site-admin only — non-admin silently gets a
                // permission-denied reply so the banner can hide itself.
                var sessionObj2 = dbGet;
                var adminU = sessionObj2 && sessionObj2.user;
                if (!adminU || adminU.siteadmin !== 0xFFFFFFFF) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'auditRetentionInfo',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'forbidden'
                    });
                    return;
                }
                var args = (obj.meshServer && obj.meshServer.args) || {};
                var dbexpire = args.dbexpire || {};
                var rawEvents = (typeof dbexpire.events === 'number') ? dbexpire.events : null;
                var rawPower = (typeof dbexpire.powerevents === 'number') ? dbexpire.powerevents : null;
                var eventsExpireDays = (rawEvents != null) ? (rawEvents / 86400) : DEFAULT_EVENTS_EXPIRE_DAYS;
                var powerExpireDays = (rawPower != null) ? (rawPower / 86400) : 10;
                var dbType = 'unknown';
                try {
                    if (obj.meshServer && obj.meshServer.db && typeof obj.meshServer.db.databaseType === 'number') {
                        // 1=NeDB, 2=MongoDB, 3=MongoJS, 4=SQLite, 5=MariaDB, 6=PostgreSQL, 7=AceBase, 8=MySQL
                        var typeMap = { 1: 'nedb', 2: 'mongo', 3: 'mongojs', 4: 'sqlite', 5: 'mariadb', 6: 'postgres', 7: 'acebase', 8: 'mysql' };
                        dbType = typeMap[obj.meshServer.db.databaseType] || 'unknown';
                    }
                } catch (e) { /* ignore */ }
                session.send({
                    action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                    pluginaction: 'auditRetentionInfo',
                    tag: tag, responseid: responseid,
                    result: 'ok',
                    eventsExpireDays: eventsExpireDays,
                    powerExpireDays: powerExpireDays,
                    configuredExplicitly: (rawEvents != null),
                    dbType: dbType
                });
                return;
            }
            case 'savedFiltersList': {
                // v0.10.0 (RC-14.26). Per-user named filter snapshots for
                // /audit and /agents. Keyed by user._id so any signed-in
                // user gets their own list with no extra privilege check.
                var sfListCtx = dbGet;
                var sfListUser = sfListCtx && sfListCtx.user;
                if (!sfListUser || !obj.meshServer || !obj.meshServer.db) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'savedFiltersList',
                        tag: tag, responseid: responseid,
                        result: 'ok', items: []
                    });
                    return;
                }
                obj.meshServer.db.Get(savedFiltersDocId(sfListUser._id), function (err, docs) {
                    var items = [];
                    if (!err && docs && docs.length > 0 && Array.isArray(docs[0].items)) {
                        items = docs[0].items;
                    }
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'savedFiltersList',
                        tag: tag, responseid: responseid,
                        result: 'ok', items: items
                    });
                });
                return;
            }
            case 'savedFiltersSave': {
                var sfSaveCtx = dbGet;
                var sfSaveUser = sfSaveCtx && sfSaveCtx.user;
                if (!sfSaveUser || !obj.meshServer || !obj.meshServer.db) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'savedFiltersSave',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'no-session'
                    });
                    return;
                }
                var rawScope = String(command.scope || '');
                var rawName = String(command.name || '').trim();
                var rawParams = (command.params && typeof command.params === 'object') ? command.params : {};
                if (rawScope !== 'audit' && rawScope !== 'agents') {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'savedFiltersSave',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'invalid-scope'
                    });
                    return;
                }
                if (rawName.length === 0 || rawName.length > 80) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'savedFiltersSave',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'invalid-name'
                    });
                    return;
                }
                var sfDocId = savedFiltersDocId(sfSaveUser._id);
                obj.meshServer.db.Get(sfDocId, function (gerr, gdocs) {
                    var items = [];
                    if (!gerr && gdocs && gdocs.length > 0 && Array.isArray(gdocs[0].items)) {
                        items = gdocs[0].items;
                    }
                    // Flatten params to string-only key/value pairs — saved
                    // filters live in the URL / local-state world, no
                    // structured payloads.
                    var sanitized = {};
                    var paramKeys = Object.keys(rawParams);
                    for (var pk = 0; pk < paramKeys.length && pk < 40; pk++) {
                        var k = paramKeys[pk];
                        if (typeof k !== 'string' || k.length === 0 || k.length > 64) continue;
                        var v = rawParams[k];
                        if (v === null || v === undefined) continue;
                        sanitized[k] = (typeof v === 'string') ? v.slice(0, 256) : String(v).slice(0, 256);
                    }
                    var item = {
                        id: 'sf_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36),
                        scope: rawScope,
                        name: rawName.slice(0, 80),
                        params: sanitized,
                        createdAt: Date.now()
                    };
                    items.push(item);
                    if (items.length > SAVED_FILTERS_CAP) items = items.slice(-SAVED_FILTERS_CAP);
                    var sfDoc = (gdocs && gdocs.length > 0) ? gdocs[0] : { _id: sfDocId, type: 'remoraSavedFilters', userid: sfSaveUser._id };
                    sfDoc.items = items;
                    obj.meshServer.db.Set(sfDoc, function () {
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'savedFiltersSave',
                            tag: tag, responseid: responseid,
                            result: 'ok', item: item, total: items.length
                        });
                    });
                });
                return;
            }
            case 'savedFiltersDelete': {
                var sfDelCtx = dbGet;
                var sfDelUser = sfDelCtx && sfDelCtx.user;
                if (!sfDelUser || !obj.meshServer || !obj.meshServer.db) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'savedFiltersDelete',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'no-session'
                    });
                    return;
                }
                var delId = String(command.id || '');
                if (!delId) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'savedFiltersDelete',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'invalid-id'
                    });
                    return;
                }
                var delDocId = savedFiltersDocId(sfDelUser._id);
                obj.meshServer.db.Get(delDocId, function (gerr, gdocs) {
                    if (gerr || !gdocs || gdocs.length === 0 || !Array.isArray(gdocs[0].items)) {
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'savedFiltersDelete',
                            tag: tag, responseid: responseid,
                            result: 'ok', items: [], total: 0
                        });
                        return;
                    }
                    var keep = [];
                    for (var di = 0; di < gdocs[0].items.length; di++) {
                        if (gdocs[0].items[di].id !== delId) keep.push(gdocs[0].items[di]);
                    }
                    gdocs[0].items = keep;
                    obj.meshServer.db.Set(gdocs[0], function () {
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'savedFiltersDelete',
                            tag: tag, responseid: responseid,
                            result: 'ok', items: keep, total: keep.length
                        });
                    });
                });
                return;
            }
            case 'savedFiltersRename': {
                var sfRenCtx = dbGet;
                var sfRenUser = sfRenCtx && sfRenCtx.user;
                if (!sfRenUser || !obj.meshServer || !obj.meshServer.db) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'savedFiltersRename',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'no-session'
                    });
                    return;
                }
                var renId = String(command.id || '');
                var renName = String(command.name || '').trim();
                if (!renId || renName.length === 0 || renName.length > 80) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'savedFiltersRename',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'invalid-input'
                    });
                    return;
                }
                var renDocId = savedFiltersDocId(sfRenUser._id);
                obj.meshServer.db.Get(renDocId, function (gerr, gdocs) {
                    if (gerr || !gdocs || gdocs.length === 0 || !Array.isArray(gdocs[0].items)) {
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'savedFiltersRename',
                            tag: tag, responseid: responseid,
                            result: 'error', error: 'not-found'
                        });
                        return;
                    }
                    var renItem = null;
                    for (var ri = 0; ri < gdocs[0].items.length; ri++) {
                        if (gdocs[0].items[ri].id === renId) {
                            gdocs[0].items[ri].name = renName.slice(0, 80);
                            renItem = gdocs[0].items[ri];
                            break;
                        }
                    }
                    if (!renItem) {
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'savedFiltersRename',
                            tag: tag, responseid: responseid,
                            result: 'error', error: 'not-found'
                        });
                        return;
                    }
                    obj.meshServer.db.Set(gdocs[0], function () {
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'savedFiltersRename',
                            tag: tag, responseid: responseid,
                            result: 'ok', item: renItem
                        });
                    });
                });
                return;
            }
            case 'auditExport': {
                // v0.9.0 (RC-14.23). Site-admin-only audit export. Streams the
                // Mesh native `events` collection in CSV or JSONL between
                // `from` and `to` ISO timestamps. Single-shot reply by design
                // — pre-beta volumes fit in memory; if real deployments hit
                // the WS frame limit we'll split into chunk-stream in 14.23.1.
                var auditAdminCtx = dbGet;
                var auditAdmin = auditAdminCtx && auditAdminCtx.user;
                if (!auditAdmin || auditAdmin.siteadmin !== 0xFFFFFFFF) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'auditExport',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'forbidden'
                    });
                    return;
                }
                var fromMs = Date.parse(String(command.from || ''));
                var toMs = Date.parse(String(command.to || ''));
                if (!isFinite(fromMs) || !isFinite(toMs) || toMs < fromMs) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'auditExport',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'invalid-range'
                    });
                    return;
                }
                var format = (command.format === 'csv') ? 'csv' : 'jsonl';
                var domain = (auditAdmin.domain || '') + '';
                var fromDate = new Date(fromMs);
                var toDate = new Date(toMs);
                try {
                    // v0.9.1 — upstream `GetEventsTimeRange` requires a non-null
                    // msgid filter array (`msgid: { $in: msgids }`), which makes
                    // the "all events" use case impossible on NeDB / MongoDB /
                    // MongoJS backends. SQL backends special-case `ids === '*'`
                    // and ignore msgids, but those are the minority. Go direct
                    // to `eventsfile` and run the time-range query ourselves.
                    var db = obj.meshServer.db;
                    var dbType = (db && typeof db.databaseType === 'number') ? db.databaseType : 0;
                    var query = { domain: domain, time: { $gte: fromDate, $lte: toDate } };
                    var onDocs = function (err, docs) {
                        if (err || !Array.isArray(docs)) {
                            session.send({
                                action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                                pluginaction: 'auditExport',
                                tag: tag, responseid: responseid,
                                result: 'error', error: 'db-error:' + (err && err.message ? err.message : 'no-docs')
                            });
                            return;
                        }
                        var text;
                        if (format === 'csv') {
                            var rows = ['time,action,userid,nodeid,msgid,ip,msg'];
                            for (var i = 0; i < docs.length; i++) {
                                var d = docs[i] || {};
                                rows.push([
                                    csvCell(d.time ? new Date(d.time).toISOString() : ''),
                                    csvCell(d.action),
                                    csvCell(d.userid),
                                    csvCell(d.nodeid),
                                    csvCell(d.msgid),
                                    csvCell(d.ip),
                                    csvCell(d.msg)
                                ].join(','));
                            }
                            text = rows.join('\n') + '\n';
                        } else {
                            var lines = [];
                            for (var j = 0; j < docs.length; j++) {
                                try { lines.push(JSON.stringify(docs[j])); } catch (e) { /* skip cycles */ }
                            }
                            text = lines.join('\n') + '\n';
                        }
                        var fnameFrom = fromDate.toISOString().slice(0, 10);
                        var fnameTo = toDate.toISOString().slice(0, 10);
                        var filename = 'audit-' + fnameFrom + '_' + fnameTo + '.' + (format === 'csv' ? 'csv' : 'jsonl');
                        // Audit the export itself so a compromised admin can't
                        // silently exfiltrate the journal — the action lands
                        // in the same Mesh events stream we just emitted.
                        try {
                            if (obj.meshServer && obj.meshServer.DispatchEvent) {
                                obj.meshServer.DispatchEvent(['*'], obj, {
                                    etype: 'system',
                                    action: 'remora-audit-export',
                                    userid: auditAdmin._id,
                                    domain: domain,
                                    msgid: 9201,
                                    msgArgs: [filename, docs.length],
                                    msg: 'Audit export: ' + filename + ' (' + docs.length + ' events)',
                                    nolog: 0
                                });
                            }
                        } catch (e) { /* never fail the export on audit-emit */ }
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'auditExport',
                            tag: tag, responseid: responseid,
                            result: 'ok',
                            count: docs.length,
                            format: format,
                            filename: filename,
                            text: text
                        });
                    };
                    // Backend-specific query path. NeDB (1) + MongoJS (2) +
                    // MongoDB (3) all share a `find(query).sort().exec/toArray`
                    // shape but differ in cursor terminator. SQL backends
                    // (4-6, 8) fall back to GetEventsTimeRange's SQL path —
                    // that one IS special-cased on `ids = ['*']` upstream.
                    if (dbType === 1 || dbType === 2) {
                        // NeDB / MongoJS
                        db.eventsfile.find(query).sort({ time: 1 }).exec(onDocs);
                    } else if (dbType === 3) {
                        // MongoDB native driver
                        db.eventsfile.find(query).sort({ time: 1 }).toArray(onDocs);
                    } else if (dbType === 4 || dbType === 5 || dbType === 6 || dbType === 8) {
                        // SQL backends: native helper works (ids='*' shortcut).
                        db.GetEventsTimeRange(['*'], domain, null, fromDate, toDate, onDocs);
                    } else {
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'auditExport',
                            tag: tag, responseid: responseid,
                            result: 'error', error: 'unsupported-db-type:' + dbType
                        });
                    }
                } catch (e) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'auditExport',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'exception:' + (e && e.message ? e.message : String(e))
                    });
                }
                return;
            }
            case 'reportClientError': {
                // v0.8.0 (RC-14.24). Frontend ErrorBoundary posts a captured
                // render-time error here. Any signed-in user may call so the
                // server keeps a per-user FIFO list under
                // `remoraClientErrors:<userid>`, capped at CLIENT_ERRORS_CAP.
                // No PII is stripped at this layer — operators submit their
                // own errors and the doc is keyed by their own userid.
                var sessionUser = dbGet;
                var reportingUser = sessionUser && sessionUser.user;
                if (!reportingUser || !obj.meshServer || !obj.meshServer.db) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'reportClientError',
                        tag: tag, responseid: responseid,
                        result: 'ok', stored: false
                    });
                    return;
                }
                var docId = clientErrorsDocId(reportingUser._id);
                obj.meshServer.db.Get(docId, function (gerr, gdocs) {
                    var items = [];
                    if (!gerr && gdocs && gdocs.length > 0 && Array.isArray(gdocs[0].items)) {
                        items = gdocs[0].items;
                    }
                    items.push({
                        at: Date.now(),
                        userid: reportingUser._id,
                        message: typeof command.message === 'string' ? command.message.slice(0, 4000) : '',
                        stack: typeof command.stack === 'string' ? command.stack.slice(0, 8000) : '',
                        componentStack: typeof command.componentStack === 'string' ? command.componentStack.slice(0, 8000) : '',
                        version: typeof command.version === 'string' ? command.version.slice(0, 64) : '',
                        buildNumber: typeof command.buildNumber === 'number' ? command.buildNumber : 0,
                        userAgent: typeof command.userAgent === 'string' ? command.userAgent.slice(0, 512) : '',
                        href: typeof command.href === 'string' ? command.href.slice(0, 512) : ''
                    });
                    if (items.length > CLIENT_ERRORS_CAP) items = items.slice(-CLIENT_ERRORS_CAP);
                    var doc = (gdocs && gdocs.length > 0) ? gdocs[0] : { _id: docId, type: 'remoraClientErrors', userid: reportingUser._id };
                    doc.items = items;
                    obj.meshServer.db.Set(doc, function () {
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'reportClientError',
                            tag: tag, responseid: responseid,
                            result: 'ok', stored: true
                        });
                    });
                });
                return;
            }
            case 'notificationsList': {
                // v0.5.0 (RC-13.7.3). Returns the persistent notifications
                // history for the signed-in user. Storage: a single doc in
                // the main Mesh DB collection keyed by `remoraNotifications:<userid>`.
                // The same KV API is used by Mesh itself for every doc type,
                // so no extra DB infrastructure is required.
                var sessionObj = dbGet;
                var u = sessionObj && sessionObj.user;
                if (!u || !obj.meshServer || !obj.meshServer.db) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'notificationsList',
                        tag: tag, responseid: responseid,
                        result: 'ok', items: []
                    });
                    return;
                }
                obj.meshServer.db.Get(notificationsDocId(u._id), function (err, docs) {
                    var items = [];
                    if (!err && docs && docs.length > 0 && Array.isArray(docs[0].items)) {
                        items = docs[0].items;
                    }
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'notificationsList',
                        tag: tag, responseid: responseid,
                        result: 'ok', items: items
                    });
                });
                return;
            }
            case 'notificationsAppend': {
                // v0.5.0. Adds a new notification at the head of the list
                // and trims to NOTIFICATIONS_CAP. Server stamps `ts` and
                // generates `id` — client supplies `msgid`, `kind`, and
                // optional `payload`. msgid is the Mesh i18n key (numeric);
                // kind is a free-form category string ('security', 'login',
                // 'system') the client uses for icon/severity routing.
                var sessionObj = dbGet;
                var u = sessionObj && sessionObj.user;
                if (!u || !obj.meshServer || !obj.meshServer.db) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'notificationsAppend',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'no-session-or-db'
                    });
                    return;
                }
                var item = {
                    id: generateNotificationId(),
                    msgid: (typeof command.msgid === 'number') ? command.msgid : 0,
                    kind: (typeof command.kind === 'string' && command.kind) ? command.kind : 'security',
                    ts: Date.now(),
                    payload: (command.payload && typeof command.payload === 'object') ? command.payload : null,
                    read: false
                };
                var docId = notificationsDocId(u._id);
                obj.meshServer.db.Get(docId, function (err, docs) {
                    var items = [];
                    if (!err && docs && docs.length > 0 && Array.isArray(docs[0].items)) {
                        items = docs[0].items;
                    }
                    items.unshift(item);
                    if (items.length > NOTIFICATIONS_CAP) items = items.slice(0, NOTIFICATIONS_CAP);
                    obj.meshServer.db.Set({
                        _id: docId,
                        type: 'remoraNotifications',
                        userid: u._id,
                        items: items
                    }, function () {
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'notificationsAppend',
                            tag: tag, responseid: responseid,
                            result: 'ok', item: item, total: items.length
                        });
                    });
                });
                return;
            }
            case 'notificationsMarkRead': {
                // v0.5.0. Flips `read:true` on the given ids — or on every
                // item when `ids === 'all'`. Idempotent. Returns the updated
                // items so the caller can avoid a follow-up list call.
                var sessionObj = dbGet;
                var u = sessionObj && sessionObj.user;
                if (!u || !obj.meshServer || !obj.meshServer.db) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'notificationsMarkRead',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'no-session-or-db'
                    });
                    return;
                }
                var rawIds = command.ids;
                var markAll = (rawIds === 'all' || rawIds === '*');
                var idSet = {};
                if (Array.isArray(rawIds)) {
                    for (var k = 0; k < rawIds.length; k++) idSet[String(rawIds[k])] = true;
                }
                var docId2 = notificationsDocId(u._id);
                obj.meshServer.db.Get(docId2, function (err, docs) {
                    var items = [];
                    if (!err && docs && docs.length > 0 && Array.isArray(docs[0].items)) {
                        items = docs[0].items;
                    }
                    for (var j = 0; j < items.length; j++) {
                        if (markAll || idSet[String(items[j].id)]) items[j].read = true;
                    }
                    obj.meshServer.db.Set({
                        _id: docId2,
                        type: 'remoraNotifications',
                        userid: u._id,
                        items: items
                    }, function () {
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'notificationsMarkRead',
                            tag: tag, responseid: responseid,
                            result: 'ok', items: items
                        });
                    });
                });
                return;
            }
            case 'healthSummary': {
                // v0.11.0 (RC-14.25). Site-admin-only aggregate for the Health
                // Dashboard. Server-computed metrics the frontend cannot derive
                // on its own: live WS session count, event volume buckets, the
                // failed-login count, and the cross-user client-error count.
                // Everything else on the dashboard (agents online/total, pending
                // plugin updates, unread notifications) the client already has.
                var hsCtx = dbGet;
                var hsAdmin = hsCtx && hsCtx.user;
                if (!hsAdmin || hsAdmin.siteadmin !== 0xFFFFFFFF) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'healthSummary',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'forbidden'
                    });
                    return;
                }
                var now = Date.now();
                var ms24h = 24 * 60 * 60 * 1000;
                var ms7d = 7 * ms24h;
                var ms30d = 30 * ms24h;

                // Live WS sessions. wssessions maps userId -> array of sockets.
                var activeSessions = 0;
                var activeUsers = 0;
                try {
                    var wss = obj.meshServer && obj.meshServer.webserver
                        ? obj.meshServer.webserver.wssessions : null;
                    if (wss && typeof wss === 'object') {
                        var keys = Object.keys(wss);
                        activeUsers = keys.length;
                        for (var k = 0; k < keys.length; k++) {
                            var arr = wss[keys[k]];
                            if (Array.isArray(arr)) activeSessions += arr.length;
                        }
                    }
                } catch (e) { /* leave zeros */ }

                var hsDomain = (hsAdmin.domain || '') + '';

                // Step 2: count client errors in the last 24h across all users.
                var finishHealth = function (events, failedLogins24h) {
                    var clientErrors24h = 0;
                    var sendHealth = function () {
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'healthSummary',
                            tag: tag, responseid: responseid,
                            result: 'ok',
                            activeSessions: activeSessions,
                            activeUsers: activeUsers,
                            events: events,
                            failedLogins24h: failedLogins24h,
                            clientErrors24h: clientErrors24h,
                            serverTime: new Date().toISOString()
                        });
                    };
                    try {
                        obj.meshServer.db.GetAllType('remoraClientErrors', function (cerr, cdocs) {
                            if (!cerr && Array.isArray(cdocs)) {
                                for (var ci = 0; ci < cdocs.length; ci++) {
                                    var citems = cdocs[ci] && cdocs[ci].items;
                                    if (!Array.isArray(citems)) continue;
                                    for (var cj = 0; cj < citems.length; cj++) {
                                        var at = citems[cj] && citems[cj].at;
                                        if (typeof at === 'number' && (now - at) <= ms24h) clientErrors24h++;
                                    }
                                }
                            }
                            sendHealth();
                        });
                    } catch (e) { sendHealth(); }
                };

                // Step 1: one event scan over the last 30 days, bucketed locally.
                try {
                    var db = obj.meshServer.db;
                    var dbType = (db && typeof db.databaseType === 'number') ? db.databaseType : 0;
                    var fromDate = new Date(now - ms30d);
                    var query = { domain: hsDomain, time: { $gte: fromDate } };
                    var onEvents = function (err, docs) {
                        var events = { h24: 0, d7: 0, d30: 0 };
                        var failed = 0;
                        if (!err && Array.isArray(docs)) {
                            // Peer-replication dedup. In a multi-server peered
                            // cluster (mongoDbChangeStream) every peer re-stores
                            // each forwarded event, so an N-peer cluster writes
                            // N rows per real event. We collapse them with the
                            // SAME fingerprint the frontend Audit page uses
                            // (lib/transport/mappers/event.ts::dedupMeshEvents):
                            // (action, msgid, msgArgs[0]) with a 5s-bucket +
                            // userid + nodeid fallback when msgArgs is empty —
                            // so the dashboard counts match the Audit list.
                            var seen = Object.create(null);
                            for (var i = 0; i < docs.length; i++) {
                                var d = docs[i] || {};
                                var tms = d.time ? new Date(d.time).getTime() : 0;
                                if (!isFinite(tms) || tms === 0) continue;
                                var margs = Array.isArray(d.msgArgs) ? d.msgArgs : [];
                                var primary = margs.length > 0 ? String(margs[0] == null ? '' : margs[0]) : '';
                                // 5s time bucket is mandatory: for login/authfail
                                // msgArgs[0] is the client IP (not unique), so two
                                // genuine same-IP events must stay distinct while
                                // the near-simultaneous peer replicas collapse.
                                var bucket = Math.floor(tms / 5000);
                                var fp;
                                if (primary) {
                                    fp = (d.action || '') + '|' + (d.msgid == null ? '' : d.msgid) + '|' + primary + '|t' + bucket;
                                } else {
                                    fp = (d.action || '') + '|' + (d.msgid == null ? '' : d.msgid) + '|t' + bucket + '|' + (d.userid || '') + '|' + (d.nodeid || '');
                                }
                                if (seen[fp]) continue;
                                seen[fp] = true;
                                var age = now - tms;
                                if (age <= ms30d) events.d30++;
                                if (age <= ms7d) events.d7++;
                                if (age <= ms24h) {
                                    events.h24++;
                                    if (d.action === 'authfail') failed++;
                                }
                            }
                        }
                        finishHealth(events, failed);
                    };
                    if (dbType === 1 || dbType === 2) {
                        db.eventsfile.find(query).exec(onEvents);
                    } else if (dbType === 3) {
                        db.eventsfile.find(query).toArray(onEvents);
                    } else if (dbType === 4 || dbType === 5 || dbType === 6 || dbType === 8) {
                        db.GetEventsTimeRange(['*'], hsDomain, null, fromDate, new Date(now), onEvents);
                    } else {
                        finishHealth({ h24: 0, d7: 0, d30: 0 }, 0);
                    }
                } catch (e) {
                    finishHealth({ h24: 0, d7: 0, d30: 0 }, 0);
                }
                return;
            }
            case 'permissionsSelf': {
                // v0.12.0 (RC-14.29). Any signed-in user fetches their OWN
                // effective RemoraHQ flags — the UI gates on these (default
                // deny while loading). Super-admins get every flag true without
                // a DB read.
                var psUser = dbGet && dbGet.user;
                if (!psUser || !obj.meshServer || !obj.meshServer.db) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'permissionsSelf',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'no-session'
                    });
                    return;
                }
                // `flags` carries this user's per-user OVERRIDE (tri-state: a
                // key present as true/false forces that value; absent = inherit
                // the role default). `roleDefaults` is the full per-role map so
                // the client can resolve effective = override ?? roleDefault
                // ?? false against its own (client-derived) RemoraHQ role.
                var sendSelf = function (flags, roleDefaults) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'permissionsSelf',
                        tag: tag, responseid: responseid,
                        result: 'ok', flags: flags, roleDefaults: publicPermissionMaps(roleDefaults)
                    });
                };
                if (isSuperAdminUser(psUser)) {
                    var allFlags = {};
                    for (var sfI = 0; sfI < REMORA_PERMISSION_FLAGS.length; sfI++) allFlags[REMORA_PERMISSION_FLAGS[sfI]] = true;
                    sendSelf(allFlags, {});
                    return;
                }
                obj.meshServer.db.Get(REMORA_PERMISSIONS_DOC_ID, function (err, docs) {
                    var doc0 = (!err && docs && docs.length > 0) ? docs[0] : null;
                    var grants = (doc0 && doc0.grants && typeof doc0.grants === 'object') ? doc0.grants : {};
                    var roleDefaults = (doc0 && doc0.roleDefaults && typeof doc0.roleDefaults === 'object') ? doc0.roleDefaults : {};
                    var mine = grants[psUser._id] || {};
                    var flags = {};
                    for (var fi = 0; fi < REMORA_PERMISSION_FLAGS.length; fi++) {
                        var fname = REMORA_PERMISSION_FLAGS[fi];
                        // Preserve the tri-state: emit true/false only when the
                        // user has an explicit override, omit otherwise.
                        if (typeof mine[fname] === 'boolean') flags[fname] = mine[fname];
                    }
                    sendSelf(flags, roleDefaults);
                });
                return;
            }
            case 'permissionsList': {
                // v0.12.0 (RC-14.29). Super-admin-only: the full grants map for
                // the management UI. Frontend joins it with the Mesh user list.
                var plUser = dbGet && dbGet.user;
                if (!isSuperAdminUser(plUser) || !obj.meshServer || !obj.meshServer.db) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'permissionsList',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'forbidden'
                    });
                    return;
                }
                obj.meshServer.db.Get(REMORA_PERMISSIONS_DOC_ID, function (err, docs) {
                    var doc0 = (!err && docs && docs.length > 0) ? docs[0] : null;
                    var grants = (doc0 && doc0.grants && typeof doc0.grants === 'object') ? doc0.grants : {};
                    var roleDefaults = (doc0 && doc0.roleDefaults && typeof doc0.roleDefaults === 'object') ? doc0.roleDefaults : {};
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'permissionsList',
                        tag: tag, responseid: responseid,
                        result: 'ok', flags: REMORA_PERMISSION_FLAGS, grants: publicPermissionMaps(grants),
                        roleDefaults: publicPermissionMaps(roleDefaults), roles: REMORA_ROLE_KEYS
                    });
                });
                return;
            }
            case 'permissionsSetFlag': {
                // v0.12.0 (RC-14.29). Super-admin-only: grant/revoke one
                // whitelisted flag for one user. Returns the updated full map.
                var psfUser = dbGet && dbGet.user;
                if (!isSuperAdminUser(psfUser) || !obj.meshServer || !obj.meshServer.db) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'permissionsSetFlag',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'forbidden'
                    });
                    return;
                }
                // NOTE: the wire field is `targetUser`, NOT `userid` — Mesh's
                // command router overwrites `command.userid` with the REQUESTING
                // user's _id before serveraction runs, so a `userid` payload
                // would always resolve to the caller (super-admin), never the
                // target. (HAR-confirmed, RC-14.29.2.)
                var targetUserid = String(command.targetUser || '');
                var targetFlag = String(command.flag || '');
                // Tri-state per-user override (v0.13.0): true = force-on,
                // false = force-off, null/undefined = clear (inherit the role
                // default). `false` previously meant "delete"; with role
                // defaults it must persist as an explicit force-off.
                var hasValue = Object.prototype.hasOwnProperty.call(command, 'value');
                var rawValue = command.value;
                var clearOverride = !hasValue || rawValue === null;
                if (!clearOverride && rawValue !== true && rawValue !== false) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'permissionsSetFlag',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'invalid-input'
                    });
                    return;
                }
                if (!targetUserid || REMORA_PERMISSION_FLAGS.indexOf(targetFlag) < 0) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'permissionsSetFlag',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'invalid-input'
                    });
                    return;
                }
                obj.meshServer.db.Get(REMORA_PERMISSIONS_DOC_ID, function (gerr, gdocs) {
                    var doc = (!gerr && gdocs && gdocs.length > 0) ? gdocs[0] : { _id: REMORA_PERMISSIONS_DOC_ID, type: 'remoraPermissions' };
                    if (!doc.grants || typeof doc.grants !== 'object') doc.grants = {};
                    if (clearOverride) {
                        if (doc.grants[targetUserid]) {
                            delete doc.grants[targetUserid][targetFlag];
                            if (Object.keys(doc.grants[targetUserid]).length === 0) delete doc.grants[targetUserid];
                        }
                    } else {
                        if (!doc.grants[targetUserid] || typeof doc.grants[targetUserid] !== 'object') doc.grants[targetUserid] = {};
                        doc.grants[targetUserid][targetFlag] = rawValue;
                    }
                    obj.meshServer.db.Set(doc, function () {
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'permissionsSetFlag',
                            tag: tag, responseid: responseid,
                            result: 'ok', flags: REMORA_PERMISSION_FLAGS, grants: publicPermissionMaps(doc.grants)
                        });
                    });
                });
                return;
            }
            case 'permissionsSetRoleDefault': {
                // v0.13.0 (RC-15.M.1). Super-admin-only: set/clear the default
                // value of one whitelisted flag for one role. Stored under
                // `roleDefaults[role][flag]`. value true/false = explicit
                // default; null/absent = clear (flag inherits the hard-coded
                // false). super_admin cannot be targeted (locked-on in UI).
                var prdUser = dbGet && dbGet.user;
                if (!isSuperAdminUser(prdUser) || !obj.meshServer || !obj.meshServer.db) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'permissionsSetRoleDefault',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'forbidden'
                    });
                    return;
                }
                var prdRole = String(command.role || '');
                var prdFlag = String(command.flag || '');
                var prdHasValue = Object.prototype.hasOwnProperty.call(command, 'value');
                var prdRaw = command.value;
                var prdClear = !prdHasValue || prdRaw === null;
                if (REMORA_ROLE_KEYS.indexOf(prdRole) < 0 || REMORA_PERMISSION_FLAGS.indexOf(prdFlag) < 0 ||
                    (!prdClear && prdRaw !== true && prdRaw !== false)) {
                    session.send({
                        action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                        pluginaction: 'permissionsSetRoleDefault',
                        tag: tag, responseid: responseid,
                        result: 'error', error: 'invalid-input'
                    });
                    return;
                }
                obj.meshServer.db.Get(REMORA_PERMISSIONS_DOC_ID, function (rderr, rddocs) {
                    var doc = (!rderr && rddocs && rddocs.length > 0) ? rddocs[0] : { _id: REMORA_PERMISSIONS_DOC_ID, type: 'remoraPermissions' };
                    if (!doc.roleDefaults || typeof doc.roleDefaults !== 'object') doc.roleDefaults = {};
                    if (prdClear) {
                        if (doc.roleDefaults[prdRole]) {
                            delete doc.roleDefaults[prdRole][prdFlag];
                            if (Object.keys(doc.roleDefaults[prdRole]).length === 0) delete doc.roleDefaults[prdRole];
                        }
                    } else {
                        if (!doc.roleDefaults[prdRole] || typeof doc.roleDefaults[prdRole] !== 'object') doc.roleDefaults[prdRole] = {};
                        doc.roleDefaults[prdRole][prdFlag] = prdRaw;
                    }
                    obj.meshServer.db.Set(doc, function () {
                        session.send({
                            action: 'plugin', plugin: PLUGIN_SHORT_NAME,
                            pluginaction: 'permissionsSetRoleDefault',
                            tag: tag, responseid: responseid,
                            result: 'ok', flags: REMORA_PERMISSION_FLAGS, roles: REMORA_ROLE_KEYS,
                            roleDefaults: publicPermissionMaps(doc.roleDefaults)
                        });
                    });
                });
                return;
            }
            case 'groupOwnerList': {
                var golUser = dbGet && dbGet.user;
                var golWeb = obj.meshServer && obj.meshServer.webserver;
                function golReply(value) { session.send(Object.assign({ action: 'plugin', plugin: PLUGIN_SHORT_NAME, pluginaction: 'groupOwnerList', tag: tag, responseid: responseid }, value)); }
                if (!golUser || !golWeb || !obj.meshServer.db || typeof golWeb.GetAllMeshWithRights !== 'function') { golReply({ result: 'error', error: 'owner_state_unavailable' }); return; }
                var golActor = golWeb.users && golWeb.users[golUser._id];
                if (!golActor || (golActor.siteadmin !== 0xffffffff && ((golActor.siteadmin || 0) & 32))) { golReply({ result: 'error', error: 'forbidden' }); return; }
                var golMeshes = golWeb.GetAllMeshWithRights(golActor).filter(function (mesh) { return mesh.domain === golActor.domain && !mesh.deleted; });
                obj.meshServer.db.Get(REMORA_GROUP_OWNER_DOC_ID, function (error, docs) {
                    if (error) { golReply({ result: 'error', error: 'owner_state_unavailable' }); return; }
                    var legacy = docs && docs[0] && docs[0].owners || {}, owners = {}, offset = 0;
                    function next() {
                        if (offset >= golMeshes.length) { golReply({ result: 'ok', owners: owners, transferVersion: 0, labelVersion: golWeb.remoraGroupOwnerVisualOnly === 1 ? 1 : 0 }); return; }
                        var batch = golMeshes.slice(offset, offset += 256);
                        obj.meshServer.db.GetAllIdsOfType(batch.map(function (mesh) { return 'remoraGroupOwnerLabel:' + mesh._id; }), golActor.domain, 'remoraGroupOwnerLabel', function (readError, labels) {
                            if (readError || !Array.isArray(labels)) { golReply({ result: 'error', error: 'owner_state_unavailable' }); return; }
                            var byMesh = {};
                            labels.forEach(function (label) { byMesh[label._id] = label; });
                            for (var mesh of batch) {
                                var record = byMesh['remoraGroupOwnerLabel:' + mesh._id], id = record ? record.ownerId : legacy[mesh._id];
                                if (record && (record.meshid !== mesh._id || (record.type != null && record.type !== 'remoraGroupOwnerLabel') || record.domain !== golActor.domain || (id !== null && (typeof id !== 'string' || !REMORA_UGRP_ID_RE.test(id) || id.split('/')[1] !== golActor.domain)))) { golReply({ result: 'error', error: 'owner_state_unavailable' }); return; }
                                // An explicit null suppresses the legacy UG fallback; legacy User owners are never guessed.
                                if (typeof id === 'string' && REMORA_UGRP_ID_RE.test(id) && id.split('/')[1] === golActor.domain) owners[mesh._id] = id;
                            }
                            next();
                        });
                    }
                    next();
                });
                return;
            }
            case 'groupOwnerValidate': {
                session.send({ action: 'plugin', plugin: PLUGIN_SHORT_NAME, pluginaction: 'groupOwnerValidate', tag: tag, responseid: responseid, result: 'error', error: 'owner_client_upgrade_required' });
                return;
            }
            case 'groupOwnerSet': {
                session.send({ action: 'plugin', plugin: PLUGIN_SHORT_NAME, pluginaction: 'groupOwnerSet', tag: tag, responseid: responseid, result: 'error', error: 'owner_client_upgrade_required' });
                return;
            }
            case 'groupOwnerLabelSet': {
                var gosUser = dbGet && dbGet.user;
                var gosWeb = obj.meshServer && obj.meshServer.webserver;
                function gosReply(value) { session.send(Object.assign({ action: 'plugin', plugin: PLUGIN_SHORT_NAME, pluginaction: 'groupOwnerLabelSet', tag: tag, responseid: responseid }, value)); }
                var gosActor = gosUser && gosWeb && gosWeb.users && gosWeb.users[gosUser._id];
                var gosMesh = gosWeb && gosWeb.meshes && gosWeb.meshes[command.groupId];
                var gosOwner = command.ownerId;
                if (!gosActor || !gosMesh || gosMesh.deleted || gosMesh.domain !== gosActor.domain || !REMORA_MESH_ID_RE.test(command.groupId) || (gosActor.siteadmin !== 0xffffffff && ((gosActor.siteadmin || 0) & 32)) || typeof gosWeb.GetMeshRights !== 'function' || (gosWeb.GetMeshRights(gosActor, gosMesh) & 1) === 0) { gosReply({ result: 'error', error: 'forbidden' }); return; }
                if (gosWeb.remoraGroupOwnerVisualOnly !== 1) { gosReply({ result: 'error', error: 'owner_native_upgrade_required' }); return; }
                var gosGroup = typeof gosOwner === 'string' && gosWeb.userGroups && gosWeb.userGroups[gosOwner];
                if (gosOwner !== null && (!REMORA_UGRP_ID_RE.test(gosOwner) || !gosGroup || gosGroup.deleted || gosGroup.domain !== gosActor.domain || gosOwner.split('/')[1] !== gosActor.domain)) { gosReply({ result: 'error', error: 'owner_principal_unavailable' }); return; }
                var gosDoc = { _id: 'remoraGroupOwnerLabel:' + command.groupId, type: 'remoraGroupOwnerLabel', domain: gosActor.domain, meshid: command.groupId, ownerId: gosOwner };
                obj.meshServer.db.Set(gosDoc, function (error) {
                    if (error) { gosReply({ result: 'error', error: 'owner_state_unavailable' }); return; }
                    obj.meshServer.db.Get(gosDoc._id, function (readError, docs) {
                        if (readError || !docs || docs.length !== 1 || docs[0].ownerId !== gosOwner) { gosReply({ result: 'error', error: 'owner_label_unconfirmed' }); return; }
                        gosReply({ result: 'ok', labelVersion: 1, groupId: command.groupId, ownerId: gosOwner });
                    });
                });
                return;
            }
            case 'groupMetaGet':
            case 'groupMetaSet':
            case 'deviceFoldersGet':
            case 'deviceFoldersSet': {
                groupCustomization(command, session, obj.meshServer).catch(function () {
                    return groupCustomizationError('group-state-unavailable');
                }).then(function (result) {
                    try {
                        session.send(Object.assign({ action: 'plugin', plugin: PLUGIN_SHORT_NAME, pluginaction: pluginAction, tag: tag, responseid: responseid }, result));
                    } catch (_) { }
                });
                return;
            }
            default: {
                session.send({
                    action: 'plugin',
                    plugin: PLUGIN_SHORT_NAME,
                    pluginaction: pluginAction || 'unknown',
                    tag: tag,
                    responseid: responseid,
                    result: 'error',
                    error: 'unknown_pluginaction'
                });
                return;
            }
        }
    };

    return obj;
};
