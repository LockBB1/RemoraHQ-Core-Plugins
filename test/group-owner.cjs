'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {remoraCore}=require('../remoraCore.js');
const owner='ugrp/test/old',mesh='mesh/test/group',actor={_id:'user/test/actor',domain:'test',siteadmin:0};
function fixture({error=false,native=false}={}) {
  const document={_id:'remoraGroupOwner',type:'remoraGroupOwner',owners:{[mesh]:owner},unrelated:'preserve'},writes=[],calls=[];
  const plugin=remoraCore({parent:{db:{Get(id,cb){cb(error?Error('unavailable'):null,[document]);},Set(doc){writes.push(doc);}}}});
  async function request(action,parameters={},sessionOptions={}) {
    let response;
    const session={user:actor,send(value){assert.equal(response,undefined,'one reply');response=value;},...sessionOptions};
    if(native){session.remoraGroupOwnerCapabilities=async()=>1;session.remoraGroupOwnerTransfer=async(command,reply)=>{calls.push({command,actor:session.user});reply({result:'ok',transferVersion:1,meshid:mesh,ownerId:command.ownerId,previousOwner:owner,operationId:command.operationId});};}
    plugin.serveraction({pluginaction:action,tag:'fixture',responseid:'fixture-response',...parameters},session);
    await new Promise(resolve=>setImmediate(resolve));
    assert(response);assert.equal(response.tag,'fixture');assert.equal(response.responseid,'fixture-response');
    return response;
  }
  return {document,writes,calls,request,plugin};
}
test('legacy metadata remains readable and capabilities reflect a live native session',async()=>{
  for(const native of [false,true]){const f=fixture({native});const r=await f.request('groupOwnerList');assert.equal(r.result,'ok');assert.deepEqual(r.owners,{[mesh]:owner});assert.equal(r.transferVersion,native?1:0);assert.equal(f.writes.length,0);}
});
test('all legacy owner writes including clear are rejected without DB writes or native delegation',async()=>{
  const f=fixture({native:true});for(const ugrpId of [owner,null,'']){const r=await f.request('groupOwnerSet',{groupId:mesh,ugrpId},{user:{...actor,siteadmin:0xffffffff}});assert.equal(r.error,'owner_client_upgrade_required');}assert.equal(f.writes.length,0);assert.equal(f.calls.length,0);assert.equal(f.document.owners[mesh],owner);
});
test('new writes preserve the authenticated actor and delegate only the bounded transfer arguments',async()=>{
  const f=fixture({native:true}),operationId='a'.repeat(32),ownerId='user/test/new';
  const r=await f.request('groupOwnerSet',{groupId:mesh,ownerId,expectedOwner:owner,operationId,userid:'user/test/spoof'});
  assert.equal(r.result,'ok');assert.deepEqual(f.calls[0],{actor,command:{meshid:mesh,ownerId,expectedOwner:owner,operationId}});assert.equal(f.writes.length,0);assert.equal(f.plugin.groupOwnerTransferProtocol,1);
});
test('old native runtime and failed owner reads fail closed',async()=>{
  const f=fixture();assert.equal((await f.request('groupOwnerSet',{groupId:mesh,ownerId:'user/test/new',expectedOwner:owner,operationId:'a'.repeat(32)})).error,'owner_transactions_unavailable');
  const bad=fixture({error:true});assert.equal((await bad.request('groupOwnerList')).error,'owner_state_unavailable');assert.equal(bad.writes.length,0);
});

test('preflight delegates only the exact principal to the authenticated native session',async()=>{
  const f=fixture({native:true}),ownerId='user/test/new',calls=[];
  const result=await f.request('groupOwnerValidate',{ownerId,userid:'user/test/spoof',includeDirectory:true},{remoraGroupOwnerValidate:async(command,reply)=>{calls.push(command);reply({result:'ok',ownerId:command.ownerId,validationVersion:1});}});
  assert.equal(result.result,'ok');assert.deepEqual(calls,[{ownerId}]);assert.equal(f.writes.length,0);
  const old=fixture();assert.equal((await old.request('groupOwnerValidate',{ownerId})).error,'owner_transactions_unavailable');
});
