/* Batch retouch workspace: pending queue (left), sample comparison (center), tasks (right). */
(function () {
  'use strict';

  const SIDES=['before','after'];
  const methodNames={generate:'AI 局部生成','match-color':'校准服装颜色','adjust-color':'相对调色'};
  const stateNames={pending:'待定位',locating:'定位中',uncertain:'需要纠正',ready:'已定位',
    working:'处理中',done:'已完成',skipped:'已跳过',error:'处理失败'};
  const esc=value=>escapeHtml(String(value??''));
  const btn=(action,label,disabled=false,primary=false)=>`<button type="button" class="btn ${primary?'primary':''}" data-batch-action="${action}" ${disabled?'disabled':''}>${label}</button>`;
  const isImageFile=file=>!!file&&(/^image\//i.test(file.type)||/\.(?:jpe?g|png|webp|bmp|gif|avif)$/i.test(file.name));
  const hasFiles=event=>[...(event.dataTransfer?.types||[])].includes('Files');
  const imageFrom=dataTransfer=>[...(dataTransfer?.files||[])].find(isImageFile)||null;
  const say=message=>{if(typeof toast==='function')toast(message)};

  const draft={before:null,after:null,files:[],imported:null,guidance:''};
  const corrections=new Map();
  let editStep='',analysisDraft=null,editingJobId=null;
  const pendingUrls=new Map();
  let jobThumbUrls={};
  let panel=null, skillDraft=null, error='', notice='', lastUncertain=0, selectedJobId=null;
  const workspace=AIPhotoWorkspace;
  const {switchWorkspace,paneStatusHtml,emptySide}=workspace;
  const inBatch=()=>generationWorkspace()==='batch';
  const canUpload=()=>!controller.state().batch;
  const paneFileInput=side=>panel.querySelector('#'+(side==='before'?'batchSampleBefore':'batchSampleAfter'));
  let keyBound=false,compare,viewer,reviewPair;
  let fitLoadedSide,refitCompare,renderCompare,closeSampleStack,paneOf,renderComparison,fitSide;
  const controller=AIPhotoBatchWorkbench.createController({update:()=>refresh()});

  function build(){
    const host=$('#batchWorkspace');
    if(!host)throw new Error('批量修图工作区未就绪');
    panel=workspace.mount(host,{
      id:'batchRetouchPanel',leftTitle:'待修区',rightTitle:'任务',taskId:'batchTaskBody',
      actions:btn('new','新建批次')+btn('open','打开批次'),
      context:'<button type="button" class="btn" data-review="start" hidden>审查成片</button>',
      leftTools:'<span class="batch-col-meta" id="batchPendingCount"></span><span class="batch-col-meta" id="batchScheduleMeta"></span>',
      pending:`        <div class="batch-drop" id="batchDropZone" role="button" tabindex="0" aria-label="上传待修图片">
          <span class="batch-drop-plus">＋</span>
          <span>拖拽图片到此处，或点击上传</span>
          <input id="batchSourceFiles" type="file" accept="image/*" multiple hidden>
        </div>
        <div class="batch-thumbs" id="batchThumbs"></div>
        <p class="batch-pending-empty" id="batchPendingEmpty">还没有待修图片</p>`,
    });
    const center=panel.querySelector('.batch-compare');
    center.innerHTML=workspace.pairHtml('batch',{upload:true})+`        <section class="batch-preview" id="batchPreview" aria-label="批量审查" hidden>
          <div class="batch-pane-head">
            <strong class="batch-pane-title" id="batchReviewTitle" aria-live="polite"></strong>
            <span class="batch-col-meta" id="batchLocationHint" hidden>蓝色为定位参考，生成后自动确定回贴范围</span>
            <span class="batch-pane-name" id="batchReviewName"></span>
            <button type="button" class="btn canvas-compare" id="batchCompareBtn" data-review="compare" aria-pressed="false">
              ${$('#compareBtn svg').outerHTML}<span>对比原图</span>
            </button>
            <button class="btn" data-review="layout" hidden>并排对比</button>
            <div class="batch-review-nav">
              <button type="button" class="btn" data-review="prev" title="上一张（←）">上一张</button>
              <span id="batchReviewCount"></span>
              <button type="button" class="btn" data-review="next" title="下一张（→）">下一张</button>
            </div>
            <button type="button" class="btn" data-review="close" title="关闭（Esc）">退出审查</button>
          </div>
          <div id="reviewSplit" hidden></div>
          <div class="batch-pane-view" data-side="review">
            <span id="batchReviewMessage" role="status"></span>
          </div>
          ${paneStatusHtml('review','预览')}
        </section>`;
    const preview=$('#batchPreview');
    viewer=workspace.createPair(center.firstElementChild,{canUpload,review:preview});
    ({compare,fitLoadedSide,refitCompare,renderCompare,closeSampleStack,paneOf,renderComparison,fitSide}=viewer);
    bindPanel();
    AIPhotoBatchEdit.mountSchedulerStatus(panel.querySelector('#batchScheduleMeta'));
  }

  function setCompareSide(side,{src,name='',objectUrl=null}){
    closeSampleStack();
    const s=compare[side];
    if(s.objectUrl&&s.objectUrl!==objectUrl)URL.revokeObjectURL(s.objectUrl);
    Object.assign(s,{src,name,objectUrl:objectUrl||null,w:0,h:0,scale:1,panX:0,panY:0,fitted:true});
    const probe=new Image();
    probe.onload=()=>{
      if(s.src!==src)return;
      s.w=probe.naturalWidth||1;s.h=probe.naturalHeight||1;
      fitLoadedSide(side);
      renderCompare();
    };
    probe.onerror=()=>{if(s.src===src){s.w=0;s.h=0;renderCompare()}};
    probe.src=src;
    renderCompare();
  }
  function resetCompare(){
    closeSampleStack();
    closePreview();
    for(const side of SIDES){
      const s=compare[side];
      if(s.objectUrl)URL.revokeObjectURL(s.objectUrl);
      Object.assign(s,emptySide());
    }
    compare.linked=true;
    if(panel)renderCompare();
  }
  async function addPendingFiles(fileList){
    const files=[...(fileList||[])].filter(isImageFile);
    if(!files.length){say('请选择图片文件');return}
    const current=controller.state();
    if(current.busy){say('正在'+current.busy+'，请稍后再添加');return}
    if(current.batch){
      error='';
      try{
        await controller.addJobs(files);
        void loadJobThumbs();
        refresh();
      }catch(caught){
        if(caught?.name!=='AbortError')error=caught?.message||String(caught);
        refresh();
      }
      return;
    }
    const fresh=files.filter(file=>!draft.files.some(item=>item.name===file.name&&item.size===file.size));
    if(!fresh.length){say('这些图片已在待修区');return}
    fresh.forEach(file=>pendingUrls.set(file,URL.createObjectURL(file)));
    draft.files=[...draft.files,...fresh];
    refresh();
  }
  function clearPending(){
    for(const url of pendingUrls.values())URL.revokeObjectURL(url);
    pendingUrls.clear();
    draft.files=[];
  }
  function removePending(index){
    const file=draft.files[index];if(!file)return;
    const url=pendingUrls.get(file);
    if(url)URL.revokeObjectURL(url);
    pendingUrls.delete(file);
    draft.files.splice(index,1);
    refresh();
  }
  function setSample(side,file){
    if(controller.state().batch){say('当前批次已创建，新建批次后可更换样图');return}
    if(!isImageFile(file)){say('请选择图片文件');return}
    draft[side]=file;
    const url=URL.createObjectURL(file);
    setCompareSide(side,{src:url,name:file.name,objectUrl:url});
    refresh();
  }
  async function loadSampleImages(){
    const id=controller.state().batch?.id;
    let loaded=null;
    try{loaded=await controller.sampleSources?.()}catch(_){loaded=null}
    if(!loaded||id!==controller.state().batch?.id)return;
    const batch=controller.state().batch,samples=batch?.samples||{};
    for(const side of SIDES){
      if(!loaded[side]||draft[side])continue;
      const src=loaded[side];
      setCompareSide(side,{src,name:String(samples[side]||'').split('/').pop()||(side==='before'?'样图原图':'修后样图'),objectUrl:null});
    }
    requestAnimationFrame(()=>refitCompare());
  }
  async function loadJobThumbs(){
    const id=controller.state().batch?.id;
    let list=[];
    try{list=await (controller.jobThumbnails?.()||[])}catch(_){list=[]}
    if(id!==controller.state().batch?.id)return;
    jobThumbUrls=Object.fromEntries(list.filter(Boolean).map(item=>[item.id,item.src]));
    renderThumbs();
  }

  /* ── 左栏：待修区缩略图 ────────────────────────────────────────── */
  function renderThumbs(){
    const host=$('#batchThumbs');if(!host)return;
    const {batch}=controller.state();
    const count=$('#batchPendingCount'),empty=$('#batchPendingEmpty'),drop=$('#batchDropZone');
    if(batch){
      const jobs=batch.jobs;
      if(count)count.textContent=jobs.length?jobs.length+' 张':'';
      if(drop)drop.hidden=false;
      if(empty){empty.hidden=jobs.length>0;empty.textContent='还没有待修图片'}
      host.innerHTML=jobs.map(job=>{
        const thumb=jobThumbUrls[job.id];
        return `<button type="button" class="batch-thumb${selectedJobId===job.id?' active':''}" data-thumb-job="${esc(job.id)}" data-status="${esc(job.status)}" title="${esc(job.name)} · ${esc(stateNames[job.status]||job.status)}">
          ${thumb?`<img src="${thumb}" alt="">`:'<span class="batch-thumb-ph">…</span>'}
          <span class="batch-thumb-body"><span class="batch-thumb-name">${esc(job.name)}</span><span class="batch-thumb-status">${esc(stateNames[job.status]||job.status)}</span></span>
        </button>`;
      }).join('');
    }else{
      const files=draft.files;
      if(count)count.textContent=files.length?files.length+' 张':'';
      if(drop)drop.hidden=false;
      if(empty){empty.hidden=files.length>0;empty.textContent='还没有待修图片'}
      host.innerHTML=files.map((file,index)=>{
        const url=pendingUrls.get(file);
        return `<div class="batch-thumb" data-status="pending">
          ${url?`<img src="${url}" alt="">`:'<span class="batch-thumb-ph">…</span>'}
          <span class="batch-thumb-body"><span class="batch-thumb-name" title="${esc(file.name)}">${esc(file.name)}</span><span class="batch-thumb-status">待分析</span></span>
          <button type="button" class="batch-thumb-remove" data-thumb-remove="${index}" aria-label="移除 ${esc(file.name)}" title="移除">×</button>
        </div>`;
      }).join('');
    }
  }
  function focusJob(id){
    selectedJobId=id;
    const card=panel.querySelector(`[data-batch-job-card="${CSS.escape(id)}"]`);
    if(card)card.scrollIntoView({block:'nearest',behavior:'smooth'});
    renderThumbs();
    panel.querySelector('.batch-thumb.active')?.scrollIntoView({block:'nearest'});
  }

  /* ── 右栏：任务区（自动分析 / 编辑修正 / 批量执行） ───────────────── */
  function summaryLine(batch){
    const count=batch?batch.jobs.length:draft.files.length;
    const samples=batch?(batch.samples?2:0):((draft.before?1:0)+(draft.after?1:0));
    const sampleText=samples===2?'样图 2/2':samples===1?'样图 1/2':'样图未选';
    return `待修 ${count} 张 · ${sampleText}${!batch&&draft.imported?` · 已导入 ${esc(draft.imported.name)}`:''}`;
  }
  function analyzeStage(batch,busy){
    const approved=!!batch?.approved,hasSkill=!!batch?.skill;
    let body;
    if(approved&&editStep==='analyze'){
      const analysis=batch.analysis||batch.skill;
      body=`<p class="small batch-comment">${esc(analysis.summary||analysis.title)}</p>
        ${analysis.rules.map(rule=>`<details class="batch-rule"><summary>${esc(rule.label)}</summary>
          <p class="small">${esc(rule.subject)} · ${esc(rule.targetPart)} · ${esc(rule.magnitude)}</p>
          <p class="small">动机　${esc(rule.intent)}</p>
          <p class="small">定位　${esc(rule.target)}</p>
          ${rule.before?`<p class="small">修前　${esc(rule.before)}</p>`:''}
          <p class="small">手法　${esc(rule.instruction)}</p>
          <p class="small">效果　${esc(rule.expected)}</p>
          <p class="small">保护　${esc(rule.protect)}</p></details>`).join('')}
        ${batch.samples?`<label class="batch-field">样图补充说明<textarea id="batchGuidance" maxlength="1000" rows="3">${esc(draft.guidance)}</textarea></label>`
          :'<p class="small">当前批次使用导入的 Skill，可在第二步修改规则。</p>'}
        <div class="tool-row-buttons">${batch.samples?btn('learn','重新分析样图',!!busy,true):''}
          ${btn('use-analysis','用此分析编辑',!!busy)}${btn('cancel-edit','取消',!!busy)}</div>`;
    }else if(approved){
      body=`<p class="small batch-comment">${esc(batch.skill.title)} · ${batch.skill.rules.length} 条规则</p>
        <div class="tool-row-buttons">${btn('edit-analysis','检查分析',!!busy||!!editStep)}</div>`;
    }else if(hasSkill){
      body=`<p class="small batch-comment">已生成「${esc(batch.skill.title)}」· ${batch.skill.rules.length} 条规则，请在下方编辑修正。</p>`
        +(batch.samples?`<label class="batch-field">样图补充说明（可选）<textarea id="batchGuidance" rows="2" maxlength="1000" placeholder="例如：样图裁切可忽略，肩型按成片处理">${esc(draft.guidance)}</textarea></label>`:'');
    }else{
      const canAnalyze=batch?!!batch.samples:((!!draft.before&&!!draft.after)||!!draft.imported);
      body=`<p class="small batch-comment">${summaryLine(batch)}</p>
        <label class="batch-field">样图补充说明（可选）<textarea id="batchGuidance" rows="2" maxlength="1000" placeholder="例如：样图裁切可忽略，肩型按成片处理">${esc(draft.guidance||batch?.instructions||'')}</textarea></label>
        ${batch?'':`<label class="batch-field">已有 Skill（可选）<input id="batchImportedSkill" type="file" accept=".json,application/json">${draft.imported?`<span class="small">${esc(draft.imported.name)}（将跳过样图分析）</span>`:''}</label>`}
        <div class="tool-row-buttons">${btn('learn','自动分析',!!busy||!canAnalyze,true)}</div>`;
    }
    const badge=editStep==='analyze'?'检查中':approved?'已完成':hasSkill?'待编辑修正':busy==='分析样图'?'分析中':batch?'待分析':'待开始';
    return `<section class="batch-stage" data-stage="analyze" data-state="${approved&&editStep!=='analyze'?'done':'on'}">
      ${workspace.stageHead(1,'自动分析',badge)}
      ${body}
    </section>`;
  }
  function ruleField(index,field,label,value,multiline=false){
    return `<label class="batch-field"><span>${label}</span>${multiline
      ?`<textarea rows="2" data-rule="${index}" data-rule-field="${field}">${esc(value)}</textarea>`
      :`<input data-rule="${index}" data-rule-field="${field}" value="${esc(value)}">`}</label>`;
  }
  function ruleEditor(rule,index,busy){
    return `<details class="batch-rule" open>
      <summary>${esc(rule.label)} · ${esc(methodNames[rule.method]||rule.method)}</summary>
      <div class="batch-file-grid">
        ${ruleField(index,'label','规则名称',rule.label)}
        ${rule.method==='generate'?ruleField(index,'subject','完整主体（同一人及穿戴物填同名）',rule.subject):''}
        ${ruleField(index,'targetPart','目标部位',rule.targetPart)}
        ${ruleField(index,'intent','修图动机',rule.intent,true)}
        ${ruleField(index,'target','如何定位',rule.target,true)}
        ${ruleField(index,'instruction','怎么改',rule.instruction,true)}
        ${ruleField(index,'magnitude','相对幅度',rule.magnitude)}
        ${ruleField(index,'expected','目标效果',rule.expected,true)}
        ${ruleField(index,'protect','保护细节',rule.protect,true)}
        ${rule.method==='match-color'?ruleField(index,'targetColor','成片目标色',rule.targetColor):''}
        ${rule.method==='generate'?'':`<div class="batch-color-params">
          ${ruleField(index,'lightness','明度 ΔL',rule.lightness)}
          ${rule.method==='adjust-color'?ruleField(index,'a','红绿 Δa',rule.a)+ruleField(index,'b','黄蓝 Δb',rule.b):''}
        </div>`}
      </div>
      <button type="button" class="btn" data-remove-rule="${index}" ${busy?'disabled':''}>移除这条规则</button>
    </details>`;
  }
  function refineStage(batch,busy){
    const revising=editStep==='refine',approved=!!batch?.approved&&!revising,hasSkill=!!batch?.skill;
    let body;
    if(approved){
      body=`<p class="small batch-comment">${esc(batch.skill.rules.map(rule=>rule.label).join(' · ')||'样图中没有明确的修改规则')}</p>
        <div class="tool-row-buttons">${btn('edit-skill','修改规则',!!busy||!!editStep)}${btn('export-skill','导出 Skill')}</div>`;
    }else if(hasSkill&&batch){
      const skill=skillDraft||batch.skill;
      body=`${revising?`<p class="small batch-comment">仅改强度、调色参数或保护细节时优先复用定位。目标变化则重新定位。已有成片和工程保留为历史版本，修图需另行启动。</p>
        <div class="tool-row-buttons">${btn('cancel-edit','取消修改',!!busy)}
          ${batch.skillHistory?.length?`<select id="batchSkillHistory" aria-label="载入历史规则"><option value="">载入历史规则</option>
            ${batch.skillHistory.map((entry,i)=>`<option value="${i}">V${i+1} · ${esc(entry.skill.title)}</option>`).reverse().join('')}</select>`:''}</div>`:''}
        <label class="batch-field">Skill 名称<input id="batchSkillTitle" value="${esc(skill.title)}" maxlength="100"></label>
        <p class="small batch-comment">${esc(skill.summary||'检查每条规则的修图动机、目标部位、相对幅度和目标效果。')}</p>
        ${skill.rules.map((rule,index)=>ruleEditor(rule,index,busy)).join('')}
        ${skill.rules.length?'':'<p class="small">没有可执行的修改规则。可以补充说明后重新分析。</p>'}
        <div class="tool-row-buttons">${revising?
          btn('revise','保存规则',!!busy)+btn('revise-locate','确认并重新定位',!!busy,true):
          (batch.samples?btn('learn','重新分析',!!busy):'')+(batch.jobs.some(job=>job.status==='pending')?btn('approve-locate','确认并逐张分析待修图',!!busy,true):btn('approve','确认 Skill',!!busy,true))}</div>`;
    }else{
      body='<p class="small batch-comment">完成自动分析后，可在这里检查并修正每条修图规则。</p>';
    }
    return `<section class="batch-stage" data-stage="refine" data-state="${approved?'done':hasSkill?'on':'off'}">
      ${workspace.stageHead(2,'编辑修正',approved?'已确认':hasSkill?'待确认':'未开始')}
      ${body}
    </section>`;
  }
  const versionsOf=job=>[...(job.history||[]),job];
  const reviewExt=name=>String(name||'').toLowerCase().endsWith('.png')?'PNG':'JPG';
  const latestOutput=job=>versionsOf(job).findLastIndex(entry=>entry.review);
  function jobCard(job,busy,deferred){
    const groups=job.pipeline==='regions'?[]:AIPhotoBatchSubject.groupEdits(job.plan?.regions||[]);
    const correctable=job.phase==='locate'&&['uncertain','error'].includes(job.status);
    const editing=editingJobId===job.id;
    const canSkip=job.phase==='locate'&&['pending','ready','uncertain','error'].includes(job.status);
    const canQueue=!busy||busy==='逐张分析待修图';
    const rowButton=(action,label,disabled=false,index='')=>`<button type="button" class="btn" data-batch-job="${esc(job.id)}" data-batch-action="${action}" data-version="${index}" ${disabled?'disabled':''}>${label}</button>`;
    const messages=[...(job.error?[job.error]:[]),...(job.plan?.issues||[]),...(job.warnings||[])];
    const explanation=messages.length?`<ul class="batch-issues">${messages.map(message=>'<li>'+esc(message)+'</li>').join('')}</ul>`
      :job.plan?.summary?`<p class="small">${esc(job.plan.summary)}</p>`:'';
    return `<article class="batch-job batch-job-card" data-batch-job-card="${esc(job.id)}" data-status="${esc(job.status)}">
      <header><strong>${esc(job.name)}</strong><span class="batch-status">${job.history?.length?'V'+(job.history.length+1)+' · ':''}${esc(stateNames[job.status]||job.status)}
        ${deferred.has(job.id)?' · 已排队':''}${job.activeRegion?' · '+esc(job.activeRegion):''}</span></header>
      ${explanation}
      ${groups.length?`<p class="small">按主体合并 · ${groups.map(g=>esc(g.subject)+'（'+g.regions.length+' 处）').join('、')}</p>`:''}
      ${job.plan?.regions?.length?`<p class="small">${job.plan.regions.length} 个部位 · ${esc(job.plan.regions.map(region=>region.label).join('、'))}</p>`:''}
      ${job.plan?.absent?.length?`<p class="small">本图无需应用 · ${esc(job.plan.absent.map(item=>item.label).join('、'))}</p>`:''}
      ${correctable||editing?`<label class="batch-field">${editing?'定位说明（留空则按规则重新识别）':'纠正识别'}<textarea rows="2" maxlength="1500" data-batch-correction="${esc(job.id)}" placeholder="例如：只修画面右侧清楚可见的肩线">${esc(corrections.get(job.id)||'')}</textarea></label>`:''}
      <div class="tool-row-buttons">
        ${editing?rowButton('relocate','重新定位此图',!!busy)+rowButton('cancel-location','取消',!!busy):
          correctable?rowButton('correct',job.status==='error'?'重试定位':'纠正并重识别',!canQueue):
          rowButton('edit-location',job.status==='skipped'?'恢复定位':'修正定位',!!busy)}
        ${canSkip?rowButton('skip','跳过',!canQueue):''}
        ${job.status==='error'&&job.phase==='render'?rowButton('retry','继续修图',!!busy):''}
        ${job.plan?rowButton('selection','查看选区'):''}
        ${job.review?rowButton('preview','查看成片')+rowButton('save-review','另存 '+reviewExt(job.review)):''}
        ${job.status==='ready'?rowButton('retry',job.checkpoint?'继续修图':'修这张',!!busy):''}
        ${job.review&&job.plan?rowButton('rerender','重新修图',!!busy):''}
        ${job.checkpoint?rowButton('project','打开工程',!!busy):''}
      </div>
      ${job.history?.length?`<details class="batch-history"><summary>历史版本（${job.history.length}）</summary>
        ${job.history.map((entry,index)=>`<div class="tool-row-buttons"><span>V${index+1}${entry.review?'':' · 未完成'}</span>
          ${entry.review?rowButton('preview','查看',false,index)+rowButton('save-review','另存 '+reviewExt(entry.review),false,index):''}
          ${entry.review&&entry.checkpoint?rowButton('rollback','回退到此版本',!!busy,index):''}
          ${entry.checkpoint?rowButton('project','打开工程',!!busy,index):''}</div>`).reverse().join('')}</details>`:''}
    </article>`;
  }
  function runStage(batch,busy,pause,deferred,active){
    if(!batch?.approved){
      return `<section class="batch-stage" data-stage="run" data-state="off">
        ${workspace.stageHead(3,'批量执行','未开始')}
        <p class="small batch-comment">确认 Skill 后，可逐张分析待修图并开始批量修图。</p>
      </section>`;
    }
    const {jobs}=batch;
    if(editStep)busy='修改规则';
    const pending=jobs.filter(job=>job.status==='pending').length;
    const issues=jobs.filter(job=>job.phase==='locate'&&['uncertain','error'].includes(job.status)).length;
    const ready=jobs.filter(job=>job.status==='ready').length;
    const done=jobs.filter(job=>job.status==='done').length;
    const skipped=jobs.filter(job=>job.status==='skipped').length;
    const locating=busy==='逐张分析待修图',rendering=busy==='批量修图';
    const activeJob=locating?jobs.find(job=>job.id===active):null;
    const analyzed=jobs.filter(job=>job.phase==='locate'&&!['pending','locating'].includes(job.status)).length;
    const allDone=jobs.length>0&&done===jobs.length;
    const badge=locating?'分析中':rendering?'修图中':!jobs.length?'待上传':allDone?'已完成':'进行中';
    return `<section class="batch-stage" data-stage="run" data-state="${allDone?'done':jobs.length?'on':'off'}">
      ${workspace.stageHead(3,'批量执行',badge)}
      <div class="tool-row-buttons">
        ${btn('locate','逐张分析待修图',!!busy||!pending,true)}
        ${btn('render','开始批量修图',!!busy||!ready||!!pending||!!issues,true)}
        ${locating||rendering?btn('pause',pause?'正在暂停':'暂停',pause):''}
        ${jobs.some(job=>job.plan&&job.status!=='skipped')?btn('relocate-all','全部重新定位',!!busy):''}
        ${done?btn('rerender-all','重修已出图',!!busy):''}
      </div>
      ${ready?`<p class="small batch-comment">每个主体直接以完整底图生成一次，不再分离主体或补全背景。${batch.samples?'生成时附上修前、修后样张，只参考已确认规则的相对变化。':'当前批次无样张，按已确认规则修改。'}调色在本地完成。</p>`:''}
      <p class="small batch-comment">${locating?(activeJob?`正在分析：${esc(activeJob.name)}（${analyzed} / ${jobs.length}）`:`逐张分析待修图（${analyzed} / ${jobs.length}）`):jobs.length?`${jobs.length} 张 · ${ready} 待修 · ${issues} 待纠正 · ${done} 已输出 · ${skipped} 已跳过`:'待修区还没有图片，上传后即可逐张分析待修图。'}</p>
      <div class="batch-jobs">${jobs.map(job=>jobCard(job,busy,deferred)).join('')}</div>
    </section>`;
  }
  function taskHtml(){
    const {batch,busy,pause,deferred,active}=controller.state();
    return `<p class="batch-live small" aria-live="polite">${esc(busy?'正在'+busy+'…':notice)}</p>
      ${error?`<p class="batch-error" role="alert">${esc(error)}</p>`:''}
      ${analyzeStage(batch,busy)}
      ${refineStage(batch,busy)}
      ${runStage(batch,busy,pause,deferred,active)}`;
  }
  const reviewJobs=()=>controller.state().batch?.jobs.filter(job=>latestOutput(job)>=0)||[];
  function renderPreview(){
    const r=compare.review,jobs=reviewJobs(),host=$('#batchPreview');
    $('[data-review="start"]').hidden=!jobs.length||!!r.output;
    host.hidden=!r.job;
    $('#batchSampleStack').inert=!!r.job;
    panel.querySelector('.batch-compare-panes').inert=!!r.job;
    const split=$('#reviewSplit');
    split.hidden=!r.split;
    paneOf('review').hidden=!!r.split;
    host.querySelector('.batch-pane-status[data-side="review"]').hidden=!!r.split;
    const layout=host.querySelector('[data-review="layout"]');
    layout.hidden=!r.original;
    layout.textContent=r.split?'叠合对比':'并排对比';
    if(!r.job)return;
    const index=jobs.findIndex(job=>job.id===r.job.id);
    const version=$('#batchReviewVersion');
    const versionHost=r.split?host.querySelector('.batch-pane-head'):host.querySelector('.batch-pane-status[data-side="review"]');
    if(version.parentElement!==versionHost)versionHost.append(version);
    const entries=versionsOf(jobs[index]||r.job);
    version.hidden=!r.output||entries.length<2;
    if(!version.hidden){
      version.innerHTML=entries.map((item,i)=>item.review?`<option value="${i}">${i===entries.length-1?'当前':'历史'} V${i+1}</option>`:'').reverse().join('');
      version.value=String(r.index);
    }
    $('#batchReviewTitle').textContent=r.split?'成片审查':r.output?(r.showOriginal?'原图':'成片'):'选区';
    $('#batchLocationHint').hidden=r.output||!r.job.plan?.regions?.some(region=>region.method==='generate');
    $('#batchReviewName').textContent=$('#batchReviewName').title=r.job.name;
    $('#batchReviewMessage').textContent=r.message;
    $('.batch-review-nav').hidden=!r.output;
    $('#batchReviewCount').textContent=`${index+1} / ${jobs.length}`;
    $('[data-review="prev"]').disabled=index<=0;
    $('[data-review="next"]').disabled=index<0||index>=jobs.length-1;
    $('[data-review="close"]').textContent=r.output?'退出审查':'关闭预览';
    const toggle=$('#batchCompareBtn');
    toggle.hidden=!r.output||!!r.split;
    renderComparison('review',toggle,'返回成片');
  }

  function refresh(){
    const {batch,busy,directory}=controller.state();
    const uncertain=batch?.jobs.filter(job=>job.status==='uncertain').length||0;
    if(uncertain>lastUncertain&&(!inBatch()||$('#modalBackdrop').classList.contains('open')))say('批量修图有图片需要纠正定位');
    lastUncertain=uncertain;
    if(!panel?.isConnected)return;
    workspace.setTitle(panel,directory?.name||directory?.path||'未命名批次',directory?.path);
    const body=$('#batchTaskBody');
    const active=document.activeElement;
    const focusInfo=body&&body.contains(active)?{
      id:active.id||'',rule:active.dataset?.rule,field:active.dataset?.ruleField,
      correction:active.dataset?.batchCorrection||'',
      selection:typeof active.selectionStart==='number'?[active.selectionStart,active.selectionEnd]:null
    }:null;
    const scroll=body?body.scrollTop:0;
    if(body){
      body.innerHTML=taskHtml();
      const footer=panel.querySelector('.workspace-task-actions');
      const commands=body.querySelectorAll('.batch-stage > .tool-row-buttons > .primary, [data-batch-action="pause"]');
      footer.replaceChildren(...commands);
      body.scrollTop=scroll;
    }
    if(focusInfo){
      let next=null;
      if(focusInfo.id)next=panel.querySelector('#'+focusInfo.id);
      if(!next&&focusInfo.correction)next=[...panel.querySelectorAll('[data-batch-correction]')].find(el=>el.dataset.batchCorrection===focusInfo.correction);
      if(!next&&focusInfo.rule!=null&&focusInfo.field)next=[...panel.querySelectorAll('[data-rule]')].find(el=>el.dataset.rule===focusInfo.rule&&el.dataset.ruleField===focusInfo.field);
      if(next){
        next.focus({preventScroll:true});
        if(focusInfo.selection&&typeof next.setSelectionRange==='function'&&next.type!=='file'){
          try{next.setSelectionRange(focusInfo.selection[0],focusInfo.selection[1])}catch(_){}
        }
      }
    }
    for(const action of ['new','open']){
      const button=panel.querySelector(`.workbench-options [data-batch-action="${action}"]`);
      if(button)button.disabled=!!busy;
    }
    renderThumbs();
    renderCompare();
    renderPreview();
  }

  /* ── 事件 ─────────────────────────────────────────────────────── */
  function bindPanel(){
    panel.addEventListener('click',onClick);
    panel.addEventListener('input',onInput);
    panel.addEventListener('change',onChange);
    panel.addEventListener('keydown',event=>{
      if(event.target.closest?.('#batchDropZone')&&(event.key==='Enter'||event.key===' ')){
        event.preventDefault();
        $('#batchSourceFiles')?.click();
      }
    });
    panel.querySelectorAll('.batch-pane-view').forEach(view=>{
      const side=view.dataset.side;
      if(!SIDES.includes(side))return;
      view.addEventListener('click',event=>{
        if(compare[side].src||!canUpload()||event.target.closest('input'))return;
        event.preventDefault();
        paneFileInput(side)?.click();
      });
      view.addEventListener('dragover',event=>{
        if(!hasFiles(event))return;
        event.preventDefault();
        if(canUpload()){event.stopPropagation();view.classList.add('drag-over')}
      });
      view.addEventListener('dragleave',event=>{
        if(!view.contains(event.relatedTarget))view.classList.remove('drag-over');
      });
      view.addEventListener('drop',event=>{
        event.preventDefault();event.stopPropagation();
        view.classList.remove('drag-over');
        if(!canUpload())return;
        const file=imageFrom(event.dataTransfer);
        if(file)setSample(side,file);
      });
    });
    const drop=$('#batchDropZone');
    drop.addEventListener('click',event=>{
      if(event.target.closest('input'))return;
      $('#batchSourceFiles')?.click();
    });
    drop.addEventListener('dragover',event=>{
      if(!hasFiles(event))return;
      event.preventDefault();
      event.stopPropagation();drop.classList.add('drag-over');
    });
    drop.addEventListener('dragleave',event=>{
      if(!drop.contains(event.relatedTarget))drop.classList.remove('drag-over');
    });
    drop.addEventListener('drop',event=>{
      event.preventDefault();event.stopPropagation();
      drop.classList.remove('drag-over');
      addPendingFiles(event.dataTransfer.files);
    });
  }
  function onClick(event){
    const reviewButton=event.target.closest('[data-review]');
    if(reviewButton){reviewAction(reviewButton.dataset.review);return}
    const remove=event.target.closest('[data-remove-rule]');
    if(remove){
      const {batch}=controller.state();
      if(batch?.skill){skillDraft??=structuredClone(batch.skill);skillDraft.rules.splice(Number(remove.dataset.removeRule),1);refresh()}
      return;
    }
    const actionButton=event.target.closest('[data-batch-action]');
    if(actionButton){
      const {batch}=controller.state();
      const job=batch?.jobs.find(item=>item.id===actionButton.dataset.batchJob);
      actionButton.disabled=true;
      const index=actionButton.dataset.version;
      perform(actionButton.dataset.batchAction,job,index?Number(index):undefined).catch(caught=>{
        if(caught?.name!=='AbortError')error=caught?.message||String(caught);
        refresh();
      }).finally(()=>{if(actionButton.isConnected)actionButton.disabled=false});
      return;
    }
    const changeButton=event.target.closest('[data-pane-change]');
    if(changeButton){if(canUpload())paneFileInput(changeButton.dataset.paneChange)?.click();return}
    const thumbRemove=event.target.closest('[data-thumb-remove]');
    if(thumbRemove){removePending(Number(thumbRemove.dataset.thumbRemove));return}
    const thumbJob=event.target.closest('[data-thumb-job]');
    if(thumbJob){
      const id=thumbJob.dataset.thumbJob;
      const job=controller.state().batch?.jobs.find(item=>item.id===id);
      if(job&&latestOutput(job)>=0)void showPreview(job);
      else{closePreview();focusJob(id)}
      return;
    }
  }
  function onInput(event){
    const element=event.target,{batch}=controller.state();
    if(element.id==='batchGuidance')draft.guidance=element.value;
    if(element.id==='batchSkillTitle'&&batch?.skill){
      skillDraft??=structuredClone(batch.skill);
      skillDraft.title=element.value;
    }
    if(element.dataset.batchCorrection)corrections.set(element.dataset.batchCorrection,element.value);
    if(element.dataset.ruleField&&batch?.skill){
      skillDraft??=structuredClone(batch.skill);
      const field=element.dataset.ruleField;
      const rule=skillDraft.rules[Number(element.dataset.rule)];
      rule[field]=['lightness','a','b'].includes(field)?Number(element.value):element.value;
      if(field==='label')element.closest('.batch-rule').querySelector('summary').textContent=rule.label+' · '+(methodNames[rule.method]||rule.method);
    }
  }
  function onChange(event){
    const element=event.target;
    if(element.id==='batchReviewVersion'){
      const job=reviewJobs().find(item=>item.id===compare.review.job?.id);
      if(job)void showPreview(job,Number(element.value));
      return;
    }
    if(element.id==='batchSkillHistory'&&element.value!==''){
      const entry=controller.state().batch.skillHistory[Number(element.value)];
      skillDraft=structuredClone(entry.skill);
      analysisDraft=entry.analysis||entry.skill;
      draft.guidance=entry.instructions||'';
      refresh();
      return;
    }
    if(element.id==='batchSourceFiles'){
      addPendingFiles(element.files);
      element.value='';
      return;
    }
    if(element.id==='batchSampleBefore'||element.id==='batchSampleAfter'){
      const file=element.files?.[0];
      if(file)setSample(element.id==='batchSampleBefore'?'before':'after',file);
      element.value='';
      return;
    }
    if(element.id==='batchImportedSkill'){
      const file=element.files?.[0];
      if(file){draft.imported=file;refresh()}
      return;
    }
  }

  /* ── 预览 ─────────────────────────────────────────────────────── */
  function closePreview(){
    if(!compare.review.job)return;
    viewer.stopDrag();
    if(reviewPair){
      reviewPair.stopDrag();
      reviewPair.showPair({before:{title:'原图'},after:{title:'成片'}});
    }
    for(const url of compare.review.urls||[])URL.revokeObjectURL(url);
    compare.review.result?.remove();
    compare.review.original?.remove();
    compare.review=emptySide();
    renderPreview();
  }
  function setReviewLayout(split,saved){
    const r=compare.review;
    r.split=split;
    renderPreview();
    const container=$('#reviewSplit');
    if(!split){
      if(r.fitted)fitSide('review');
      renderPreview();return;
    }
    if(!reviewPair){
      container.innerHTML=workspace.pairHtml('review',{stack:false});
      reviewPair=workspace.createPair(container.firstElementChild);
    }
    if(r.pairLoaded){reviewPair.refitCompare();return}
    r.pairLoaded=true;
    reviewPair.showPair({
      before:{title:'原图',name:r.job.name,load:()=>r.original.src},
      after:{title:'成片',name:r.job.name,load:()=>r.result.src}
    },saved);
  }
  function reviewAction(action){
    const r=compare.review;
    if(action==='close'){closePreview();return}
    if(action==='layout'&&r.original){setReviewLayout(!r.split);return}
    if(action==='compare'){
      if(r.original){r.showOriginal=!r.showOriginal;renderPreview()}
      return;
    }
    const jobs=reviewJobs();
    const job=action==='start'?(jobs.find(item=>item.id===selectedJobId)||jobs[0])
      :jobs[jobs.findIndex(item=>item.id===r.job.id)+(action==='next'?1:-1)];
    if(job)void showPreview(job);
  }
  async function loadReviewImage(review,job,original){
    const file=await controller.previewFile(job,original);
    if(compare.review!==review)throw Error('预览已关闭');
    // 并排模式稍后还会引用同一张图，退出审查时再统一释放。
    const url=URL.createObjectURL(file);
    (review.urls??=[]).push(url);
    return AIPhotoBatchEdit.loadImage(url);
  }
  function selectionPreview(image,job){
    const canvas=AIPhotoBatchEdit.preview(image,900),ctx=canvas.getContext('2d');
    for(const region of job.plan?.regions||[]){
      ctx.beginPath();
      region.polygon.forEach((point,index)=>ctx[index?'lineTo':'moveTo'](point.x*canvas.width,point.y*canvas.height));
      ctx.closePath();
      ctx.fillStyle='rgba(54,118,222,.18)';ctx.fill();
      ctx.strokeStyle='#73afff';ctx.lineWidth=2;ctx.stroke();
    }
    canvas.setAttribute('aria-label','原图和已识别的修改定位区域');
    return canvas;
  }
  async function showPreview(job,index=latestOutput(job)){
    const previous=compare.review;
    const saved=previous.split&&previous.job.id===job.id?reviewPair.snapshot():null;
    closePreview();
    const r=compare.review;
    const output=index>=0;
    Object.assign(r,{job,index,output,message:'正在加载…'});
    focusJob(job.id);
    renderPreview();
    try{
      const [image,original]=await Promise.all([
        loadReviewImage(r,output?versionsOf(job)[index]:job,!output),
        r.output?loadReviewImage(r,job,true).catch(()=>null):null
      ]);
      // 切图或关闭后，旧请求不能覆盖当前画面。
      if(compare.review!==r)return;
      const result=r.output?image:selectionPreview(image,job);
      image.alt='成片';
      if(original)original.alt='原图';
      Object.assign(r,{result,original,w:result.naturalWidth||result.width,h:result.naturalHeight||result.height,
        message:r.output&&!original?'原图加载失败，仅显示成片':''});
      for(const element of [result,original]){
        if(!element)continue;
        element.className='batch-pane-img';
        element.draggable=false;
        paneOf('review').appendChild(element);
      }
      if(output&&previous.output&&previous.job.id===job.id&&previous.w===r.w&&previous.h===r.h){
        const {scale,panX,panY,fitted,checker}=previous;
        Object.assign(r,{scale,panX,panY,fitted,checker});
      }else fitSide('review');
      if(previous.split&&original)setReviewLayout(true,saved);
    }catch(caught){
      if(compare.review!==r)return;
      r.message='预览加载失败：'+(caught.message||String(caught));
    }
    renderPreview();
  }

  /* ── 动作 ─────────────────────────────────────────────────────── */
  function endRevision(){
    editStep='';analysisDraft=null;skillDraft=null;editingJobId=null;
    draft.guidance=controller.state().batch?.instructions||'';
  }
  function resetDraft(){
    if(controller.state().busy)return;
    if(controller.state().batch&&!window.confirm('新建批次将关闭当前批次面板（批次文件仍保留在磁盘，可稍后用“打开批次”继续）。是否继续？'))return;
    endRevision();
    controller.reset();
    skillDraft=null;error='';notice='';selectedJobId=null;
    corrections.clear();jobThumbUrls={};
    clearPending();
    draft.before=null;draft.after=null;draft.imported=null;draft.guidance='';
    resetCompare();
    refresh();
  }
  async function perform(action,job,index){
    error='';notice='';
    const {batch}=controller.state();
    if(action==='preview')return showPreview(job,index);
    if(action==='selection')return showPreview(job,-1);
    if(action==='edit-analysis'||action==='edit-skill'||action==='use-analysis'){
      closePreview();
      endRevision();
      editStep=action==='edit-analysis'?'analyze':'refine';
      if(editStep==='refine')skillDraft=structuredClone(action==='use-analysis'?(batch.analysis||batch.skill):batch.skill);
      refresh();
      panel.querySelector(`[data-stage="${editStep}"]`).scrollIntoView({block:'start'});
      return;
    }
    if(action==='cancel-edit'){endRevision();refresh();return}
    if(action==='edit-location'){
      editingJobId=job.id;
      corrections.set(job.id,(job.corrections||[]).join('\n').slice(-1500));
      if(job.plan)void showPreview(job,-1);
      refresh();
      panel.querySelector(`[data-batch-correction="${CSS.escape(job.id)}"]`)?.focus();
      return;
    }
    if(action==='cancel-location'){
      corrections.delete(job.id);editingJobId=null;
      if(compare.review.job===job&&!compare.review.output)closePreview();
    }
    if(action==='new'){resetDraft();return}
    if(action==='open'){
      if(!window.showDirectoryPicker)throw new Error('请在桌面版或支持本地目录的浏览器打开批次');
      const options={mode:'readwrite',id:'aiphoto-batch'};
      if(typeof folderRoot!=='undefined'&&folderRoot)options.startIn=folderRoot;
      const handle=await showDirectoryPicker(options);
      await controller.open(handle);
      endRevision();
      error='';selectedJobId=null;corrections.clear();jobThumbUrls={};
      clearPending();draft.before=null;draft.after=null;draft.imported=null;
      resetCompare();
      refresh();
      void loadSampleImages();
      void loadJobThumbs();
    }
    if(action==='learn'){
      if(!batch){
        const imported=draft.imported?retouchSkillFromFile(await draft.imported.text()):null;
        if(!imported&&(!draft.before||!draft.after))throw new Error('请上传原图和修后样图，或导入已有 Skill');
        const root=await writableProjectRoot(true);
        if(!root)return;
        await controller.create(root,{before:draft.before,after:draft.after,files:draft.files,skill:imported,instructions:draft.guidance});
        clearPending();draft.imported=null;skillDraft=null;corrections.clear();selectedJobId=null;
        refresh();
        void loadJobThumbs();
        if(imported)return;
        const skill=await controller.learn(draft.guidance);
        skillDraft=structuredClone(skill);
      }else{
        if(!batch.samples)throw new Error('当前批次没有样图，无法重新分析');
        const skill=await controller.learn(draft.guidance);
        skillDraft=structuredClone(skill);
        if(batch.approved){
          editStep='refine';analysisDraft=skill;
          refresh();
          panel.querySelector('[data-stage="refine"]').scrollIntoView({block:'start'});
          return;
        }
      }
    }
    if(action==='approve'||action==='approve-locate'){
      await controller.approve(skillDraft||batch.skill);
      skillDraft=null;
      if(action==='approve-locate'&&controller.state().batch?.jobs.some(job=>job.status==='pending'))await controller.locateAll();
    }
    if(action==='export-skill'){
      await download(new Blob([JSON.stringify(batch.skill,null,2)],{type:'application/json'}),safeProjectName(batch.skill.title)+'.skill.json');
    }
    if(action==='revise'||action==='revise-locate'){
      await controller.approve(skillDraft,{revise:true,analysis:analysisDraft,instructions:draft.guidance});
      endRevision();corrections.clear();closePreview();
      notice='规则已更新，旧成片和工程可从历史版本查看。';
      refresh();
      panel.querySelector('[data-stage="run"]').scrollIntoView({block:'start'});
      if(action==='revise-locate')await controller.locateAll();
    }
    if(action==='relocate'||action==='relocate-all'){
      if(!job&&!window.confirm('重新分析所有未跳过的图片？已有成片和工程将保留为历史版本，定位后可检查选区再修图。'))return;
      const correction=job?corrections.get(job.id):undefined;
      closePreview();editingJobId=null;
      await controller.locateAll({restart:true,id:job?.id,correction});
      if(job){
        corrections.delete(job.id);
        const updated=batch.jobs.find(item=>item.id===job.id);
        if(updated.plan)await showPreview(updated,-1);
      }else corrections.clear();
    }
    if(action==='rerender'||action==='rerender-all'){
      const target=job?'这张图片':batch.jobs.filter(item=>item.review).length+' 张已出图的图片';
      if(!window.confirm('沿用当前选区重新生成'+target+'？将保留历史成片和工程，重新生成可能消耗积分。'))return;
      closePreview();editingJobId=null;
      await controller.renderAllJobs(job?.id,{restart:true});
      if(job){
        const updated=batch.jobs.find(item=>item.id===job.id);
        if(updated.review)await showPreview(updated);
      }
    }
    if(action==='rollback'){
      if(!job)throw new Error('找不到待修图片');
      if(index===undefined||!job.history?.[index]?.review)throw new Error('请选择带成片的历史版本');
      if(!window.confirm('将历史版本 V'+(index+1)+' 的成片与工程另存为当前版本？'))return;
      closePreview();editingJobId=null;
      await controller.rollback(job.id,index);
      notice='已回退到历史版本 V'+(index+1)+'，并另存为新的当前版本。';
      const updated=batch.jobs.find(item=>item.id===job.id);
      if(updated?.review)await showPreview(updated);
      return;
    }
    if(action==='locate')await controller.locateAll();
    if(action==='render')await controller.renderAllJobs();
    if(action==='pause')controller.requestPause();
    if(action==='correct'){
      await controller.correct(job.id,corrections.get(job.id)||'');
      corrections.delete(job.id);
    }
    if(action==='skip')await controller.skip(job.id);
    if(action==='retry'){
      await controller.renderAllJobs(job.id);
      if(job.review)await showPreview(job);
    }
    if(action==='save-review'){
      const entry=index===undefined?job:job.history[index];
      await download(await controller.previewFile(entry),entry.review);
    }
    if(action==='project'){
      await openProjectDirectory(await controller.projectHandle(job,index));
      close();
      return;
    }
    refresh();
  }

  function retouchSkillFromFile(text){
    try{return AIPhotoBatchRetouch.validateSkill(JSON.parse(text))}
    catch(error){throw new Error('无法导入 Skill：'+error.message)}
  }

  /* ── 打开 / 关闭 / 切换工作区 ─────────────────────────────────── */
  async function open(){
    if(!panel||!panel.isConnected){
      build();
      if(!keyBound){
        keyBound=true;
        document.addEventListener('keydown',event=>{
          if(!inBatch()||$('#modalBackdrop').classList.contains('open'))return;
          if(!compare.review.job){
            if(compare.stack.w&&event.key==='Escape'){event.stopImmediatePropagation();closeSampleStack()}
            return;
          }
          if(event.key==='Escape'){event.stopImmediatePropagation();closePreview();return}
          if(!compare.review.output||event.altKey||event.metaKey||event.ctrlKey||event.shiftKey||
             event.target.closest?.('input,textarea,select,[contenteditable]'))return;
          if(event.key==='ArrowLeft'||event.key==='ArrowRight'){
            event.preventDefault();event.stopImmediatePropagation();
            reviewAction(event.key==='ArrowLeft'?'prev':'next');
          }
        },true);

      }
    }
    if(!await switchWorkspace('batch'))return;
    refresh();
    refitCompare();
    requestAnimationFrame(()=>refitCompare());
  }
  async function close(){
    if(generationWorkspace()==='edit')return;
    if(!await switchWorkspace('edit'))return;
  }
  function toggle(){
    if(inBatch())return close();
    return open();
  }

  async function flushSave(){
    try{return await controller.flush()}catch(error){say('保存批量修图进度失败：'+error.message);return 0}
  }
  globalThis.AIPhotoBatchPanel={open,close,toggle,switchWorkspace,flushSave};
}());
