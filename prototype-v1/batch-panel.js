/* Batch retouch workspace: pending queue (left), sample comparison (center), tasks (right). */
(function () {
  'use strict';

  const SIDES=['before','after'];
  const methodNames={generate:'AI 局部生成','match-color':'校准服装颜色','adjust-color':'相对调色'};
  const stateNames={pending:'待定位',locating:'定位中',uncertain:'需要纠正',ready:'已定位',
    working:'处理中',done:'待审查',skipped:'已跳过',error:'处理失败'};
  const esc=value=>escapeHtml(String(value??''));
  const btn=(action,label,disabled=false,primary=false)=>`<button type="button" class="btn ${primary?'primary':''}" data-batch-action="${action}" ${disabled?'disabled':''}>${label}</button>`;
  const isImageFile=file=>!!file&&(/^image\//i.test(file.type)||/\.(?:jpe?g|png|webp|bmp|gif|avif)$/i.test(file.name));
  const hasFiles=event=>[...(event.dataTransfer?.types||[])].includes('Files');
  const imageFrom=dataTransfer=>[...(dataTransfer?.files||[])].find(isImageFile)||null;
  const say=message=>{if(typeof toast==='function')toast(message)};

  const draft={before:null,after:null,files:[],imported:null,guidance:''};
  const corrections=new Map();
  const pendingUrls=new Map();
  let jobThumbUrls={};
  let panel=null, skillDraft=null, review=null, error='', notice='', lastUncertain=0, reviewToken=0, selectedJobId=null;
  let compare={linked:true,before:emptySide(),after:emptySide()};
  let drag=null, keyBound=false, switching=false;
  const controller=AIPhotoBatchWorkbench.createController({update:()=>refresh()});

  function emptySide(){return {src:'',name:'',objectUrl:null,w:0,h:0,scale:1,panX:0,panY:0,fitted:true,checker:false}}

  /* ── 工作区切换（顶部/底部固定，主体按工作区重构） ───────────────── */
  const appEl=()=>$('#app');
  const inBatch=()=>appEl()?.dataset.workspace==='batch';
  function mountFooter(mode){
    const footer=$('#appFooter');if(!footer)return;
    const host=mode==='batch'?panel?.querySelector('.batch-col.batch-pending'):$('.sidebar');
    if(host&&footer.parentElement!==host)host.appendChild(footer);
  }
  function setWorkspace(mode){
    const app=appEl();if(!app)return;
    app.dataset.workspace=mode;
    mountFooter(mode);
    if(mode==='batch')requestAnimationFrame(()=>refitCompare());
    else if(typeof fitStage==='function')fitStage();
  }
  /* 切换工作区前先把单图编辑里未保存的改动写入项目；批量侧本身逐步落盘。 */
  async function saveBeforeSwitch(){
    const flush=globalThis.AIPhotoFlushSave;
    if(typeof flush!=='function')return;
    try{await flush()}catch(_){}
  }
  async function switchWorkspace(mode){
    if(switching)return false;
    switching=true;
    try{
      await saveBeforeSwitch();
      setWorkspace(mode);
      return true;
    }finally{switching=false}
  }

  /* ── 骨架 ─────────────────────────────────────────────────────── */
  function paneStatusHtml(side,title){
    const sync=side==='after'?`<button type="button" class="btn icon" id="batchLinkBtn" aria-pressed="true" aria-label="同步控制" title="同步控制：缩放或拖动时同步原图与修好样图"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M10.6 13.4a4 4 0 0 0 5.66 0l2.1-2.1a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M13.4 10.6a4 4 0 0 0-5.66 0l-2.1 2.1a4 4 0 0 0 5.66 5.66l1-1"/></svg></button>`:'';
    return `<div class="canvas-status batch-pane-status" data-side="${side}">
      <div class="toolbar-group zoom-group">
        <button type="button" class="btn icon" data-pane-checker="${side}" aria-pressed="false" aria-label="透明棋盘格" title="透明棋盘格"><span class="checker"></span></button>
        <span class="divider"></span>
        <button type="button" class="btn icon" data-cmp-zoom="out" data-cmp-side="${side}" aria-label="缩小${title}" title="缩小">−</button>
        <span class="zoom" data-pane-zoom="${side}">—</span>
        <button type="button" class="btn icon" data-cmp-zoom="in" data-cmp-side="${side}" aria-label="放大${title}" title="放大">+</button>
        <button type="button" class="btn" data-cmp-zoom="fit" data-cmp-side="${side}" title="适应窗口">适应</button>
        <button type="button" class="btn" data-cmp-zoom="actual" data-cmp-side="${side}" title="按实际像素 1:1 显示">1:1</button>
      </div>
      ${sync}
    </div>`;
  }
  function paneHtml(side,title,inputId){
    return `<div class="batch-pane" data-side="${side}">
      <div class="batch-pane-head">
        <span class="batch-pane-title">${title}</span>
        <span class="batch-pane-name" data-pane-name="${side}"></span>
        <button type="button" class="btn batch-pane-change" data-pane-change="${side}" hidden>更换</button>
      </div>
      <div class="batch-pane-view" data-side="${side}">
        <img class="batch-pane-img" alt="${title}" draggable="false" hidden>
        <div class="batch-pane-empty" data-pane-empty="${side}"><span>拖拽图片到此处</span><span>或点击上传${title}</span></div>
        <input id="${inputId}" type="file" accept="image/*" hidden>
      </div>
      ${paneStatusHtml(side,title)}
    </div>`;
  }
  function shellHtml(){
    return `<aside class="batch-col batch-pending">
      <header class="batch-col-head"><h2>待修区</h2><span class="batch-col-meta" id="batchPendingCount"></span></header>
      <div class="batch-pending-body">
        <div class="batch-drop" id="batchDropZone" role="button" tabindex="0" aria-label="上传待修图片">
          <span class="batch-drop-plus">＋</span>
          <span>拖拽图片到此处，或点击上传</span>
          <input id="batchSourceFiles" type="file" accept="image/*" multiple hidden>
        </div>
        <div class="batch-thumbs" id="batchThumbs"></div>
        <p class="batch-pending-empty" id="batchPendingEmpty">还没有待修图片</p>
      </div>
    </aside>
    <section class="batch-col batch-compare">
      <div class="batch-compare-panes">
        ${paneHtml('before','原图','batchSampleBefore')}
        ${paneHtml('after','修好样图','batchSampleAfter')}
        <div class="batch-preview" id="batchPreview" hidden></div>
      </div>
    </section>
    <aside class="batch-col batch-tasks">
      <header class="batch-col-head"><h2>任务</h2>
        <div class="workbench-button-row">${btn('new','新建批次')}${btn('open','打开批次')}</div>
      </header>
      <div class="batch-task-body" id="batchTaskBody"></div>
    </aside>`;
  }
  function build(){
    const host=$('#batchWorkspace');
    if(!host)throw new Error('批量修图工作区未就绪');
    host.innerHTML=`<div id="batchRetouchPanel" class="batch-shell">${shellHtml()}</div>`;
    panel=$('#batchRetouchPanel');
    bindPanel();
  }

  /* ── 对比区缩放 / 拖动 / 联动 ──────────────────────────────────── */
  const paneOf=side=>panel.querySelector(`.batch-pane-view[data-side="${side}"]`);
  function fitScale(side){
    const s=compare[side],view=paneOf(side);
    if(!view||!s.w||!s.h)return 1;
    const w=Math.max(40,view.clientWidth-40),h=Math.max(40,view.clientHeight-40);
    return clamp(Math.min(w/s.w,h/s.h),.02,8);
  }
  function fitSide(side){
    const s=compare[side];if(!s.src||!s.w)return;
    s.scale=fitScale(side);s.panX=0;s.panY=0;s.fitted=true;
  }
  function fitLoadedSide(side){
    fitSide(side);
    const otherKey=side==='before'?'after':'before',other=compare[otherKey];
    if(compare.linked&&other.src&&other.w&&other.fitted){
      fitSide(otherKey);
      const both=Math.min(compare[side].scale,other.scale);
      compare[side].scale=both;other.scale=both;
    }
  }
  function fitAll(){
    const ready=SIDES.filter(side=>compare[side].src&&compare[side].w);
    if(!ready.length)return;
    ready.forEach(fitSide);
    if(compare.linked&&ready.length===2){
      const both=Math.min(compare.before.scale,compare.after.scale);
      compare.before.scale=both;compare.after.scale=both;
    }
  }
  function refitCompare(){
    if(!panel?.isConnected)return;
    const ready=SIDES.filter(side=>compare[side].src&&compare[side].w);
    if(!ready.length){renderCompare();return}
    ready.forEach(side=>{if(compare[side].fitted)fitSide(side)});
    if(compare.linked&&ready.length===2&&compare.before.fitted&&compare.after.fitted){
      const both=Math.min(compare.before.scale,compare.after.scale);
      compare.before.scale=both;compare.after.scale=both;
    }
    renderCompare();
  }
  function applyZoom(side,nextScale,anchor){
    const targets=compare.linked?SIDES:[side];
    let changed=false;
    for(const key of targets){
      const s=compare[key];if(!s.src||!s.w)continue;
      const next=clamp(nextScale,.02,16),ratio=next/s.scale;
      if(!Number.isFinite(ratio)||ratio<=0||Math.abs(ratio-1)<1e-4)continue;
      const view=paneOf(key);
      const ax=anchor&&key===side?anchor.x-view.clientWidth/2:0;
      const ay=anchor&&key===side?anchor.y-view.clientHeight/2:0;
      s.panX=ax-(ax-s.panX)*ratio;
      s.panY=ay-(ay-s.panY)*ratio;
      s.scale=next;s.fitted=false;changed=true;
    }
    if(changed)renderCompare();
  }
  function handleZoom(kind,side='before'){
    if(kind==='fit'){
      if(compare.linked)fitAll();else fitSide(side);
      renderCompare();return;
    }
    if(kind==='actual'){
      for(const key of (compare.linked?SIDES:[side])){
        const s=compare[key];if(s.src&&s.w){s.scale=1;s.panX=0;s.panY=0;s.fitted=false}
      }
      renderCompare();return;
    }
    const factor=kind==='in'?1.25:1/1.25;
    if(compare.linked){
      const s=compare[side];
      if(s.src&&s.w)applyZoom(side,s.scale*factor,null);
      else{
        const ref=SIDES.find(key=>compare[key].src&&compare[key].w);
        if(ref)applyZoom(ref,compare[ref].scale*factor,null);
      }
    }else{
      const s=compare[side];if(s.src&&s.w)applyZoom(side,s.scale*factor,null);
    }
  }
  function toggleLink(){
    compare.linked=!compare.linked;
    if(compare.linked){
      const ref=SIDES.find(side=>compare[side].src&&compare[side].w);
      if(ref)for(const side of SIDES){
        const s=compare[side];
        if(s.src&&s.w&&side!==ref){s.scale=compare[ref].scale;s.fitted=false}
      }
    }
    renderCompare();
  }
  function onWheel(event,side){
    const s=compare[side];if(!s.src||!s.w)return;
    event.preventDefault();
    const view=event.currentTarget,rect=view.getBoundingClientRect();
    const unit=event.deltaMode===1?18:event.deltaMode===2?rect.height:1;
    const delta=clamp(event.deltaY*unit,-180,180);
    applyZoom(side,s.scale*Math.exp(-delta*.0018),{x:event.clientX-rect.left,y:event.clientY-rect.top});
  }
  function onPanePointerDown(event,side){
    const view=event.currentTarget,s=compare[side];
    if(event.button!==0||!s.src||!s.w)return;
    drag={side,pointerId:event.pointerId,view,x:event.clientX,y:event.clientY};
    view.classList.add('dragging');
    try{view.setPointerCapture(event.pointerId)}catch(_){}
    event.preventDefault();
  }
  function onPanePointerMove(event){
    if(!drag||event.pointerId!==drag.pointerId)return;
    const dx=event.clientX-drag.x,dy=event.clientY-drag.y;
    if(!dx&&!dy)return;
    drag.x=event.clientX;drag.y=event.clientY;
    for(const key of (compare.linked?SIDES:[drag.side])){
      const s=compare[key];if(!s.src||!s.w)continue;
      s.panX+=dx;s.panY+=dy;s.fitted=false;
    }
    renderCompare();
  }
  function onPanePointerUp(event){
    if(!drag||event.pointerId!==drag.pointerId)return;
    const {view,pointerId}=drag;drag=null;
    view.classList.remove('dragging');
    try{if(view.hasPointerCapture(pointerId))view.releasePointerCapture(pointerId)}catch(_){}
  }
  const paneFileInput=side=>panel.querySelector('#'+(side==='before'?'batchSampleBefore':'batchSampleAfter'));
  const canUpload=()=>!controller.state().batch;

  function setCompareSide(side,{src,name='',objectUrl=null}){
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
    for(const side of SIDES){
      const s=compare[side];
      if(s.objectUrl)URL.revokeObjectURL(s.objectUrl);
      Object.assign(s,emptySide());
    }
    compare.linked=true;
    if(panel)renderCompare();
  }
  function renderCompare(){
    if(!panel?.isConnected)return;
    const link=$('#batchLinkBtn');if(!link)return;
    link.classList.toggle('selected',compare.linked);
    link.setAttribute('aria-pressed',String(compare.linked));
    const locked=!!controller.state().batch;
    for(const side of SIDES){
      const s=compare[side],view=paneOf(side);
      if(!view)continue;
      const img=view.querySelector('.batch-pane-img'),empty=view.querySelector('.batch-pane-empty');
      const name=panel.querySelector(`[data-pane-name="${side}"]`),change=panel.querySelector(`[data-pane-change="${side}"]`);
      view.classList.toggle('is-locked',locked);
      if(s.src&&s.w){
        if(img.getAttribute('src')!==s.src)img.setAttribute('src',s.src);
        img.hidden=false;empty.hidden=true;
        img.style.width=s.w+'px';img.style.height=s.h+'px';
        img.style.transform=`translate(-50%, -50%) translate(${s.panX.toFixed(2)}px, ${s.panY.toFixed(2)}px) scale(${s.scale})`;
      }else{
        img.hidden=true;if(img.hasAttribute('src'))img.removeAttribute('src');empty.hidden=false;
      }
      img.classList.toggle('show-checker',!!s.checker);
      const checker=panel.querySelector(`[data-pane-checker="${side}"]`);
      if(checker)checker.setAttribute('aria-pressed',String(!!s.checker));
      if(name)name.textContent=s.name||'';
      if(change)change.hidden=!s.src||locked;
    }
    for(const side of SIDES){
      const label=panel.querySelector(`[data-pane-zoom="${side}"]`);
      if(!label)continue;
      const s=compare[side];
      label.textContent=s.src&&s.w?Math.round(s.scale*100)+'%':'—';
    }
  }

  /* ── 上传：待修区 / 样图对比 ───────────────────────────────────── */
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
    if(approved){
      body=`<p class="small batch-comment">${esc(batch.skill.title)} · ${batch.skill.rules.length} 条规则</p>`;
    }else if(hasSkill){
      body=`<p class="small batch-comment">已生成「${esc(batch.skill.title)}」· ${batch.skill.rules.length} 条规则，请在下方编辑修正。</p>`
        +(batch.samples?`<label class="batch-field">样图补充说明（可选）<textarea id="batchGuidance" rows="2" maxlength="1000" placeholder="例如：样图裁切可忽略，肩型按成片处理">${esc(draft.guidance||batch.instructions||'')}</textarea></label>`:'');
    }else{
      const canAnalyze=batch?!!batch.samples:((!!draft.before&&!!draft.after)||!!draft.imported);
      body=`<p class="small batch-comment">${summaryLine(batch)}</p>
        <label class="batch-field">样图补充说明（可选）<textarea id="batchGuidance" rows="2" maxlength="1000" placeholder="例如：样图裁切可忽略，肩型按成片处理">${esc(draft.guidance||batch?.instructions||'')}</textarea></label>
        ${batch?'':`<label class="batch-field">已有 Skill（可选）<input id="batchImportedSkill" type="file" accept=".json,application/json">${draft.imported?`<span class="small">${esc(draft.imported.name)}（将跳过样图分析）</span>`:''}</label>`}
        <div class="tool-row-buttons">${btn('learn','自动分析',!!busy||!canAnalyze,true)}</div>`;
    }
    const badge=approved?'已完成':hasSkill?'待编辑修正':busy==='分析样图'?'分析中':batch?'待分析':'待开始';
    return `<section class="batch-stage" data-stage="analyze" data-state="${approved?'done':'on'}">
      <div class="batch-stage-head"><h3><span class="batch-step">1</span>自动分析</h3><span class="batch-stage-badge">${badge}</span></div>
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
    const approved=!!batch?.approved,hasSkill=!!batch?.skill;
    let body;
    if(approved){
      body=`<div class="batch-skill-confirmed"><p class="small">${esc(batch.skill.rules.map(rule=>rule.label).join(' · ')||'样图中没有明确的修改规则')}</p>${btn('export-skill','导出 Skill')}</div>`;
    }else if(hasSkill&&batch){
      const skill=skillDraft||batch.skill;
      body=`<label class="batch-field">Skill 名称<input id="batchSkillTitle" value="${esc(skill.title)}" maxlength="100"></label>
        <p class="small batch-comment">${esc(skill.summary||'检查每条规则的修图动机、目标部位、相对幅度和目标效果。')}</p>
        ${skill.rules.map((rule,index)=>ruleEditor(rule,index,busy)).join('')}
        ${skill.rules.length?'':'<p class="small">没有可执行的修改规则。可以补充说明后重新分析。</p>'}
        <div class="tool-row-buttons">${batch.samples?btn('learn','重新分析',!!busy):''}${batch.jobs.some(job=>job.status==='pending')?btn('approve-locate','确认并逐张分析待修图',!!busy,true):btn('approve','确认 Skill',!!busy,true)}</div>`;
    }else{
      body='<p class="small batch-comment">完成自动分析后，可在这里检查并修正每条修图规则。</p>';
    }
    return `<section class="batch-stage" data-stage="refine" data-state="${approved?'done':hasSkill?'on':'off'}">
      <div class="batch-stage-head"><h3><span class="batch-step">2</span>编辑修正</h3><span class="batch-stage-badge">${approved?'已确认':hasSkill?'待确认':'未开始'}</span></div>
      ${body}
    </section>`;
  }
  function jobCard(job,busy,deferred){
    const correctable=job.phase==='locate'&&['uncertain','error'].includes(job.status);
    const canSkip=job.phase==='locate'&&['pending','ready','uncertain','error'].includes(job.status);
    const canQueue=!busy||busy==='逐张分析待修图';
    const rowButton=(action,label,disabled=false)=>`<button type="button" class="btn" data-batch-job="${esc(job.id)}" data-batch-action="${action}" ${disabled?'disabled':''}>${label}</button>`;
    const messages=[...(job.error?[job.error]:[]),...(job.plan?.issues||[]),...(job.warnings||[])];
    const explanation=messages.length?`<ul class="batch-issues">${messages.map(message=>'<li>'+esc(message)+'</li>').join('')}</ul>`
      :job.plan?.summary?`<p class="small">${esc(job.plan.summary)}</p>`:'';
    return `<article class="batch-job batch-job-card" data-batch-job-card="${esc(job.id)}" data-status="${esc(job.status)}">
      <header><strong>${esc(job.name)}</strong><span class="batch-status">${esc(stateNames[job.status]||job.status)}
        ${deferred.has(job.id)?' · 已排队':''}${job.activeRegion?' · '+esc(job.activeRegion):''}</span></header>
      ${explanation}
      ${job.plan?.regions?.length?`<p class="small">${job.plan.regions.length} 个部位 · ${esc(job.plan.regions.map(region=>region.label).join('、'))}</p>`:''}
      ${job.plan?.absent?.length?`<p class="small">本图无需应用 · ${esc(job.plan.absent.map(item=>item.label).join('、'))}</p>`:''}
      ${correctable?`<label class="batch-field">纠正识别<textarea rows="2" maxlength="1500" data-batch-correction="${esc(job.id)}" placeholder="例如：只修画面右侧清楚可见的肩线">${esc(corrections.get(job.id)||'')}</textarea></label>`:''}
      <div class="tool-row-buttons">
        ${correctable?rowButton('correct',job.status==='error'?'重试定位':'纠正并重识别',!canQueue):''}
        ${canSkip?rowButton('skip','跳过',!canQueue):''}
        ${job.status==='error'&&job.phase==='render'?rowButton('retry','继续修图',!!busy):''}
        ${job.plan&&job.status!=='done'?rowButton('preview','查看选区'):''}
        ${job.png?rowButton('preview','查看成片')+rowButton('save-png','另存 PNG'):''}
        ${job.checkpoint?rowButton('project','打开工程',!!busy):''}
      </div>
    </article>`;
  }
  function runStage(batch,busy,pause,deferred,active){
    if(!batch?.approved){
      return `<section class="batch-stage" data-stage="run" data-state="off">
        <div class="batch-stage-head"><h3><span class="batch-step">3</span>批量执行</h3><span class="batch-stage-badge">未开始</span></div>
        <p class="small batch-comment">确认 Skill 后，可逐张分析待修图并开始批量修图。</p>
      </section>`;
    }
    const {jobs}=batch;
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
      <div class="batch-stage-head"><h3><span class="batch-step">3</span>批量执行</h3><span class="batch-stage-badge">${badge}</span></div>
      <div class="tool-row-buttons">
        ${btn('locate','逐张分析待修图',!!busy||!pending,true)}
        ${btn('render','开始批量修图',!!busy||!ready||!!pending||!!issues,true)}
        ${locating||rendering?btn('pause',pause?'正在暂停':'暂停',pause):''}
      </div>
      <p class="small batch-comment">${locating?(activeJob?`正在分析：${esc(activeJob.name)}（${analyzed} / ${jobs.length}）`:`逐张分析待修图（${analyzed} / ${jobs.length}）`):jobs.length?`${jobs.length} 张 · ${ready} 待修 · ${issues} 待纠正 · ${done} 已输出 · ${skipped} 已跳过`:'待修区还没有图片，上传后即可逐张分析待修图。'}</p>
      <div class="batch-jobs">${jobs.map(job=>jobCard(job,busy,deferred)).join('')}</div>
    </section>`;
  }
  function taskHtml(){
    const {batch,directory,busy,pause,deferred,active}=controller.state();
    return `${directory?`<p class="small batch-location">批次目录：${esc(directory.path||directory.name)}</p>`:''}
      <p class="batch-live small" aria-live="polite">${esc(busy?'正在'+busy+'…':notice)}</p>
      ${error?`<p class="batch-error" role="alert">${esc(error)}</p>`:''}
      ${analyzeStage(batch,busy)}
      ${refineStage(batch,busy)}
      ${runStage(batch,busy,pause,deferred,active)}`;
  }
  function renderPreview(){
    const host=$('#batchPreview');if(!host)return;
    if(!review){host.hidden=true;host.innerHTML='';return}
    host.hidden=false;
    host.innerHTML=`<div class="batch-preview-card">
      <div class="batch-preview-head"><strong>${esc(review.name)}${review.output?' · 成片':' · 选区'}</strong>${btn('close-preview','关闭预览')}</div>
      <img src="${review.src}" alt="${review.output?'成片预览':'原图和已识别的修改轮廓'}">
    </div>`;
  }

  function refresh(){
    const {batch,busy}=controller.state();
    const uncertain=batch?.jobs.filter(job=>job.status==='uncertain').length||0;
    if(uncertain>lastUncertain&&(!inBatch()||$('#modalBackdrop').classList.contains('open')))say('批量修图有图片需要纠正定位');
    lastUncertain=uncertain;
    if(!panel?.isConnected)return;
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
      const button=panel.querySelector(`.batch-col-head [data-batch-action="${action}"]`);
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
      view.addEventListener('wheel',event=>onWheel(event,side),{passive:false});
      view.addEventListener('pointerdown',event=>onPanePointerDown(event,side));
      view.addEventListener('pointermove',onPanePointerMove);
      view.addEventListener('pointerup',onPanePointerUp);
      view.addEventListener('pointercancel',onPanePointerUp);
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
      perform(actionButton.dataset.batchAction,job).catch(caught=>{
        if(caught?.name!=='AbortError')error=caught?.message||String(caught);
        refresh();
      }).finally(()=>{if(actionButton.isConnected)actionButton.disabled=false});
      return;
    }
    const checkerButton=event.target.closest('[data-pane-checker]');
    if(checkerButton){
      const s=compare[checkerButton.dataset.paneChecker];
      if(s){s.checker=!s.checker;renderCompare()}
      return;
    }
    const zoomButton=event.target.closest('[data-cmp-zoom]');
    if(zoomButton){handleZoom(zoomButton.dataset.cmpZoom,zoomButton.dataset.cmpSide||'before');return}
    if(event.target.closest('#batchLinkBtn')){toggleLink();return}
    const changeButton=event.target.closest('[data-pane-change]');
    if(changeButton){if(canUpload())paneFileInput(changeButton.dataset.paneChange)?.click();return}
    const thumbRemove=event.target.closest('[data-thumb-remove]');
    if(thumbRemove){removePending(Number(thumbRemove.dataset.thumbRemove));return}
    const thumbJob=event.target.closest('[data-thumb-job]');
    if(thumbJob){focusJob(thumbJob.dataset.thumbJob);return}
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
      skillDraft.rules[Number(element.dataset.rule)][field]=['lightness','a','b'].includes(field)?Number(element.value):element.value;
    }
  }
  function onChange(event){
    const element=event.target;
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
  async function showPreview(job){
    const token=++reviewToken,id=controller.state().batch?.id;
    const src=await controller.previewJob(job);
    const canvas=AIPhotoBatchEdit.preview(await AIPhotoBatchEdit.loadImage(src),900);
    if(!job.png){
      const ctx=canvas.getContext('2d');
      for(const region of job.plan?.regions||[]){
        ctx.beginPath();
        region.polygon.forEach((point,index)=>ctx[index?'lineTo':'moveTo'](point.x*canvas.width,point.y*canvas.height));
        ctx.closePath();
        ctx.fillStyle='rgba(54,118,222,.18)';ctx.fill();
        ctx.strokeStyle='#73afff';ctx.lineWidth=2;ctx.stroke();
      }
    }
    if(id!==controller.state().batch?.id||token!==reviewToken)return;
    review={name:job.name,src:canvas.toDataURL('image/jpeg',.94),output:!!job.png};
    refresh();
  }

  /* ── 动作 ─────────────────────────────────────────────────────── */
  function resetDraft(){
    if(controller.state().busy)return;
    if(controller.state().batch&&!window.confirm('新建批次将关闭当前批次面板（批次文件仍保留在磁盘，可稍后用“打开批次”继续）。是否继续？'))return;
    controller.reset();
    skillDraft=null;review=null;error='';notice='';selectedJobId=null;
    corrections.clear();jobThumbUrls={};
    clearPending();
    draft.before=null;draft.after=null;draft.imported=null;draft.guidance='';
    resetCompare();
    refresh();
  }
  async function perform(action,job){
    error='';notice='';
    const {batch}=controller.state();
    if(action==='close-preview'){reviewToken++;review=null;refresh();return}
    if(action==='new'){resetDraft();return}
    if(action==='open'){
      if(!window.showDirectoryPicker)throw new Error('请在桌面版或支持本地目录的浏览器打开批次');
      const options={mode:'readwrite',id:'aiphoto-batch'};
      if(typeof folderRoot!=='undefined'&&folderRoot)options.startIn=folderRoot;
      const handle=await showDirectoryPicker(options);
      await controller.open(handle);
      skillDraft=null;review=null;error='';selectedJobId=null;corrections.clear();jobThumbUrls={};
      clearPending();draft.before=null;draft.after=null;draft.imported=null;
      draft.guidance=controller.state().batch?.instructions||'';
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
        clearPending();draft.imported=null;skillDraft=null;review=null;corrections.clear();selectedJobId=null;
        refresh();
        void loadJobThumbs();
        if(imported)return;
        const skill=await controller.learn(draft.guidance);
        skillDraft=structuredClone(skill);
      }else{
        if(batch.approved)throw new Error('此批次的 Skill 已经确认');
        if(!batch.samples)throw new Error('当前批次没有样图，无法重新分析');
        const skill=await controller.learn(draft.guidance||batch.instructions);
        skillDraft=structuredClone(skill);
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
    if(action==='locate')await controller.locateAll();
    if(action==='render')await controller.renderAllJobs();
    if(action==='pause')controller.requestPause();
    if(action==='correct'){
      await controller.correct(job.id,corrections.get(job.id)||'');
      corrections.delete(job.id);
    }
    if(action==='skip')await controller.skip(job.id);
    if(action==='retry')await controller.renderAllJobs(job.id);
    if(action==='preview')await showPreview(job);
    if(action==='save-png'){
      const response=await fetch(await controller.previewJob(job));
      await download(await response.blob(),job.png);
    }
    if(action==='project'){
      await openProjectDirectory(await controller.projectHandle(job));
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
    if(switching)return;
    if(!panel||!panel.isConnected){
      build();
      if(!keyBound){
        keyBound=true;
        document.addEventListener('keydown',event=>{
          if(event.key!=='Escape'||!inBatch()||!review||$('#modalBackdrop').classList.contains('open'))return;
          event.stopImmediatePropagation();
          reviewToken++;review=null;refresh();
        },true);
        window.addEventListener('resize',()=>{if(inBatch())refitCompare()});
      }
    }
    if(!inBatch()&&!await switchWorkspace('batch'))return;
    refresh();
    refitCompare();
    requestAnimationFrame(()=>refitCompare());
  }
  async function close(){
    if(!panel||!inBatch())return;
    if(!await switchWorkspace('edit'))return;
  }
  function toggle(){
    if(inBatch())return close();
    return open();
  }

  globalThis.AIPhotoBatchPanel={open,close,toggle};
}());
