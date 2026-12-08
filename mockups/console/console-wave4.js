/* Offline design only. This module never fetches, authenticates, starts an agent,
 * changes a policy, runs a workflow or submits a decision. All values are fixtures. */
(() => {
  const el=id=>document.getElementById(id);
  const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const link=(href,text,cls='button')=>`<a class="${cls}" href="${esc(href)}">${esc(text)}</a>`;
  const pill=(text,tone='neutral')=>window.KubernautStatus.badge(text,tone);
  const fact=(label,value)=>`<dl><dt>${esc(label)}</dt><dd>${esc(value)}</dd></dl>`;
  const line=(label,value)=>`<div class="study-line"><span>${esc(label)}</span><strong>${window.KubernautStatus.value(label,value)}</strong></div>`;
  const card=(title,body)=>`<section class="card"><h2>${esc(title)}</h2>${body}</section>`;
  const source=text=>`<p class="study-source">${esc(text)}</p>`;
  const note=(text,warning=false)=>`<p class="study-note ${warning?'study-warning':''}">${esc(text)}</p>`;
  const readStates=new Map();
  const filters={execution:'',audit:'',auditOutcome:''};
  const caseId='rr-demo-02';
  const runs=[
    {id:'we-demo-01',workflow:'increase-memory-limits-gitops-v1',workflowId:'wf-demo-01',case:'rr-demo-previous',target:'Deployment/demo-operator',phase:'Completed',application:'Confirmed',assessment:'Full',score:'0.00',signal:'No',time:'13:10 UTC',end:'13:12 UTC',ea:'ea-demo-01',engine:'tekton'},
    {id:'we-demo-02',workflow:'increase-container-memory',workflowId:'wf-demo-02',case:'rr-demo-checkout',target:'Deployment/checkout-api',phase:'Running',application:'Unknown',assessment:'Not started',score:null,signal:'Unknown',time:'14:07 UTC',end:null,ea:'ea-demo-02',engine:'job'},
    {id:'we-demo-03',workflow:'expand-volume-capacity-demo',workflowId:'wf-demo-03',case:'rr-demo-storage',target:'PersistentVolumeClaim/data-store',phase:'Failed',application:'Unknown',assessment:'NoExecution',score:null,signal:'Unknown',time:'13:52 UTC',end:'13:53 UTC',ea:'ea-demo-03',engine:'job'}
  ];
  const events=[
    {id:'evt-demo-decision',title:'Approval decision recorded',type:'Synthetic decision event',time:'2026-10-28 13:09:00 UTC',actor:'Morgan Lee · human reviewer',initiator:'Sam Chen · originating operator',outcome:'success',correlation:'rr-demo-previous',resource:'RemediationApprovalRequest/rar-demo-previous',category:'Approval · proposed sanitized projection',summary:'The authenticated reviewer approved the recorded proposal. This row is a synthetic attribution study, not an event vocabulary or API claim.',reason:'Reviewed the recorded evidence and bounded mitigation.',policy:'Historical hash not supplied in this fixture'},
    {id:'evt-demo-start',title:'Execution started',type:'workflowexecution.execution.started',time:'2026-10-28 13:10:00 UTC',actor:'WorkflowExecution controller · service',initiator:'Not supplied on this event',outcome:'success',correlation:'rr-demo-previous',resource:'WorkflowExecution/we-demo-01',category:'workflowexecution',summary:'The workflow execution started. Event success describes this operation, not the remediation outcome.',reason:'Not applicable to this service event',policy:'Not supplied on this event'},
    {id:'evt-demo-analysis',title:'Recorded analysis completed',type:'aianalysis.analysis.completed',time:'2026-10-28 13:57:00 UTC',actor:'AIAnalysis controller · service',initiator:'Not supplied on this event',outcome:'success',correlation:caseId,resource:'AIAnalysis/aa-demo-02',category:'analysis',summary:'Bounded recorded analysis completed. This view excludes raw provider transcripts, private reasoning and historical parameter values.',reason:'Not supplied on this event',policy:'Not supplied on this event'},
    {id:'evt-demo-failure',title:'Remediation lifecycle failed',type:'orchestrator.lifecycle.failed',time:'2026-10-28 13:53:00 UTC',actor:'Remediation Orchestrator · service',initiator:'Not supplied on this event',outcome:'failure',correlation:'rr-demo-storage',resource:'RemediationRequest/rr-demo-storage',category:'orchestration',summary:'A recorded lifecycle failure. The sanitized detail read, not arbitrary event_data, defines what can be displayed.',reason:'Not supplied on this event',policy:'Not supplied on this event'}
  ];
  const newScreens={
    overview:['Overview','Scoped attention and recorded work. No fleet-health, success-rate or live-capacity inference.'],
    case:['Recorded case','Lifecycle context is separate from the optional interactive workspace.'],
    executions:['Execution history','Recorded workflow executions. Completion, application and effectiveness are separate facts.'],
    execution:['Execution detail','Read-only execution identity and recorded lifecycle.'],
    verification:['Verification & outcome','Recorded assessment, not a promise that the original mechanism is corrected.'],
    policies:['Policies & audit','Read-only governance context with explicit ownership and provenance.'],
    policy:['Policy context','Two Rego engines — AIAnalysis and SignalProcessing · historical evaluation is not deployed policy.'],
    audit:['Audit trail','Attributable recorded events within an authorized scope. Read access is separate from approval rights.'],
    event:['Audit event','Sanitized recorded detail. An event outcome is not workload health.'],
    administration:['Administration','Console preferences are separate from platform configuration, credentials and access administration.'],
    settings:['Settings detail','Ownership determines where a setting can be changed. No platform write controls are enabled.'],
    blocked:['View unavailable','No protected record is substituted or revealed.']
  };
  for(const [id,[title,subtitle]] of Object.entries(newScreens)){
    const section=document.createElement('section');section.id='screen-'+id;section.hidden=true;
    section.innerHTML=`<div class="page-heading"><div><h1 tabindex="-1" id="${id}-heading">${title}</h1><p id="${id}-subtitle">${subtitle}</p></div>${pill('Design proposal · synthetic')}</div><div class="view-status" id="${id}-status" role="status" hidden></div><div class="view-content" id="${id}-content"></div>`;
    document.querySelector('.main > .foot').before(section);
  }
  function replaceFuture(prefix,id,href,label){
    const old=[...document.querySelectorAll('.nav-link.future')].find(n=>n.textContent.trim().startsWith(prefix));
    const a=document.createElement('a');a.className='nav-link';a.id=id;a.href=href;a.textContent=label;old.replaceWith(a);
  }
  replaceFuture('Overview','nav-overview','#overview','Overview');
  replaceFuture('Policies','nav-governance','#policies','Policies & audit');
  replaceFuture('Administration','nav-administration','#administration','Administration');
  document.querySelector('.main > .foot').textContent='DESIGN PROPOSAL · All content is synthetic. No operational requests, agent calls, policy/configuration writes, workflow runs or decision submissions. Source-backed shapes and unverified projection gaps are separated in the handoff. Not production code, full accessibility qualification or an editable Figma deliverable.';
  const mobile=document.createElement('button');mobile.className='button mobile-menu-control';mobile.type='button';mobile.id='mobile-menu';mobile.textContent='Console navigation';mobile.setAttribute('aria-controls','console-nav');mobile.setAttribute('aria-expanded','false');
  const nav=document.querySelector('.sidebar');nav.id='console-nav';nav.setAttribute('data-mobile-expanded','false');nav.before(mobile);
  mobile.addEventListener('click',()=>{const expanded=mobile.getAttribute('aria-expanded')!=='true';mobile.setAttribute('aria-expanded',String(expanded));nav.setAttribute('data-mobile-expanded',String(expanded));});
  const controls=document.createElement('span');controls.className='preview-fields';
  controls.innerHTML='<label>Access preview <select id="access-preview"><option value="operations">Operations review study</option><option value="approvals">Approval-only study</option></select></label><label id="remaining-state-control" hidden>View read <select id="remaining-read-state"><option value="ready">Ready</option><option value="loading">Loading</option><option value="empty">Confirmed empty</option><option value="partial">Partial / truncated</option><option value="stale">Stale snapshot</option><option value="unavailable">Unavailable</option><option value="forbidden">Permission denied</option></select></label><label id="outcome-control" hidden>Assessment <select id="outcome-preview"><option value="recorded">Recorded fixture</option><option value="partial">Partial</option><option value="in_progress">In progress</option><option value="no_data">No data</option><option value="SpecDrift">Spec drift</option><option value="Expired">Expired</option></select></label><label id="workspace-control" hidden>Workspace <select id="workspace-preview"><option value="idle">Recorded / idle</option><option value="streaming">Streaming preview</option><option value="backgrounded">Backgrounded</option><option value="disconnected">Disconnected</option><option value="terminal">Terminal / read only</option></select></label><label id="evidence-control" hidden>Related audit <select id="evidence-preview"><option value="unavailable">Unavailable</option><option value="partial">Partial</option><option value="stale">Stale</option><option value="empty">Confirmed empty</option><option value="forbidden">Permission denied</option></select></label>';
  document.querySelector('.preview-tools').append(controls);
  const table=(headers,id,cls='study-table')=>`<div class="table-wrap" tabindex="0" role="region" aria-label="Scrollable example records"><table class="${cls}"><thead><tr>${headers.map(h=>`<th>${esc(h)}</th>`).join('')}</tr></thead><tbody id="${id}"></tbody></table></div>`;
  const governance=active=>`<nav class="view-subnav" aria-label="Governance views"><a href="#policies" ${active==='policies'?'aria-current="page"':''}>Policy context</a><a href="#audit" ${active==='audit'?'aria-current="page"':''}>Audit trail</a></nav>`;
  const workflowViews=active=>`<nav class="view-subnav" aria-label="Workflow views"><a href="#workflows" ${active==='catalog'?'aria-current="page"':''}>Catalog</a><a href="#executions" ${active==='executions'?'aria-current="page"':''}>Execution history</a></nav>`;
  el('screen-workflows').querySelector('.page-heading').after(Object.assign(document.createElement('div'),{innerHTML:workflowViews('catalog')}));
  const history=document.createElement('a');history.className='button';history.href='#executions?workflow=wf-demo-01';history.id='definition-history';history.textContent='Recorded execution history →';
  el('screen-workflow').querySelector('.page-heading').after(history);
  const caseLink=document.createElement('a');caseLink.className='button';caseLink.href='#case/'+caseId;caseLink.textContent='Recorded lifecycle →';caseLink.style.marginBottom='18px';el('screen-investigation').querySelector('.page-heading').after(caseLink);
  el('screen-investigations').querySelector('.case-row .button').href='#case/'+caseId;el('screen-investigations').querySelector('.case-row .button').textContent='Open recorded case →';
  function showState(screen,key){
    const state=readStates.get(key)||'ready',status=el(screen+'-status'),content=el(screen+'-content');
    el('remaining-read-state').value=state;status.dataset.state=state;status.hidden=state==='ready';content.hidden=!['ready','partial','stale'].includes(state);
    const messages={loading:['Loading this read','No result or total is inferred while the read is in progress.'],empty:['No records returned for this scope','This is an explicit successful-empty example, not a failed read or a platform-wide total.'],partial:['Partial / truncated example read','Only loaded records are shown. Missing records, totals and omitted evidence remain unknown.'],stale:['Stale recorded snapshot','Freshness is not confirmed for the values below. Do not treat these values as current state.'],unavailable:['This read is unavailable','The read failed. A failed read is not zero, empty, excluded or healthy.'],forbidden:['This read is not authorized','No protected records, identities, reasons, settings or counts are shown. Approval rights do not grant this read.']};
    status.replaceChildren();if(state==='ready')return true;
    const [title,message]=messages[state];const strong=document.createElement('strong');strong.textContent=title;status.append(strong);const p=document.createElement('p');p.textContent=message;status.append(p);
    if(state==='unavailable'){
      const retry=document.createElement('button');retry.type='button';retry.className='button';retry.textContent='Retry this read';retry.dataset.retryRead=screen;
      retry.addEventListener('click',()=>{const request=window.KubernautReadGuard.begin('view:'+key,()=>{if(readStates.get(key)==='loading')readStates.set(key,'unavailable')},{initiator:retry,target:()=>screen==='audit'?'#audit-search':screen==='executions'?'#execution-search':'#'+screen+'-heading'});readStates.set(key,'loading');renderReadUpdate();setTimeout(()=>{window.KubernautReadGuard.finish(request,()=>readStates.set(key,'ready'));},500)});status.append(retry);
    }
    return !content.hidden;
  }
  function unavailable(screen,text='This identifier is not available within the example scope. No first-record fallback or broader lookup is attempted.'){
    el(screen+'-content').replaceChildren();el(screen+'-content').hidden=true;el(screen+'-status').hidden=false;el(screen+'-status').innerHTML='<strong>Record unavailable in this context</strong><p>'+esc(text)+'</p>';
  }
  function overview(){
    const mode=el('topology').value,onlyApprovals=el('access-preview').value==='approvals';
    let html=`${card('Needs your review',`<div class="study-heading-row"><div><div class="study-stat">3 <small>loaded approval examples · not an aggregate</small></div></div>${link('#approvals','Open approvals →')}</div><ul class="study-queue"><li><div><h3>Recurring OOM in demo-operator</h3><p>Recorded fleet case · source spoke-a · independent human review</p></div>${link('#review/rar-demo-02','Review request →','')}</li></ul>${note('Opening a request starts no investigation. Missing related audit evidence does not disable either decision for a readable, authorized and validly pending request.')}`)}`;
    if(onlyApprovals){el('overview-content').innerHTML=html+card('Approval-only access',`<p>Other operational areas are not granted by this study capability. The approval route remains independently usable.</p>${note('Real menu visibility and direct-link reads must be supplied and enforced by the backend, not this preview selector.')}`);return;}
    html=`<div class="study-grid"><div class="stack">${html}${card('Recorded work',`<ul class="study-queue"><li><div><h3>Current case awaiting review</h3><p>rr-demo-02 · explicit recorded context, not an agent invocation</p></div>${link('#case/'+caseId,'Open case →','')}</li><li><div><h3>Execution completed; recovery not established</h3><p>we-demo-01 · applied, effectiveness 0.00, signal unresolved · synthetic</p></div>${link('#verification/ea-demo-01','Inspect outcome →','')}</li></ul>`)}</div><aside class="stack">`;
    if(mode==='fleet')html+=card('Fleet context',`<div class="study-stat">2 <small>visible registry examples · registration is not health</small></div>${link('#clusters','Open clusters →')}<p>One visible cluster would still be Fleet. Missing health/version/node data is not replaced with a status.</p>`)+card('Managed scope',`<p>Use one permission-scoped inventory, with a cluster filter in fleet mode.</p>${link('#resources','Open managed resources →')}`);
    else if(mode==='local')html+=card('Local deployment',`<p>Managed Resources opens directly. This composition has no cluster registry or unnecessary cluster selector.</p>${link('#resources','Open managed resources →')}${note('Recorded case examples retain their explicit fleet identity; switching a navigation preview does not reassign a case to this local deployment.')}`);
    else html+=card('Topology unavailable',`<p>No local/fleet composition is inferred. Independent approval review remains a separate capability.</p>${note('Do not use visible cluster count as deployment topology.',true)}`);
    html+='</aside></div>'+source('Proposed scoped composition. No dashboard/aggregate API or new metric is claimed. All quantities refer only to loaded synthetic examples.');el('overview-content').innerHTML=html;
  }
  function caseView(id){
    if(id!==caseId)return unavailable('case');
    el('case-heading').textContent='Recurring OOM in demo-operator';
    el('case-content').innerHTML=`<div class="study-context">${pill('Awaiting human review','warning')}<span class="study-muted">rr-demo-02 · source spoke-a · recorded fleet case</span></div><div class="study-grid"><div class="stack">${card('Recorded context',`<div class="study-facts">${fact('Signal target','Deployment/demo-operator')}${fact('Namespace','demo-operator')}${fact('Remediation target','Deployment/demo-operator · example')}${fact('Initiated by','Sam Chen · synthetic recorded attribution')}</div><p>The current proposal acknowledges a prior applied but ineffective memory increase. A repeat mitigation is not proof that the underlying mechanism has changed.</p>${link('#review/rar-demo-02','Open independent approval →')}`)}${card('Lifecycle',`<ol class="study-timeline"><li>Signal received<span>Recorded source context; raw signal payload is not exposed.</span></li><li>Investigation and workflow recommendation recorded<span>RCA confidence and workflow-selection confidence remain separate.</span></li><li class="current">Human review pending<span>No workflow execution or verification for this proposal is inferred.</span></li><li>Execution / verification<span>Not yet recorded for the pending proposal.</span></li></ol>`)}</div><aside class="stack">${card('Optional workspace',`<p>Open the same case in the integrated workspace. This navigation does not start or resume an agent.</p>${link('#investigation/'+caseId,'Open workspace →')}${note('Interactive capability is separately authorized; approval-only users do not need it.')}`)}${card('Prior outcome',`<p>Inspect the previous execution without conflating it with the pending proposal.</p>${link('#execution/we-demo-01','Prior execution →')}${link('#verification/ea-demo-01','Prior assessment →')}`)}${card('Recorded evidence',`${link('#audit?case='+caseId,'Related authorized audit →')}<p>Unavailable or restricted evidence remains distinct from an empty lifecycle.</p>`)}</aside></div>${source('Current AF List/GetRemediations expose compact RR summary fields. Rich lifecycle, trusted initiator, target joins and historical outcome links require a sanitized scoped projection. This is not an existing detail endpoint claim.')}`;
  }
  function executionRows(){
    const q=filters.execution.toLowerCase(),workflow=routeInfo().query.get('workflow');
    const loaded=runs.filter(r=>!workflow||r.workflowId===workflow),rows=loaded.filter(r=>(r.id+' '+r.workflow+' '+r.target).toLowerCase().includes(q));
    el('execution-rows').innerHTML=rows.length?rows.map(r=>`<tr><td>${link('#execution/'+r.id,r.id,'')}<small>${esc(r.workflow)}</small></td><td>${esc(r.target)}<small>spoke-a · synthetic</small></td><td>${pill(r.phase,r.phase==='Failed'?'danger':r.phase==='Running'?'info':'neutral')}</td><td>${esc(r.application)}</td><td>${esc(r.assessment)}<small>Effectiveness: ${r.score===null?'Unknown':esc(r.score)}</small></td><td>${esc(r.time)}<small>Example time</small></td><td>${link('#execution/'+r.id,'Detail →','')}</td></tr>`).join(''):'<tr><td colspan="7">No matches in the loaded examples.</td></tr>';
    el('execution-count').textContent=`Showing ${rows.length} of ${loaded.length} loaded execution examples · not a global total`;
  }
  function executions(){
    const workflow=routeInfo().query.get('workflow');
    if(workflow&&!['wf-demo-01','wf-demo-02','wf-demo-03'].includes(workflow))return unavailable('executions','Workflow filter is outside the example scope. The query is not broadened to every execution.');
    el('executions-content').innerHTML=workflowViews('executions')+card(workflow?'History for '+workflow:'Recorded executions',`<div class="study-tools"><input id="execution-search" type="search" aria-label="Search loaded execution examples" placeholder="Search this loaded history…" value="${esc(filters.execution)}"></div>${table(['Execution / workflow','Target','Execution phase','Intervention applied','Assessment','Started','Action'],'execution-rows')}<p class="tiny" id="execution-count"></p>`)+note('Execution Completed means execution success only. Applied status, assessment completeness, effectiveness, signal resolution and original-cause correction are not interchangeable.')+source('WorkflowExecution CRD supplies immutable workflow snapshot and execution status. No global browser history/list/detail endpoint or record-level access contract is established by that CRD alone.');
    el('execution-search').addEventListener('input',e=>{filters.execution=e.target.value;executionRows()});executionRows();
  }
  function execution(id){
    const r=runs.find(x=>x.id===id);if(!r)return unavailable('execution');
    el('execution-heading').textContent=r.id;
    el('execution-content').innerHTML=`<div class="study-context">${pill(r.phase,r.phase==='Failed'?'danger':r.phase==='Running'?'info':'neutral')}<span>${esc(r.workflow)} · recorded execution</span></div><div class="study-grid"><div class="stack">${card('Execution snapshot',`<div class="study-facts">${fact('Workflow ID / version',r.workflowId+' / '+(r.workflowId==='wf-demo-01'?'1.0.7 · synthetic':'Not supplied'))}${fact('Engine',r.engine+' · synthetic')}${fact('Target',r.target)}${fact('Source cluster','spoke-a · recorded fleet example')}${fact('Started',r.time+' · synthetic UTC')}${fact('Completed',r.end||'Not yet recorded')}</div><p>The recorded execution snapshot is distinct from the current catalog definition. Resolved parameter values, credentials, raw logs and execution bundle internals are not exposed.</p>${link('#workflow/'+r.workflowId,'Browse catalog summary →')}`)}${card('Recorded result',line('Execution phase',r.phase)+line('Intervention applied',r.application)+line('Assessment completeness',r.assessment)+line('Effectiveness score',r.score===null?'Unknown — not zero':r.score)+line('Signal resolved',r.signal)+note('A completed execution can coexist with an unresolved signal and zero effectiveness. These dimensions are displayed independently.'))}${r.phase==='Failed'?card('Sanitized failure',`<p>ConfigurationError · synthetic pre-execution failure example.</p>${line('Mutation occurred','Not established by this fixture')}${note('Use structured server failure classification. Do not expose arbitrary failure text or turn this view into a Retry/Run action.')}`):''}</div><aside class="stack">${card('Verification',`<p>Open the linked recorded assessment; do not derive recovery from execution phase.</p>${link('#verification/'+r.ea,'Open outcome →')}`)}${card('Related records',`${link('#executions?workflow='+r.workflowId,'Workflow history →')}<p>Parent case: ${esc(r.case)} · not automatically replaced by the current pending case.</p>${r.id==='we-demo-01'?link('#audit?case=rr-demo-previous','Related audit →'):note('Related case read is not supplied in this example. The application must validate any join.')}`)}</aside></div>${source('WorkflowExecutionStatus phase/startTime/completionTime/failureDetails; workflow name comes from Spec.WorkflowRef, not the unpopulated legacy Status.WorkflowName. UI projection, authorization and freshness still require a real read contract.')}`;
  }
  function verification(id){
    const r=runs.find(x=>x.ea===id);if(!r)return unavailable('verification');
    const variant=el('outcome-preview').value;
    let assessment=r.assessment,score=r.score,signal=r.signal,applied=r.application;
    if(variant!=='recorded'){
      assessment={partial:'Partial',in_progress:'in_progress',no_data:'no_data',SpecDrift:'SpecDrift',Expired:'Expired'}[variant];
      score=variant==='SpecDrift'?'0.00':null;signal='Unknown';applied=variant==='SpecDrift'?'Unknown':r.application;
    }
    el('verification-heading').textContent='Verification & outcome';
    const resultNote=assessment==='SpecDrift'?'Spec drift invalidated attribution of this assessment. The backend reports 0.00 under its drift rule; this is not a comparable measured recovery score.':score==='0.00'?'The intervention was applied but the signal was unresolved in this recorded example. It does not prove the underlying cause was corrected.':'This fixture supplies no numeric result. Missing scores stay Unknown; a real partial assessment may supply a qualified non-null score.';
    el('verification-content').innerHTML=`<div class="study-context">${pill(assessment,'info')}<span>${esc(id)} · linked to ${esc(r.id)} · source spoke-a</span></div><div class="study-grid"><div class="stack">${card('Assessment result',`<div class="outcome-score"><div class="study-stat" id="outcome-score">${score===null?'Unknown':esc(score)}<small>Recorded effectiveness · not confidence</small></div><p>${esc(resultNote)}</p></div>${line('Execution phase',r.phase)}${line('Intervention applied',applied)}${line('Assessment completeness',assessment)}${line('Signal resolved',signal)}${line('Underlying mechanism corrected','Not established')}`)}${card('Assessment components',line('Health component',variant==='recorded'&&r.id==='we-demo-01'?'Assessed · synthetic 0.00':'Not supplied / not yet assessed')+line('Alert / signal component',variant==='recorded'&&r.id==='we-demo-01'?'Assessed · unresolved':'Not supplied / not yet assessed')+line('Metrics component',variant==='recorded'&&r.id==='we-demo-01'?'Assessed · synthetic 0.00':'Not supplied / not yet assessed')+line('Spec hash comparison',variant==='SpecDrift'?'Drift reported · attribution invalid':variant==='recorded'&&r.id==='we-demo-01'?'Applied confirmation supplied by synthetic outcome':'Not supplied')+note('Components, enabled checks, target identities and observation window need a typed authorized response. Absence is not a failed component or zero.'))}</div><aside class="stack">${card('Observation context',line('Signal target',r.target)+line('Remediation target',r.target+' · synthetic')+line('Observation window','Not supplied in this fixture')+line('Score computed at','Not supplied in this fixture'))}${card('Separate judgments',`<p>RCA confidence, workflow-selection confidence and measured effectiveness are different quantities. No confidence percentage is substituted for this assessment.</p>${link('#execution/'+r.id,'Return to execution →')}`)}${card('Future domains',`<p>Shared outcome layout does not select threat-verification or other future-domain metrics. A domain-specific authorized contract is still required.</p>`)}</aside></div>${source('EA lifecycle/components and typed DS EffectivenessScoreResponse are distinct sources. The DS score is nullable and computed from component audit events; no browser scoring engine, live assessment run or scenario #446 capture is claimed.')}`;
  }
  function policies(){
    el('policies-content').innerHTML=governance('policies')+card('Policy and scope context',`<ul class="study-queue"><li><div><h3>Policy context</h3><p>Two Rego engines · AIAnalysis (approval.rego) decides auto-execute vs human review · SignalProcessing (policy.rego) decides enrichment and workflow labels</p></div>${link('#policy/context','Inspect context →','')}</li><li><div><h3>Management scope rules</h3><p>Resource / namespace labels · server scope semantics · not a browser policy editor</p></div>${link('#policy/scope','Inspect scope rules →','')}</li></ul>`)+card('Recorded evaluation is not current configuration',`<p>A recorded evaluation may carry its engine, policy hash, matched rules and decision. That historical pin does not establish the policy currently deployed or make a global policy catalog available.</p>${note('No policy test/edit/deploy.')}`)+source('AIAnalysis Rego (approval.rego) and SignalProcessing Rego (policy.rego) configuration support ownership context; recorded evaluation metadata follows the typed PolicyMetadata/HistoricalEvaluation contract. These do not establish a global policy-list/detail API.');
  }
  const policyEngines={
    aianalysis:{
      name:'AIAnalysis',file:'approval.rego',
      status:{text:'degraded — defaulting to manual approval',tone:'warning'},
      revision:'Revision sha256:9f2c41ab · synthetic',
      revisionShort:'sha256:9f2c41ab…',
      lines:[
      '# Synthetic example of the AIAnalysis approval policy (approval.rego).',
      '# Routes each proposal to auto-execute or recorded human review (RAR).',
      'package kubernaut.aianalysis',
      '',
      'import rego.v1',
      '',
      '# Default posture: a proposal requires recorded human review.',
      'default approval_required := true',
      '',
      '# Operator-configured confidence gate (runtime config; default 0.8).',
      'confidence_threshold := 0.8',
      '',
      '# Staging may clear a lower bar than production.',
      'environment_threshold := 0.7 if {',
      '    input.environment == "staging"',
      '}',
      '',
      'environment_threshold := confidence_threshold if {',
      '    input.environment == "production"',
      '}',
      '',
      '# Auto-execute only when every gate clears. A runtime policy',
      '# evaluation error keeps the fail-closed default (BR-AI-014),',
      '# so it is excluded here rather than overridden later.',
      'approval_required := false if {',
      '    not input.policy_error',
      '    input.confidence >= environment_threshold',
      '    not excluded_target',
      '    not recent_repeat_failure',
      '    not unsupported_target_kind',
      '}',
      '',
      '# A runtime policy evaluation failure forces human review (BR-AI-014).',
      'approval_required := true if {',
      '    input.policy_error',
      '}',
      '',
      '# Explicitly excluded targets always route to human review.',
      'excluded_target if {',
      '    input.target.namespace == "kube-system"',
      '}',
      '',
      'excluded_target if {',
      '    input.target.labels["kubernaut.ai/remediation"] == "excluded"',
      '}',
      '',
      '# A recent ineffective remediation on the same target forces review.',
      'recent_repeat_failure if {',
      '    input.history.effectiveness == 0.0',
      '    input.history.same_target',
      '}',
      '',
      '# Only known target kinds may be auto-executed.',
      'supported_kinds := {"Deployment", "StatefulSet", "PersistentVolumeClaim"}',
      'unsupported_target_kind if {',
      '    not input.target.kind in supported_kinds',
      '}',
      '',
      '# One mutually exclusive recorded reason per routing decision,',
      '# in fail-closed priority order (else-chain, never conflicting).',
      'approval_reason := "runtime policy evaluation error" if {',
      '    input.policy_error',
      '} else := "confidence below threshold" if {',
      '    input.confidence < environment_threshold',
      '} else := "target excluded by policy" if {',
      '    excluded_target',
      '} else := "recent repeat failure on target" if {',
      '    recent_repeat_failure',
      '} else := "unsupported target kind" if {',
      '    unsupported_target_kind',
      '} else := "confidence gate cleared"',
      '',
      '# Rego parse failures are fail-fast at reconciler startup',
      '# (ADR-050/DD-AIANALYSIS-002); they are not a degraded-mode trigger.'
    ]},
    signalprocessing:{
      name:'SignalProcessing',file:'policy.rego',
      status:{text:'healthy',tone:'success'},
      revision:'Revision sha256:5d0e77c3 · synthetic',
      revisionShort:'sha256:5d0e77c3…',
      lines:[
      '# Synthetic example of the SignalProcessing policy (policy.rego).',
      '# Enrichment, categorization and dynamic workflow label detection.',
      'package kubernaut.signalprocessing',
      '',
      'category := "resource.oom" if {',
      '    input.signal.type == "OOMKilled"',
      '}',
      '',
      'workflow_labels := {"channel": "gitops"} if {',
      '    input.category == "resource.oom"',
      '    input.target.gitops_managed',
      '}'
    ]}
  };
  function policySourceDisclosure(key){
    const e=policyEngines[key];
    const code=e.lines.map((l,i)=>String(i+1).padStart(3,' ')+'  '+esc(l)).join('\n');
    return `<details class="study-disclosure"><summary>View policy source · ${esc(e.name)} (${esc(e.file)})</summary><div class="study-disclosure-body"><div class="study-heading-row" style="margin-top:0"><p class="tiny" style="margin:0">${esc(e.revision)}</p><span class="pill neutral">Read-only</span></div><pre class="study-code" style="margin:12px 0 0;white-space:pre;background:var(--canvas);border:1px solid var(--edge);border-radius:6px;padding:14px;overflow-x:auto"><code>${code}</code></pre><p class="tiny" style="margin:10px 0 0">No policy test/edit/deploy.</p></div></details>`;
  }
  function policy(id){
    if(!['context','scope'].includes(id))return unavailable('policy');
    el('policy-heading').textContent=id==='context'?'Policy context':'Management scope rules';
    if(id==='context'){
      const strips=card('Policy engines',Object.entries(policyEngines).map(([key,e])=>`<div class="study-strip" data-engine="${key}"><strong class="study-strip-name">${esc(e.name)}</strong>${pill(e.status.text,e.status.tone)}<span class="study-strip-seg"><span class="study-strip-k">revision</span><span class="study-code">${esc(e.revisionShort)}</span></span>${key==='aianalysis'?'<span class="study-strip-seg"><span class="study-strip-k">threshold</span>0.80 · confidence</span>':''}<span class="study-strip-seg study-strip-muted">updated ${key==='aianalysis'?'2d':'6d'} ago</span></div>`).join(''));
      const decisions=`<div class="table-wrap" tabindex="0" role="region" aria-label="Recent recorded evaluation examples"><table class="study-table"><thead><tr><th>Engine</th><th>Observed</th><th>Policy hash</th><th>Matched rules</th><th>Recorded outcome</th></tr></thead><tbody><tr><td>AIAnalysis<small>approval.rego</small></td><td>2026-10-28 13:57 UTC</td><td>sha256:9f2c41ab · synthetic</td><td>low-confidence; gitops-target</td><td>Human review required (RAR)${link('#case/'+caseId,'Case '+caseId+' → open','')}</td></tr><tr><td>SignalProcessing<small>policy.rego</small></td><td>2026-10-28 13:56 UTC</td><td>sha256:5d0e77c3 · synthetic</td><td>category-oom; workflow-label-gitops</td><td>Enriched · workflow labels assigned${link('#case/'+caseId,'Case '+caseId+' → open','')}</td></tr><tr><td>AIAnalysis<small>approval.rego</small></td><td>2026-10-27 09:12 UTC</td><td>sha256:1b8a90fe · synthetic</td><td>high-confidence; no-exclusion</td><td>Auto-execute permitted${link('#case/rr-demo-previous','Case rr-demo-previous → open','')}</td></tr></tbody></table></div><p class="tiny">Bounded to the 20 most recent evaluations per resource (wire contract)</p>`;
      el('policy-content').innerHTML=governance('policies')+`<div class="stack">${strips}${card('Recent decisions',decisions+note('Historical evaluation is not deployed policy.'))}${card('Policy source · appendix',policySourceDisclosure('aianalysis')+policySourceDisclosure('signalprocessing'))}${card('Related audit',`${link('#audit?case='+caseId,'Open related audit →')}<p class="tiny" style="margin:6px 0 0">Policy read and audit read are separate capabilities.</p>`)}</div>`+source('The #2584 wire contract defines PolicyMetadata.type {aiAnalysis, signalProcessing} and HistoricalEvaluation {source, observedAt, policyHash, matchedRules, decision}; no policy-context read surface exists upstream yet. The future read must include the policy source text (design-owner decision: the Rego files are operator-authored decision logic, not credential material, shown read-only), and server-issued authorized case links following the #2584 inventoryLink precedent — the case links on this screen would be server-issued, not browser joins. Revision is the sha256 of the policy ConfigMap content (read server-side; PolicyMetadata.revision in the #2584 contract) — a faithful proxy for the evaluator’s loaded policy, since hot-reload watches the same file (BR-AI-030); whether the deployed ConfigMap matches its source is the GitOps tool’s sync status, out of scope for this screen. Threshold comes from runtime-config; updated reflects the ConfigMap last-modified time; the degraded state is the AIAnalysis DegradedMode status: a runtime policy evaluation failure (eval error, no result or invalid result format) with fail-closed fallback to ApprovalRequired=true per BR-AI-014 — never auto-approval. Rego parse failures are fail-fast at reconciler startup (ADR-050/DD-AIANALYSIS-002) and are out of scope for this chip.');
      return;
    }
    el('policy-content').innerHTML=governance('policies')+`<div class="study-grid"><div class="stack">${card('Resolution order',`<ol class="study-timeline"><li>Valid resource label<span>Explicit resource opt-in or exclusion takes precedence.</span></li><li>Namespace inheritance where applicable<span>A true namespace label applies when no valid resource override supplies the outcome.</span></li><li>Cluster-scoped default<span>No namespace inheritance. An unlabeled cluster-scoped resource is not automatically managed.</span></li></ol>${note('Read errors and fall-through behavior mean the bool result alone is not reliable provenance. The UI must consume a server-derived read model.')}`)}${card('Ownership',line('Scope source','Kubernetes resource / namespace labels')+line('Change owner','Per-object platform or GitOps owner — must be established')+line('Console action','Inspect effective scope only')+link('#resources','Open managed resources →'))}</div><aside class="stack">${card('Safe read boundary',`<p>No raw ConfigMap, credentials, policy source, arbitrary Rego inputs or unrestricted metadata is exposed. A sanitized read must preserve scope, provenance, revision and caller authorization.</p>`)}${card('Related evidence',`${link('#audit?case='+caseId,'Open related audit →')}<p>Audit visibility is separate from policy configuration ownership and approval rights.</p>`)}</aside></div>`+source('No backend policy catalog, browser editing permission or rollout/version guarantee is claimed. Scope rules are source-backed semantics, not a new configurable policy engine.');
  }
  function auditRows(){
    const q=filters.audit.toLowerCase(),scope=routeInfo().query.get('case');
    const loaded=events.filter(e=>!scope||e.correlation===scope).sort((a,b)=>b.time.localeCompare(a.time)),rows=loaded.filter(e=>(!filters.auditOutcome||e.outcome===filters.auditOutcome)&&(e.title+' '+e.id+' '+e.actor+' '+e.type).toLowerCase().includes(q));
    el('audit-rows').innerHTML=rows.length?rows.map(e=>`<tr><td>${esc(e.time)}</td><td>${link('#event/'+e.id,e.title,'')}<small>${esc(e.type)}</small></td><td>${esc(e.actor)}</td><td>${pill(e.outcome,e.outcome==='failure'?'danger':'neutral')}</td><td>${esc(e.correlation)}<small>${esc(e.resource)}</small></td><td>${link('#event/'+e.id,'Detail →','')}</td></tr>`).join(''):'<tr><td colspan="6">No matches in the loaded event page.</td></tr>';
    el('audit-count').textContent=`Showing ${rows.length} of ${loaded.length} loaded event examples · not full retention coverage`;
  }
  function audit(){
    const scope=routeInfo().query.get('case');
    if(scope&&![caseId,'rr-demo-previous','rr-demo-storage'].includes(scope))return unavailable('audit','The case filter is not resolved within this example scope. It is not dropped to expose a wider audit list.');
    el('audit-content').innerHTML=governance('audit')+card(scope?'Recorded events · '+scope:'Recorded event page',`<div class="study-tools"><input id="audit-search" type="search" aria-label="Search loaded audit examples" placeholder="Search this loaded event page…" value="${esc(filters.audit)}"><select id="audit-outcome" aria-label="Filter loaded event outcomes"><option value="">All event outcomes</option><option value="success">Success</option><option value="failure">Failure</option></select></div>${table(['Recorded time','Event','Actor','Event outcome','Correlation / record','Action'],'audit-rows','audit-table')}<p class="tiny" id="audit-count"></p>`)+note('Service actor, initiating operator and deciding reviewer are different identities. A successful event is not proof of recovery. No raw event_data export, transcript, secret or write action is offered.')+source('DS supports filtered paged audit queries. Console-specific event/detail sanitization, entitlements, stable detail reads, and retention/completeness still require verification. Local preview filters are not backend authorization or full-history search.');
    el('audit-outcome').value=filters.auditOutcome;el('audit-search').addEventListener('input',e=>{filters.audit=e.target.value;auditRows()});el('audit-outcome').addEventListener('change',e=>{filters.auditOutcome=e.target.value;auditRows()});auditRows();
  }
  function event(id){
    const e=events.find(x=>x.id===id);if(!e)return unavailable('event');
    el('event-heading').textContent=e.title;
    el('event-content').innerHTML=governance('audit')+`<div class="study-grid"><div class="stack">${card('Recorded event',`<div class="study-facts">${fact('Event ID',e.id)}${fact('Recorded timestamp',e.time)}${fact('Event type',e.type)}${fact('Event outcome',e.outcome)}${fact('Correlation',e.correlation)}${fact('Resource',e.resource)}</div><p>${esc(e.summary)}</p>`)}${card('Attribution',line('Event actor',e.actor)+line('Initiating operator',e.initiator)+line('Decision reason',e.reason)+line('Policy context',e.policy)+note('Use authenticated backend attribution. Do not infer a human identity from a browser display name or substitute the initiating operator for the reviewer.'))}</div><aside class="stack">${card('Sanitized evidence',`<p>Only approved typed fields appear here. Raw event_data, provider transcripts, historical parameter values and secrets are intentionally not rendered.</p>${link('#audit?case='+e.correlation,'Return to scoped events →')}`)}${card('Related record',e.correlation===caseId?link('#case/'+caseId,'Recorded case →'):e.correlation==='rr-demo-previous'?link('#execution/we-demo-01','Recorded execution →'):note('No related detail projection is supplied. Do not substitute another case.'))}</aside></div>`+source('Timestamp/category/action/outcome/correlation/resource/actor fields exist in audit storage. This sanitized console detail is a proposed projection, not permission to expose unrestricted audit data or a new event vocabulary.');
  }
  function administration(){
    el('administration-content').innerHTML=`<div class="study-pair">${card('Console preferences',`<p>Appearance belongs to this console experience, not the managed Kubernetes platform.</p>${link('#settings/console','Appearance & reading →')}${source('Preview changes are in-memory only; no production preference migration is authorized.')}`)}${card('Platform configuration',`<p>Sanitized effective configuration with per-field provenance, from the proposed #2767 read. Policies, scope, service configuration and integration credentials are not edited here.</p>${link('#settings/platform','Effective configuration & ownership →')}`)}${card('Identity & access',`<p>Show the authenticated subject and separately granted capabilities without exposing tokens or allowing role assignment.</p>${link('#settings/access','Inspect access context →')}`)}${card('No hidden write scope',`<p>No Save configuration, restart, connection test, secret upload, policy edit or cluster registration is offered by this design.</p>${note('Read-only administration itself requires an appropriate read permission. Approval rights are not administrative rights.')}`)}</div>`+source('Current console bootstrap has backendUrl/fetchFn/enableRawThinking only. It does not provide a topology/effective-configuration/role-management API. Ownership below is a proposed sanitized view grounded in platform configuration sources.');
  }
  function settings(id){
    if(!['console','platform','access'].includes(id))return unavailable('settings');
    const sub=`<nav class="view-subnav" aria-label="Settings sections">${['console','platform','access'].map(x=>`<a href="#settings/${x}" ${x===id?'aria-current="page"':''}>${{console:'Console preferences',platform:'Platform configuration',access:'Identity & access'}[x]}</a>`).join('')}</nav>`;
    el('settings-heading').textContent={console:'Console preferences',platform:'Platform configuration ownership',access:'Identity & access'}[id];
    if(id==='console'){
      el('settings-content').innerHTML=sub+card('Appearance & reading',`<div class="study-preference"><div><label for="console-theme">Color theme</label><p>Approved Light/white and Dark pairs. No CSS inversion or palette replacement.</p></div><select id="console-theme"><option value="light">Light / white</option><option value="dark">Dark</option></select></div><div class="study-preference"><div><strong>Time display</strong><p>UTC is explicit on recorded examples. User timezone selection remains a reviewable preference, not a selected dependency.</p></div><span>UTC · design default</span></div><div class="study-preference"><div><strong>Motion & focus</strong><p>Respect reduced-motion preference and keep visible keyboard focus.</p></div><span>System preference</span></div>`)+note('Changes affect this offline preview only. No backend setting, permission, token or investigation state changes. Raw provider reasoning is not exposed as a console preference in this study.')+source('Existing preference code uses guarded browser storage for a separate historical preference. That is not a finalized persistence contract for theme/timezone. Theme persistence and cross-tab behavior need implementation review.');
      el('console-theme').value=el('theme').value;el('console-theme').addEventListener('change',e=>{el('theme').value=e.target.value;el('theme').dispatchEvent(new Event('change'));});
    }else if(id==='platform')el('settings-content').innerHTML=sub+`<div class="study-grid"><div class="stack">${card('Configuration owners',line('Policy context (AIAnalysis / SignalProcessing)','Operator configuration → referenced ConfigMap')+line('Management scope','Resource / namespace labels; per-object owner')+line('Backend connection / transport','Console deployment configuration — not a user preference')+line('Integration credentials','Platform secret owner — values are never shown')+line('Deployment mode','Authoritative backend bootstrap; projection not yet supplied'))}${card('Effective values · proposed #2767 read — outcome',`<p class="study-muted" style="margin:0 0 10px">Field triage complete: no qualified field remains today. This card records the elimination, not a payload.</p>`+line('Show raw AI reasoning in chat','Excluded — investigate-only users need it; the operator bootstrap (#2015) is its single source')+line('Deployment topology','Excluded — operator-set; the operator-rendered bootstrap is its single source')+line('Persona / auth model descriptors','Excluded — personas are deprecated')+line('Paging policy','Excluded — per-read transport detail, echoed by each list read')+line('Audit record retention','Excluded — already served and rendered by the audit read (#2749: audit trail + event detail)')+note('No non-duplicative field with a legitimate administration audience qualifies. The settings.platform screen therefore stays fail-closed; this read is not justified and should not be built as specified.'))}${card('Provenance & freshness',line('Document observed-at','2026-12-08 09:41 UTC · synthetic')+line('Per-field observed-at','Open gate — deferred pending customer feedback; not rendered in this revision')+line('Missing fields','Surfaced explicitly as Not supplied — never coerced to a default')+note('Stale is a visible state, not a silent refresh. The read-state selector above previews loading / unavailable / denied for this screen.'))}</div><aside class="stack">${card('Authorization',`<p>A named backend console administration read capability, enforced per authenticated user. It is distinct from audit or general read rights, and it is read-only — no mutation is implied by viewing.</p>${note('Service accounts are rejected with a typed error. Approval rights do not grant this read.')}`)}${card('Fail-closed reads',`<p>Unknown or unavailable configuration sources return typed unavailable errors. A failed read is not an empty list, a zero value or a partial default.</p>${note('Every authenticated read emits a typed audit event. Synthetic values here are not that contract.')}`)}${card('Change path',`<p>Make approved platform changes through the responsible operator/GitOps workflow. This console offers no enabled mutation path or invented repository link.</p>${link('#policy/context','Policy ownership →')}${link('#resources','Effective scope →')}`)}${card('Safe display',`<p>No secrets, credentials, raw ConfigMap/Rego contents, provider endpoints or keys, and no arbitrary key-value passthrough. Only the enumerated allow-list renders.</p>${note('Operator-owned bootstrap fields are not re-served here; the operator-rendered runtime configuration stays their single source.')}`)}</aside></div>`+source('Proposed consumption of kubernaut#2767 (sanitized effective platform/configuration read). After field triage, the allow-list sketch contains only fields with no existing single source: audit retention aggregation. Feature toggles and topology are operator bootstrap fields and are deliberately excluded; personas are deprecated. No effective-config browser endpoint is deployed; this wireframe defines the shape the implementation must match.');
    else el('settings-content').innerHTML=sub+`<div class="study-grid"><div class="stack">${card('Authenticated context — synthetic',line('Display identity','Morgan Lee · example only')+line('Trusted subject identifier','Not supplied to this prototype')+line('Identity provider / groups','Not supplied; do not infer')+line('Approval capability','Separate server authorization required'))}${card('Capability boundaries',`<p>Approval, related audit, investigation interaction, workflow catalog, inventory and administration reads are separate capabilities. The shared shell does not expand them.</p>${note('An approval-only reviewer needs neither the original operator session nor investigation permission. Direct links must enforce the same boundaries as navigation.')}`)}</div><aside class="stack">${card('Access changes',`<p>Role assignments and token/session administration stay with the platform identity/access owner. There is no Assign role or grant button in this design.</p>`)}${card('Preview control is not RBAC',`<p>The external Access preview only hides synthetic views for review. It is not a deployable security implementation or a server claim.</p>`)}</aside></div>`+source('Existing auth/transport/session boundaries must be preserved in later implementation. No global operator/approver/admin role lattice or new token surface is defined by this design.');
  }
  const renderers={overview,case:caseView,executions,execution,verification,policies,policy,audit,event,administration,settings};
  function routeInfo(){const [path,query='']=(location.hash.slice(1)||'approvals').split('?');return {screen:path.split('/')[0],id:path.split('/')[1],query:new URLSearchParams(query),key:path};}
  function resetScreens(){for(const s of document.querySelectorAll('.main section[id^="screen-"]'))s.hidden=true;for(const a of document.querySelectorAll('.sidebar a'))a.removeAttribute('aria-current');for(const id of ['state-control','catalog-state-control','definition-control','inventory-state-control','inventory-visibility-control'])el(id).hidden=true;}
  function denyRoute(message){resetScreens();activeScreen='blocked';el('screen-blocked').hidden=false;el('blocked-content').replaceChildren();el('blocked-status').hidden=false;el('blocked-status').innerHTML='<strong>Access or record unavailable</strong><p>'+esc(message)+'</p>'+link('#approvals','Open independent approval inbox →');el('breadcrumb').textContent='Workspace / Unavailable view';el('blocked-heading').focus({preventScroll:true});}
  function navFor(screen){if(screen==='overview')return 'nav-overview';if(['case'].includes(screen))return 'nav-investigations';if(['executions','execution','verification'].includes(screen))return 'nav-workflows';if(['policies','policy','audit','event'].includes(screen))return 'nav-governance';return 'nav-administration';}
  function canReadView(screen){return el('access-preview').value!=='approvals'||['approvals','review','overview'].includes(screen);}
  function applyReadContext(screen,id){
    if(screen==='workflow')el('definition-history').href='#executions?workflow='+encodeURIComponent(id);
    if(screen==='resource'&&el('topology').value==='local'&&!el('resource-detail-body').hidden)el('resource-related').textContent='No local related-work projection is supplied. Fleet examples are not reused as local record relationships.';
  }
  function renderReadUpdate(){
    const {screen,id,key}=routeInfo();if(!canReadView(screen))return;
    if(renderers[screen]){el(screen+'-content').replaceChildren();if(showState(screen,key))renderers[screen](id);}
    else if(screen==='workflows')renderCatalogState();
    else if(screen==='resources')renderResourceInventory(parsedInventoryRoute().query);
    else if(screen==='resource')renderResourceDetail(id);
    else if(screen==='clusters')renderClusterList();
    else if(screen==='cluster')renderClusterDetail(id);
    applyReadContext(screen,id);window.KubernautUX?.schedule();
  }
  function updateWorkspace(){
    if(activeScreen!=='investigation'||!window.KubernautFixtureContext.workspaceForRoute(routeInfo().id)){el('composer').disabled=true;el('send-message').disabled=true;return;}
    const state=el('workspace-preview').value,composer=el('composer'),send=el('send-message');let status=el('workspace-state-note');
    if(!status){status=document.createElement('p');status.id='workspace-state-note';status.className='inventory-observation';status.setAttribute('role','status');el('screen-investigation').querySelector('.page-heading').after(status);}
    const texts={idle:'Recorded / idle. Opening this route has not started or resumed an agent.',streaming:'Synthetic streaming state. In production this requires an explicitly started authorized interaction; no provider stream is running here.',backgrounded:'Backgrounded preview. Navigating or hiding the dock is not cancellation; no additional agent session is created.',disconnected:'Disconnected preview. Your draft is retained. Reconnect must not replay a message, restart an investigation or resubmit a decision.',terminal:'Terminal / read-only preview. Recorded context remains; no new message or decision is sent.'};status.textContent=texts[state];
    composer.disabled=['disconnected','terminal'].includes(state);send.disabled=['streaming','disconnected','terminal'].includes(state);
  }
  function updateRelatedAudit(){
    if(activeScreen!=='review')return;const state=el('evidence-preview').value;
    const texts={unavailable:['Additional audit records unavailable','The additional read failed. Loaded RAR context and your reason are retained. Both decisions remain available when authorized and validly pending.'],partial:['Additional audit records are partial','Only some related records were returned. This is not complete history; both human decisions remain available.'],stale:['Additional audit snapshot is stale','Freshness is not confirmed. Existing recorded context remains visible; neither decision is disabled by stale related audit evidence.'],empty:['No additional audit records returned','This successful-empty related read is not a failed RAR read, proof that the full history is empty, or a reason to disable a human decision.'],forbidden:['Additional audit read is not authorized','Approval rights do not imply broad audit access. Do not expose protected evidence; a readable, authorized and validly pending RAR can still be approved or denied.']};
    el('audit-heading').textContent=texts[state][0];el('audit-description').textContent=texts[state][1];el('retry-audit').hidden=!['unavailable','partial','stale'].includes(state);el('audit-preview-note').hidden=true;updateReviewState();
  }
  function renderFullRoute(){
    const info=routeInfo(),{screen,id,key}=info,handled=Boolean(renderers[screen]),onlyApprovals=el('access-preview').value==='approvals';
    for(const link of document.querySelectorAll('.sidebar a[aria-current]'))link.removeAttribute('aria-current');
    if(!window.KubernautFixtureContext.workspaceForCase(caseId))el('dock').hidden=true;
    for(const a of document.querySelectorAll('.sidebar a'))a.hidden=onlyApprovals&&!['nav-approvals','nav-overview'].includes(a.id);
    el('clusters-nav').hidden=onlyApprovals||el('topology').value!=='fleet';
    el('remaining-state-control').hidden=!handled;el('outcome-control').hidden=screen!=='verification';el('workspace-control').hidden=screen!=='investigation'||onlyApprovals;el('evidence-control').hidden=screen!=='review';
    if(!canReadView(screen)){el('dock').hidden=true;el('remaining-state-control').hidden=true;if(screen==='investigation'){el('composer').disabled=true;el('send-message').disabled=true;}denyRoute('This capability study permits independent approval review, not this operational read. No protected record or fallback is shown.');return;}
    if(screen==='investigation'&&!window.KubernautFixtureContext.workspaceForRoute(id)){el('dock').hidden=true;el('workspace-control').hidden=true;el('composer').disabled=true;el('send-message').disabled=true;denyRoute('No authorized existing-workspace relationship is supplied by the selected dataset. No demo workspace, agent or session is substituted.');return;}
    if(screen==='review'&&window.KubernautFixtureContext.dataset()!=='synthetic'){el('evidence-control').hidden=true;el('approve').disabled=true;el('deny').disabled=true;denyRoute('The recorded captures supply no independent readable RAR for this route. Use a recorded case, or explicitly select the synthetic safety study. No pending request is manufactured.');return;}
    const validLegacy=!(screen==='workflow'&&!workflowCatalog.some(w=>w.id===id))&&!(screen==='investigation'&&id!==caseId)&&!(screen==='review'&&!cases[id]);
    if(!validLegacy){denyRoute('This identifier is not resolved in the example scope. It is not substituted with another workflow, case or approval request.');return;}
    if(!handled){for(const name of Object.keys(newScreens))el('screen-'+name).hidden=true;inventoryRoute();if(screen==='investigation')updateWorkspace();if(screen==='review')updateRelatedAudit();
      applyReadContext(screen,id);
      if(onlyApprovals)for(const a of document.querySelectorAll('.sidebar a'))a.hidden=!['nav-approvals','nav-overview'].includes(a.id);
      return;
    }
    if(activeScreen==='review')drafts[activeCase]=el('decision-reason').value;
    resetScreens();activeScreen=screen;el('screen-'+screen).hidden=false;el(navFor(screen)).setAttribute('aria-current','page');
    el(screen+'-heading').textContent=newScreens[screen][0];el(screen+'-subtitle').textContent=newScreens[screen][1];el('breadcrumb').textContent='Workspace / '+newScreens[screen][0];
    el(screen+'-content').replaceChildren();if(showState(screen,key))renderers[screen](id);
    el(screen+'-heading').focus({preventScroll:true});
  }
  function fullRoute(){renderFullRoute();window.KubernautUX?.schedule();}
  window.KubernautRecompose=fullRoute;
  window.KubernautReadGuard.setRenderer(renderReadUpdate);
  window.removeEventListener('hashchange',inventoryRoute);el('topology').removeEventListener('change',inventoryRoute);
  window.addEventListener('hashchange',fullRoute);el('topology').addEventListener('change',fullRoute);el('access-preview').addEventListener('change',fullRoute);
  el('remaining-read-state').addEventListener('change',e=>{readStates.set(routeInfo().key,e.target.value);fullRoute()});el('outcome-preview').addEventListener('change',fullRoute);el('workspace-preview').addEventListener('change',updateWorkspace);el('evidence-preview').addEventListener('change',()=>{relatedReadEpoch[activeCase]=(relatedReadEpoch[activeCase]||0)+1;delete recovered[activeCase];el('retry-audit').disabled=false;el('retry-audit').textContent='Retry audit records';updateRelatedAudit()});
  // Suppress preview Retry for a forbidden related read; no permission is inferred.
  el('theme').addEventListener('change',()=>{if(el('console-theme'))el('console-theme').value=el('theme').value;});
  for(const wrap of document.querySelectorAll('.table-wrap')){wrap.tabIndex=0;wrap.setAttribute('role','region');if(!wrap.hasAttribute('aria-label'))wrap.setAttribute('aria-label','Scrollable recorded example table');}
  fullRoute();
})();
