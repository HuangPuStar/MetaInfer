import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutoController } from '../host/auto.js';
import { buildBranchReport } from '../host/experts/hierarchy.js';
import { buildBranchCandidateQueue } from '../host/experts/candidates.js';
import { createReviewPass } from '../host/experts/review-pass.js';
import { createEventsAndObservers } from '../host/lab/events-and-observers.js';

const note = '请确认是否更换执行环境';
const lead = { analysis:'blocked', proposals:[], needUserDecision:true, note };
const failed = { id:'root', status:'completed', report:{success:false, summary:'missing dependency'}, timestamps:{completedAt:1} };

test('completed with a negative report is not a verified success', () => {
  const report = buildBranchReport({branchId:'root', nodes:[failed]});
  assert.equal(report.health,'dead');
  assert.deepEqual(report.reasonCodes,['branch_death']);
  assert.equal(report.verified.length,0);
  assert.equal(report.ruledOut[0].nodeId,'root');
});

function fixture({answer=lead, create=false, failLead=false}={}) {
  const project = {id:'p',config:{maxRunningNodes:1,resourcePools:{},auto:{idleCycleLimit:3}}};
  const nodes = [{...failed,report:{summary:'missing dependency'}}];
  const runs = [{id:'r0',role:'branch',status:'completed',lens:'root',startedAt:1,output:{candidates:[{title:'old candidate'}]}}];
  const old = buildBranchCandidateQueue({project,nodes,runs}).pending[0];
  project.candidateConsumptions = [{candidateId:old.candidateId,nodeId:'old'}];
  const events = [];
  const store = {listProjects:()=>[project],getProject:()=>project, listNodes:()=>nodes, listCycles:()=>[], listRuns:()=>runs, recentEvents:()=>[], maxEventSeq:()=>0};
  const commitMutations = async (_,mutations) => {
    for (const m of mutations) {
      if (m.op==='project.update') Object.assign(project,structuredClone(m.set));
      events.push(m);
    }
  };
  const evidence = [{nodeId:'root',field:'report.summary',quote:'missing dependency'}];
  const outputs = {
    branch:{branchId:'root',health:'dead',escalate:true,reasonCodes:['branch_death'],candidates:[],evidence},
    lead:answer, chief:{decision:'keep',reasonCode:'branch_death',verifiedEvidence:evidence,evidenceChain:evidence},
  };
  const {runHierarchyPass} = createReviewPass({requireProject:()=>project,store,commitMutations,
    withProjectLockIfNeeded:(_,fn)=>fn(),saveRun:async()=>{},
    runRole:async(_,role,cycle,prompt,schema,inputSnapshot)=>{
      const record={role,prompt,inputSnapshot:structuredClone(inputSnapshot),id:`r${runs.length}`,status:'completed',startedAt:runs.length+1,output:outputs[role]};
      runs.push(record);
      return {record,failure:role==='lead' && failLead};
    },
    applyAdvisorOutput:async()=>({createdNodeIds:create?['child']:[],rejected:[],proposalResults:[],createdCandidates:[]}),
  });
  const step = async id => {
    const cycle={id,skipped:[],errors:[],createdNodeIds:[]};
    await runHierarchyPass('p',cycle);return cycle;
  };
  return {project,nodes,runs,store,events,step};
}

test('the Lead answer takes precedence over a historical consumed queue',async()=>{
  const f=fixture();const c=await f.step('one');
  assert.equal(c.candidates.consumed,1);
  assert.equal(c.candidates.skipReason,`need user decision: ${note}`);
  assert.equal(c.skipped.find(r=>r.stage==='advisor').reason,c.candidates.skipReason);
  const empty=await fixture({answer:{...lead,needUserDecision:false}}).step('empty');
  assert.match(empty.lead.skipReason,/lead returned 0 proposals/);
});

test('fresh L0 branch death reaches Lead and Chief once even without a child; persists across noop',async()=>{
  const f=fixture(); const c=await f.step('one');
  for (const h of [c.hierarchy,(await f.step('two')).hierarchy]) {
    assert.equal(h.reports[0].health,'dead');assert.equal(h.reports[0].escalate,true);
    assert.deepEqual(h.reports[0].reasonCodes,['branch_death']);
    assert.deepEqual(h.escalations.root,['branch_death']);
  }
  assert.deepEqual(f.runs.find(r=>r.role==='lead').inputSnapshot.review.escalations.root,['branch_death']);
  assert.deepEqual(f.project.reviewEscalations.map(row=>row.codes),[['branch_death']]);
  const chiefs=f.runs.filter(r=>r.role==='chief');
  assert.equal(chiefs.length,1);assert.deepEqual(c.chiefRunIds,[chiefs[0].id]);
  assert.match(chiefs[0].prompt,/branch_death/);assert.doesNotMatch(chiefs[0].prompt,/already materialized/);
  assert.equal(f.events.filter(e=>e.eventType==='review/escalated').length,1);
  assert.ok(!f.events.some(e=>e.op==='node.put'));
});

test('a failed Lead cannot hide the branch exception or misattribute the stop to the candidate queue', async () => {
  const f=fixture({failLead:true});
  const c=await f.step('failed');
  assert.match(c.candidates.skipReason,/failed lead run/);
  assert.equal(c.chiefRunIds.length,1);
  assert.equal(f.project.reviewEscalations.length,1);
});

test('a node review already covering this branch must not get a second notification', async () => {
  const f=fixture({create:true});
  f.project.reviewEscalations=[{leadId:'lab-lead',branchId:'root',codes:['branch_death'],epoch:'one'}];
  const c=await f.step('one');
  assert.equal(c.chiefRunIds.length,0);
  assert.equal(f.project.reviewEscalations.length,1);
});

test('branch-only notification respects the existing epoch escalation quota',async()=>{
  const f=fixture();Object.assign(f.project.config,{maxEscalationsPerEpoch:1,reviewEpoch:'epoch'});
  f.project.reviewEscalations=[{leadId:'lab-lead',branchId:'other',codes:['conflict'],epoch:'epoch'}];
  await f.step('one');assert.equal(f.project.reviewEscalations.length,1);
  assert.ok(!f.runs.some(r=>r.role==='chief'));
});

for (const state of ['idle','running','planned']) test(`decision pause checks live queue: ${state}`,async()=>{
  const f=fixture();const events=[];
  const kernel={executor:{commit:async(_,request)=>{
    for(const m of request.mutations) {if(m.op==='project.update')Object.assign(f.project,m.set);else events.push(m);}
    return {ok:true};
  }}};
  const auto=createAutoController({store:f.store,kernel,orchestrator:{step:async()=>{
    if (state!=='idle') f.nodes.push({id:'next',status:state});
    return {created:[],started:[],errors:[],cycle:{lead,candidates:{skipReason:'all branch-report candidates consumed'}}};
  }}});
  try {
    await auto.start('p');await auto.tick();
    const status=auto.statusOf('p');
    if(state!=='idle'){assert.notEqual(status.status,'paused');return;}
    assert.equal(status.pauseReason,'needUserDecision');assert.equal(status.cycles,1);
    assert.ok(f.project.autoState.lastPlanSkip.includes(note));
    assert.equal(events.find(e=>e.type==='auto/paused').data.note,note);
  }finally{auto.dispose();}
});

test('observe filters expired pending intents before taking the tail and leaves storage untouched',()=>{
  const f=fixture();f.project.intents=[{id:'live',status:'pending',expiresAt:Date.now()+60000},{id:'legacy',status:'pending'},
    ...Array.from({length:20},(_,i)=>({id:`e${i}`,status:'pending',expiresAt:Date.now()}))];
  const svc=createEventsAndObservers({requireProject:()=>f.project,store:f.store});
  assert.deepEqual(svc.observe('p').pendingIntents.map(i=>i.id),['live','legacy']);
  assert.ok(f.project.intents.every(i=>i.status==='pending'));
});
