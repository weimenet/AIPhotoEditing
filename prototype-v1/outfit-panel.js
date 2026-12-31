/* 复用批量三栏、工作区切换与工程打开逻辑。 */
(function(){
  'use strict';
  const workspace=AIPhotoWorkspace,api=AIPhotoOutfit,esc=v=>escapeHtml(String(v??''));
  const OUTFIT_KEY='outfit-workspace';
  let host,root,projects=[],pi=0,ji=0,ri=0,hi=-1,view='refs',notice='',loading=false,rememberedKey='';
  const manualSaved=new Set();
  let regrouping=false;
  const queue=api.controller({update:render});
  const labels={pending:'待生成',error:'失败',unconfirmed:'结果待确认',review:'需复核',done:'已完成'};
  const jobLabel=j=>labels[j.status]||j.status;
  const disabled=flag=>flag?'disabled':'';
  const button=(key,title,off=false,primary=false)=>`<button type="button" class="btn ${primary?'primary':''}" data-action="${key}" ${disabled(off)}>${title}</button>`;
  const current=()=>projects[pi];
  const job=()=>current()?.data.jobs[ji];
  const count=p=>p.data.jobs.filter(j=>j.status==='done').length+'/'+p.data.jobs.length;
  const versionOfJob=j=>Number.isInteger(j?.version)&&j.version>0?j.version:(j?.history?.length||0)+1;
  const versionsOf=j=>[
    ...((j?.history||[]).map((entry,index)=>({...entry,index,current:false}))),
    {...j,index:-1,current:true}
  ];
  const status=p=>p.issue||p.error?'异常':p.phase||(!api.ready(p)?'待标注':p.data.jobs.some(j=>j.status==='error')?'有失败':p.data.jobs.some(j=>j.status==='unconfirmed')?'结果待确认':p.data.jobs.some(j=>j.status==='review')?'需复核':count(p)+' 已完成');
  const cache=new Map(),large=new Map();
  const visible=new IntersectionObserver(entries=>{
    for(const {target,isIntersecting} of entries)if(isIntersecting){
      visible.unobserve(target);
      if(target.isConnected)target.loadThumb();
    }
  },{rootMargin:'150px'});
  let viewer,activePair='',collapsed=false;
  const savedViews=new Map();
  function source(dir,path,small=false){
    const key=JSON.stringify([pi,dir.name,path]),pool=small?cache:large;
    if(!pool.has(key)){
      if(pool.size>=(small?120:4))pool.delete(pool.keys().next().value);
      const request=AIPhotoBatchWorkbench.loadAsset(dir,path).then(async src=>small?
        AIPhotoBatchEdit.preview(await AIPhotoBatchEdit.loadImage(src),144).toDataURL('image/jpeg',.85):src);
      pool.set(key,request);
      request.catch(()=>{if(pool.get(key)===request)pool.delete(key)});
    }
    return pool.get(key);
  }
  function thumbnail(img,dir,name){
    img.loadThumb=async()=>{
      try{
        const src=await source(dir,name,true);
        if(img.isConnected)img.src=src;
      }catch(e){img.alt='无法预览';img.title=e.message}
    };
    visible.observe(img);
  }

  function preview(){
    const p=current(),j=job(),r=p?.data.refs[ri];
    if(hi>=0&&!(j?.history?.[hi]?.result))hi=-1;
    const rv=hi>=0?j.history[hi]:j;
    const modes={
      refs:['A 参考图',r?.name,p?.a,r?.name],
      result:['审查图',rv?.resultId,p?.store,rv?.result],
      candidate:['未通过检查',j?.name,p?.store,j?.candidate?.path]
    };
    const key=modes[view]?.[3]?view:'refs',[title,name,dir,path]=modes[key];
    const actions=host.querySelector('.outfit-views');
    actions.hidden=!j;
    actions.innerHTML=Object.entries(modes).filter(([k,m])=>k!=='candidate'||m[3])
      .map(([k,m])=>button(k,m[0],!m[3])).join('');
    for(const b of actions.children){
      const selected=b.dataset.action===key;
      b.classList.toggle('selected',selected);
      b.setAttribute('aria-pressed',String(selected));
    }
    const id=JSON.stringify([pi,ji,key,j?.name||'',path]);
    if(id===activePair)return;
    if(activePair){
      if(savedViews.size>=100)savedViews.delete(savedViews.keys().next().value);
      savedViews.set(activePair,viewer.snapshot());
    }
    activePair=id;
    const empty=p?.issue||'请在左侧选择作业文件夹';
    viewer.showPair({
      before:{title:'B 底图',name:j?.name,empty,
        load:j?.name?()=>source(p.b,j.name):null},
      after:{title,name,empty:'参考图与成片预览',
        load:path?()=>source(dir,path):null}
    },savedViews.get(id)??(viewer.compare.stack.w?{stack:{}}:undefined));
  }
  function historyHtml(j,disabled){
    const versions=versionsOf(j);
    if(versions.length<2)return '';
    return `<details class="batch-history"><summary>生成历史（${versions.length}）</summary>
      ${versions.slice().reverse().map(version=>{
        const index=version.index,no=version.current?versionOfJob(j):(Number.isInteger(version.version)?version.version:index+1);
        return `<div class="tool-row-buttons"><span>V${esc(no)}${version.current?' · 当前':''}${version.imageSize?' · '+esc(version.imageSize):''}${version.output?' · '+esc(version.output):''}</span>
          <button type="button" class="btn" data-history-preview="${index}">查看</button>
          ${version.current?'':`<button type="button" class="btn" data-action="rollback" data-history="${index}" ${disabled?'disabled':''}>回退到此版本</button>`}
        </div>`;
      }).join('')}
    </details>`;
  }
  function render(){
    if(!host)return;
    const p=current(),j=job(),data=p?.data,off=loading||queue.busy;
    const jobOff=loading||queue.isWorking(p,j);
    const left=host.querySelector('.batch-pending-body'),right=host.querySelector('.batch-task-body');
    visible.disconnect();
    const y=left.scrollTop,z=right.scrollTop;
    workspace.setTitle(host,p?.path||'未选择作业文件夹');
    host.querySelector('.workbench-options [data-action="choose"]').disabled=off;
    host.querySelector('.workbench-options [data-action="save"]').disabled=off||!p||!!p.issue;
    host.querySelector('.workbench-options [data-action="load"]').disabled=off;
    host.querySelector('#outfitCount').textContent=projects.length+' 个项目';
    const jobs=`${j?'<strong class="small">B · 底图 '+count(p)+'</strong>':''}
      ${(data?.jobs||[]).map((x,i)=>`<button class="batch-thumb ${i===ji?'active':''}" data-job="${i}" data-status="${esc(x.status)}">
        <img alt=""><span class="batch-thumb-body"><span class="batch-thumb-name">${esc(x.name)}</span>
        <span class="batch-thumb-status">${esc(jobLabel(x))}</span></span></button>`).join('')}`;
    left.innerHTML=`<button class="batch-drop" data-action="choose" ${disabled(off)}><span class="batch-drop-plus">＋</span>
      ${loading?'正在识别目录…':'拖入或选择作业文件夹'}<small>支持父目录或单个 A / B 项目</small></button>
      ${notice?'<div class="batch-error">'+esc(notice)+'</div>':''}
      ${projects.map((x,i)=>`<button class="batch-thumb ${i===pi?'active':''}" data-project="${i}" aria-expanded="${i===pi&&!collapsed}" title="${esc(x.path)}">
        <span class="batch-thumb-body"><span class="batch-thumb-name">${esc(x.path)}</span>
        <span class="batch-thumb-status">${esc(status(x))}</span></span></button>${i===pi&&!collapsed?jobs:''}`).join('')}`;
    left.querySelectorAll('[data-job] img').forEach((img,i)=>thumbnail(img,p.b,data.jobs[i].name));
    const uses=data&&api.purposes(data.refs);
    right.innerHTML=!p?`<section class="batch-stage"><h3>导入换装项目</h3>
      <span class="small">A 放参考图，可用「全身搭配.txt」标注整组。B 放底图。每套参考应用到该项目的全部底图，工程保存到项目文件夹，生成完成后自动以 AI-&lt;底图文件名&gt;.jpg 输出到 C，重新生成与单图保存的新版本另存不覆盖旧成片。</span></section>`:
      p.issue?`<div class="batch-error">${esc(p.issue)}</div>`:`
      <section class="batch-stage" data-state="on">${workspace.stageHead(1,'A · 参考用途')}
        <span class="small">${data.groupUse?'整组参考「'+esc(data.groupUse)+'」。单张可改，清空后恢复整组用途。':'未标注图片可补充单品或整套穿搭的细节。也可在 A 放入「全身搭配.txt」标注整组。'}</span>
        ${data.refs.map((r,i)=>`<div class="outfit-refs">
          <button class="batch-thumb ${ri===i?'active':''}" data-ref="${i}" title="预览"><img alt=""></button>
          <label class="batch-field"><span class="batch-thumb-name" title="${esc(r.name)}">${esc(r.name)}</span>
          <input data-use="${i}" value="${esc(r.use)}" placeholder="${esc(uses[i]||'请填写用途')}" ${disabled(off)}></label></div>`).join('')}
        <span id="outfitHint" class="batch-error"></span>
        ${button('learn',data.analysis?'重新分析参考组':'分析参考组',off||!api.ready(p))}
      </section>
      <section class="batch-stage">${workspace.stageHead(2,'穿搭与上身比例')}
        ${data.warning?'<span class="batch-error">'+esc(data.warning)+'</span>':''}
        <label class="batch-field">分析结果<textarea data-text="analysis" rows="6" placeholder="开始后自动分析，也可以先分析再修改" ${disabled(off||!data.analysis)}>${esc(data.analysis)}</textarea></label>
        <label class="batch-field">补充提示词<textarea data-text="note" rows="3" placeholder="例如，保留底图腰带和包包" ${disabled(off)}>${esc(data.note)}</textarea></label>
      </section>
      <section class="batch-stage">${workspace.stageHead(3,'生成与输出')}<strong>${esc(j?.name)}</strong>
        <span class="small">${j?.version?'V'+esc(versionOfJob(j))+' · ':''}${esc(p.phase||labels[j?.status]||j?.status)}${j?.output?' · '+esc(j.output):''}</span>
        <span class="batch-error">${esc([p.error,j?.error,...(j?.warnings||[])].filter(Boolean).join(' · '))}</span>
        ${j?.status==='unconfirmed'?'<span class="small">已停止等待，服务端结果尚未确认。点击「继续查询此图」会沿用保存的任务 ID，不会重新生成。</span>':''}
        <div class="tool-row-buttons outfit-sizes" role="group" aria-label="生成档位"><span class="small">生成档位 · ${p.data.imageSize?'整图生成':'回贴原图'}</span>
          ${api.imageSizes.map(size=>`<button type="button" class="btn ${p.data.imageSize===size?'selected':''}" data-action="size" data-size="${size}" aria-pressed="${p.data.imageSize===size}" title="${p.data.imageSize===size?'再次点击取消档位':'选择 '+size+' 整图生成'}" ${disabled(off||!api.ready(p))}>${size}</button>`).join('')}
        </div>
        ${historyHtml(j,jobOff||!api.ready(p))}
        ${j?.resultId?button('open','单图修改',jobOff||!api.ready(p)):''}
        ${button('single',j?.result||j?.output?'重新生成此图':j?.status==='unconfirmed'?'继续查询此图':j?.error?'重试此图':'仅生成此图',jobOff||!api.ready(p))}
        ${button('regroup','批量重新生成该组',loading||!api.ready(p)||!p.data.jobs.length)}
      </section>`;
    right.querySelectorAll('[data-ref] img').forEach((img,i)=>thumbnail(img,p.a,data.refs[i].name));
    host.querySelector('.workspace-task-actions').innerHTML=(queue.busy?
      button('pause',queue.paused?'继续队列':'暂停队列',false,queue.paused):
      button('run',queue.paused?'继续就绪项目':'运行全部就绪项目',loading,true))+
      button('queue','生图队列')+button('tasks','生成记录');
    left.scrollTop=y;right.scrollTop=z;
    sync();preview();remember();
  }
  function sync(){
    const p=current(),usable=projects.filter(x=>api.ready(x)&&x.data.jobs.some(j=>j.status!=='done'&&j.status!=='review'));
    const run=host.querySelector('[data-action="run"]');
    if(run)run.disabled=loading||!usable.length;
    const active=projects.find(x=>x.phase||x.data.jobs.some(y=>!labels[y.status]));
    host.querySelector('#outfitProgress').textContent=queue.busy&&active?
      (active.phase||active.data.jobs.find(y=>!labels[y.status])?.status)+' · '+count(active):projects.length?usable.length+' 个项目待运行':'';
    if(!p||p.issue)return;
    const uses=api.purposes(p.data.refs);
    host.querySelectorAll('[data-use]').forEach((input,i)=>input.placeholder=uses[i]||'请填写用途');
    host.querySelector('#outfitHint').textContent=api.ready(p)?'':'请为未明确用途的图片填写标注';
    for(const key of ['learn','single','open','regroup']){
      const el=host.querySelector('[data-action="'+key+'"]');
      if(!el)continue;
      el.disabled=loading||!api.ready(p)||
        (key==='learn'?queue.busy:key==='regroup'?false:queue.isWorking(p,job()))||
        (key==='regroup'&&!p.data.jobs.length);
    }
    host.querySelectorAll('[data-action="size"]').forEach(el=>el.disabled=loading||!api.ready(p));
    host.querySelector('[data-project="'+pi+'"] .batch-thumb-status').textContent=status(p);
  }
  async function ensureProjectRoot(){
    if(typeof writableProjectRoot==='function'){
      const dir=await writableProjectRoot(true);
      if(dir)return dir;
    }
    throw Error('请先在设置中选择项目文件夹');
  }
  function remember(saveMode){
    const p=current(),j=job();
    if(!p||loading||queue.busy||typeof projectStore!=='function')return;
    if(saveMode==='manual')manualSaved.add(p.data.id);
    const desktop=!!window.AIPhotoDesktop;
    const key=[p.path,p.data.id,j?.key||'',p.store?.name||''].join('|');
    if(key===rememberedKey&&!saveMode)return;
    rememberedKey=key;
    const record={id:OUTFIT_KEY,projectId:p.data.id,jobKey:j?.key||null,jobName:j?.name||null,path:p.path,
      label:(p.store?.name||'换装工程')+' · '+p.path,savedAt:new Date().toISOString(),
      workPath:desktop?root?.path||null:null,workHandle:desktop?null:root,saveMode:saveMode||(manualSaved.has(p.data.id)?'manual':'auto')};
    projectStore('readwrite',store=>store.put(record)).catch(()=>{rememberedKey=''});
  }
  async function load(handle,options={}){
    if(loading||queue.busy)return;
    loading=true;notice='';render();
    try{
      if(handle?.kind!=='directory')throw Error('请拖入一个文件夹');
      const storeRoot=await ensureProjectRoot();
      const found=await api.scan(handle,{storeRoot});
      root=handle;projects=found;pi=ji=ri=0;collapsed=false;view='refs';cache.clear();large.clear();savedViews.clear();activePair='';rememberedKey='';
      if(options.projectId){
        const index=projects.findIndex(x=>x.data.id===options.projectId);
        if(index>=0){
          pi=index;
          const jobs=projects[index].data.jobs;
          const jobIndex=options.jobKey?jobs.findIndex(x=>x.key===options.jobKey):jobs.findIndex(x=>x.name===options.jobName);
          if(jobIndex>=0){ji=jobIndex;const hit=jobs[jobIndex];if(hit.output||hit.result)view='result'}
        }
      }
      hi=-1;
    }finally{loading=false;render()}
  }
  // 不用 window.confirm：浏览器可能屏蔽原生对话框并静默返回 false，导致按钮点了没反应。
  function confirmRegroup(count,size,busy=false){
    return new Promise(resolve=>{
      openModal(`<h2>批量重新生成该组图片</h2><p>${size?
        `将按 ${esc(size)} 档位整图生成该组全部 ${count} 张底图，旧版本保留在生成历史中，新成片另存到 C。是否继续？`:
        `将回贴到原图重新生成该组全部 ${count} 张底图，保持原图尺寸，旧版本保留在生成历史中，新成片另存到 C。是否继续？`}</p>`+
        (busy?'<p class="small">当前仍有任务在进行：未开始的底图将立即插队加入生图队列，正在生成的底图完成本轮后自动重生成。</p>':'')+
        (size?`<div class="modal-row"><label for="regroupPrompt">整图重绘提示词（可选，留空按原换装规则整图生成）</label><textarea id="regroupPrompt" placeholder="填写后按提示词整图重绘该组全部底图"></textarea></div>`:'')+
        `<div class="modal-actions"><button type="button" class="btn" id="cancelRegroupBtn">取消</button>`+
        `<button type="button" class="btn primary" id="confirmRegroupBtn">开始重新生成</button></div>`);
      $('#cancelRegroupBtn').onclick=()=>{closeModal();resolve({ok:false})};
      $('#confirmRegroupBtn').onclick=()=>{closeModal();resolve({ok:true,prompt:size?($('#regroupPrompt')?.value||''):''})};
    });
  }
  function confirmRollback(no){
    return new Promise(resolve=>{
      openModal(`<h2>回退到旧版本 V${esc(no)}</h2><p>将旧版本的成片与工程另存为当前版本并输出到 C，是否继续？</p>`+
        `<div class="modal-actions"><button type="button" class="btn" id="cancelRollbackBtn">取消</button>`+
        `<button type="button" class="btn primary" id="confirmRollbackBtn">回退到此版本</button></div>`);
      $('#cancelRollbackBtn').onclick=()=>{closeModal();resolve(false)};
      $('#confirmRollbackBtn').onclick=()=>{closeModal();resolve(true)};
    });
  }
  const queueStatusText={running:'生成中',queued:'排队中',done:'已完成',failed:'失败',removed:'已移除',cancelled:'已取消'};
  const queueTime=(value,now)=>value?new Date(value).toLocaleTimeString('zh-CN',{hour12:false}):'—';
  const queueElapsed=(started,now)=>started?Math.max(0,Math.floor((now-started)/1000))+'s':'—';
  function openQueueManager(){
    openModal('<h2>生图队列</h2><div id="queueManagerBody" class="queue-manager"></div>'+
      '<div class="modal-actions"><button type="button" class="btn" data-close>关闭</button></div>');
    const body=$('#queueManagerBody');
    const renderQueue=()=>{
      if(!body||!body.isConnected)return;
      const s=queue.queueSnapshot(),now=s.now||Date.now();
      const remaining=Math.max(0,Math.ceil((s.nextTick-now)/1000));
      const next=!s.paused&&s.waiting&&!s.burstPending&&s.cap<s.maxActive?
        ' · 下个扩容 '+Math.floor(remaining/60)+':'+String(remaining%60).padStart(2,'0'):'';
      const row=(item,index)=>{
        const meta=item.meta||{},status=queueStatusText[item.status]||item.status;
        const detail=[meta.jobName?meta.jobName:'',meta.stage||'',item.priority?'插队':'',
          '提交 '+queueTime(item.submittedAt,now),
          item.startedAt?'开始 '+queueTime(item.startedAt,now)+' · 已用时 '+queueElapsed(item.startedAt,now):'等待中',
          item.finishedAt?'结束 '+queueTime(item.finishedAt,now):'',item.error||''].filter(Boolean).join(' · ');
        return `<div class="queue-row"><span class="queue-chip" data-status="${esc(item.status)}">${esc(status)}</span>
          <div class="queue-row-main"><div class="queue-row-name">#${item.id} ${esc(item.label||'生成任务')}</div>
          <div class="queue-row-meta">${esc(detail)}</div></div>
          ${item.status==='queued'?`<button type="button" class="btn" data-queue-remove="${item.id}">移除</button>`:''}</div>`;
      };
      body.innerHTML=`<div class="queue-summary"><span>进行中 ${s.active}/${s.maxActive} · 排队 ${s.waiting}${next}</span>
        ${s.paused?'<span class="queue-chip" data-status="queued">已暂停</span>':''}
        <span class="queue-toolbar">${button('queueToggle',s.paused?'继续队列':'暂停队列',!s.enabled,!!s.paused)}</span></div>
        <section class="queue-section"><h3>当前队列（${s.queue.length}）</h3>
          <div class="queue-list">${s.queue.length?s.queue.map(row).join(''):'<div class="queue-empty">当前没有进行中或排队中的生图任务</div>'}</div></section>
        <section class="queue-section"><h3>最近记录（${s.history.length}）</h3>
          <div class="queue-list">${s.history.length?s.history.slice(0,30).map(row).join(''):'<div class="queue-empty">暂无已完成或已移除的记录</div>'}</div></section>`;
    };
    $('#modal').onclick=e=>{
      const remove=e.target.closest('[data-queue-remove]');
      if(remove){
        const id=Number(remove.dataset.queueRemove);
        const item=queue.queueSnapshot().queue.find(x=>x.id===id);
        if(queue.removeQueued(id)){
          toast('已从队列移除：'+(item?.label||'#'+id));
          render();renderQueue();
        }else toast('该任务已开始生成，无法移除');
        return;
      }
      if(e.target.closest('[data-action="queueToggle"]')){
        if(queue.paused)queue.resume();else queue.pause();
        render();renderQueue();
      }
    };
    renderQueue();
    const off=AIPhotoBatchEdit.schedulerSubscribe(renderQueue);
    const timer=setInterval(renderQueue,1000);
    modalCleanup=()=>{off();clearInterval(timer)};
  }
  async function action(key,data){
    const p=current(),j=job();
    if(key==='choose')return load(await window.showDirectoryPicker({mode:'readwrite'}));
    if(key==='load'){
      if(queue.busy||loading)return;
      if(!window.showDirectoryPicker)throw Error('请使用支持本地项目文件夹的 Edge 或 Chrome');
      await load(await window.showDirectoryPicker({mode:'readwrite',id:'aiphotos-outfit'}));
      toast('已加载 '+projects.length+' 个换装工程');
      return;
    }
    if(key==='save'){
      if(queue.busy||loading||!p||p.issue)return;
      await ensureProjectRoot();
      await queue.save(p);p.dirty=false;rememberedKey='';remember('manual');
      toast('工程已保存到项目文件夹');render();return;
    }
    if(key==='pause')return queue.paused?queue.resume():queue.pause();
    if(key==='queue')return openQueueManager();
    if(key==='tasks')return openGenerationTasks();
    if(key==='rollback'){
      if(loading||queue.busy||!j||queue.isWorking(p,j))throw Error('正在生成，完成后再回退');
      const index=Number(data?.history);
      if(!Number.isInteger(index)||index<0||!(j.history||[])[index])throw Error('请选择要回退的生成版本');
      const no=Number.isInteger(j.history[index].version)?j.history[index].version:index+1;
      if(!await confirmRollback(no))return;
      notice='';manualSaved.delete(p.data.id);rememberedKey='';
      if(root.requestPermission&&await root.requestPermission({mode:'readwrite'})!=='granted')throw Error('需允许写入作业文件夹的 C 目录，可点击作业区重新选择目录');
      await queue.rollback(p,j,index);
      hi=-1;view='result';cache.clear();large.clear();savedViews.clear();activePair='';
      toast('已回退到旧版本并另存为当前版本，输出到 C/'+(job()?.output||''));
      render();return;
    }
    if(key==='open'&&j?.resultId&&p?.store){
      if(loading||queue.isWorking(p,j))return;
      const dir=await (await p.store.getDirectoryHandle('工程')).getDirectoryHandle(j.resultId);
      const link={batchId:p.data.id,store:p.store.name,resultId:j.resultId,jobKey:j.key,jobName:j.name,workPath:root?.path||null};
      if(await workspace.switchWorkspace('edit'))return openProjectDirectory(dir,{outfit:link});
      return;
    }
    if(key==='size'){
      if(loading)throw Error('正在加载作业文件夹，请稍候');
      if(queue.busy){toast('正在生成，请等待当前任务完成后再修改生成档位');throw Error('正在生成，请等待当前任务完成后再修改生成档位')}
      if(!p||p.issue)throw Error('请先加载有效的换装工程');
      if(!api.ready(p))throw Error('请先完成参考图用途标注');
      await queue.setSize(p,p.data.imageSize===data?.size?'':data?.size);return;
    }
    if(key==='regroup'){
      if(loading)throw Error('正在加载作业文件夹，请稍候');
      if(queue.busy&&queue.paused){toast('当前已暂停，请先点击「继续就绪项目」再批量重新生成该组');throw Error('当前已暂停，请先继续运行再批量重新生成该组')}
      if(!p||p.issue)throw Error('请先加载有效的换装工程');
      if(!api.ready(p))throw Error('请先完成参考图用途标注');
      if(!p.data.jobs.length)throw Error('当前项目没有底图');
      if(queue.busy&&!p.data.analysis.trim()){toast('请先分析参考图');throw Error('请先分析参考图，再批量重新生成该组')}
      if(regrouping)return;
      regrouping=true;
      try{
        const confirmed=await confirmRegroup(p.data.jobs.length,p.data.imageSize,queue.busy);
        if(!confirmed.ok)return;
        await ensureProjectRoot();
        if(root.requestPermission&&await root.requestPermission({mode:'readwrite'})!=='granted')throw Error('需允许写入作业文件夹的 C 目录，可点击作业区重新选择目录');
        notice='';manualSaved.delete(p.data.id);rememberedKey='';
        queue.run([p],{only:null,redoAll:true,priority:true,redrawPrompt:confirmed.prompt}).catch(fail);
        toast('已将 '+p.data.jobs.length+' 张底图加入生图队列');
        hi=-1;view=job()?.output||job()?.result?'result':job()?.candidate?'candidate':'refs';render();
      }finally{regrouping=false}
      return;
    }
    if(key==='single'){
      if(loading||!p||!j||!api.ready(p)||queue.isWorking(p,j))return;
      await ensureProjectRoot();
      if(root.requestPermission&&await root.requestPermission({mode:'readwrite'})!=='granted')throw Error('需允许写入作业文件夹的 C 目录，可点击作业区重新选择目录');
      notice='';manualSaved.delete(p.data.id);rememberedKey='';
      await queue.run([p],{only:j,redo:!!(j.output||j.result||j.resultId),priority:true});
      hi=-1;
      view=job()?.result||job()?.output?'result':job()?.candidate?'candidate':'refs';render();return;
    }
    if(['learn','run'].includes(key)){
      if(queue.busy||loading)return;
      await ensureProjectRoot();
      if(root.requestPermission&&await root.requestPermission({mode:'readwrite'})!=='granted')throw Error('需允许写入作业文件夹的 C 目录，可点击作业区重新选择目录');
      notice='';manualSaved.delete(p.data.id);rememberedKey='';
      await queue.run(key==='run'?projects:[p],{only:null,analysisOnly:key==='learn',redo:false});
      hi=-1;
      view=job()?.result||job()?.output?'result':job()?.candidate?'candidate':'refs';render();
    }else{view=key;if(key==='result')hi=-1;preview()}
  }
  function fail(e){if(e.name!=='AbortError'){notice=e.message;render()}}
  function mount(){
    host=$('#outfitWorkspace');
    workspace.mount(host,{id:'outfitPanel',leftTitle:'作业区',rightTitle:'换装任务',
      actions:button('choose','选择作业文件夹')+button('save','保存工程')+button('load','加载工程'),
      leftTools:'<span class="batch-col-meta" id="outfitCount"></span><span class="batch-col-meta" id="batchScheduleMeta"></span>',
      rightTools:'<span class="batch-col-meta" id="outfitProgress"></span>'});
    AIPhotoBatchEdit.mountSchedulerStatus(host.querySelector('#batchScheduleMeta'));
    const stage=host.querySelector('.batch-compare');
    stage.innerHTML=workspace.pairHtml('outfit');
    const views=host.querySelector('.workspace-actions');
    views.classList.add('outfit-views');
    views.setAttribute('role','group');
    views.setAttribute('aria-label','选择对比对象');
    viewer=workspace.createPair(stage.firstElementChild);
    document.addEventListener('keydown',event=>{
      if(generationWorkspace()!=='outfit'||$('#modalBackdrop').classList.contains('open'))return;
      if(event.key==='Escape'&&viewer.compare.stack.w){event.stopImmediatePropagation();viewer.closeSampleStack()}
    },true);
    host.addEventListener('click',e=>{
      const b=e.target.closest('button');
      if(!b||b.disabled)return;
      const d=b.dataset;
      if(d.action)return action(d.action,d).catch(fail);
      if(d.project!=null){
        if(pi===+d.project)collapsed=!collapsed;
        else{pi=+d.project;ji=ri=0;hi=-1;view='refs';collapsed=false}
      }
      else if(d.job!=null){ji=+d.job;hi=-1;view=job()?.output||job()?.result?'result':job()?.candidate?'candidate':'refs'}
      else if(d.historyPreview!=null){
        const index=Number(d.historyPreview);
        if(index>=0&&(job()?.history||[])[index]?.result){hi=index;view='result'}
        else hi=-1;
        activePair='';
      }
      else if(d.ref!=null){ri=+d.ref;view='refs'}
      else return;
      render();
    });
    host.addEventListener('input',e=>{
      const {use,text}=e.target.dataset,p=current();
      if(use!=null){
        const ref=p.data.refs[+use],value=e.target.value;
        ref.manual=!p.data.groupUse||!!value.trim();
        ref.use=ref.manual?value:p.data.groupUse;
        api.invalidate(p);
        const field=host.querySelector('[data-text="analysis"]');field.value='';field.disabled=true;
      }else if(text){p.data[text]=e.target.value;api.invalidate(p,false)}
      else return;
      p.dirty=true;
      if(job()?.status!=='done'){
        host.querySelector('[data-action="open"]')?.remove();
        host.querySelector('[data-action="approve"]')?.remove();
        host.querySelector('[data-action="single"]').textContent='仅生成此图';
      }
      host.querySelector('[data-action="learn"]').textContent=p.data.analysis?'重新分析参考组':'分析参考组';
      host.querySelectorAll('[data-job]').forEach(b=>{
        const j=p.data.jobs[+b.dataset.job];
        b.dataset.status=j.status;b.querySelector('.batch-thumb-status').textContent=jobLabel(j);
      });
      sync();
    });
    host.addEventListener('change',e=>{
      if(!e.target.matches('[data-use],[data-text]'))return;
      const index=e.target.dataset.use;
      if(index!=null){e.target.value=current().data.refs[index].use;current().dirty=true}
      sync();preview();
    });
    host.ondragover=e=>{e.preventDefault();host.querySelector('.batch-drop').classList.add('drag-over')};
    host.ondragleave=e=>{if(!host.contains(e.relatedTarget))host.querySelector('.batch-drop').classList.remove('drag-over')};
    host.ondrop=async e=>{
      e.preventDefault();e.stopPropagation();host.querySelector('.batch-drop').classList.remove('drag-over');
      if(loading||queue.busy)return;
      try{
        const item=e.dataTransfer.items[0];
        if(!item?.getAsFileSystemHandle)throw Error('当前环境不支持目录拖放，请点击选择文件夹');
        await load(await item.getAsFileSystemHandle());
      }catch(error){fail(error)}
    };
    render();
  }
  async function reopen(record){
    let handle=record.workHandle||null;
    if(!handle&&record.workPath&&window.AIPhotoDesktop)handle=window.AIPhotoDesktop.dirHandle(record.workPath);
    if(!handle)throw Error('找不到上次作业文件夹，请重新选择作业文件夹并加载工程');
    await ensureProjectRoot();
    if(handle.requestPermission&&await handle.requestPermission({mode:'readwrite'})!=='granted')
      throw Error('需要作业文件夹读写权限');
    await load(handle,{projectId:record.projectId,jobKey:record.jobKey,jobName:record.jobName});
    if(record.projectId&&!projects.some(x=>x.data.id===record.projectId))
      throw Error('上次的换装工程不在所选作业文件夹中');
    await workspace.switchWorkspace('outfit');
    viewer.refitCompare();
  }
  async function open(){
    if(!host)mount();
    await workspace.switchWorkspace('outfit');
    viewer.refitCompare();
  }
  const resumableBackground=item=>item?.status!=='review'&&item?.status!=='done'&&
    (item?.autoResume===true||(item?.remote?.background===true&&!!item.remote.id));
  async function allowHandle(handle,mode='readwrite'){
    if(!handle)return false;
    try{
      if(!handle.queryPermission&&!handle.requestPermission)return true;
      let permission=handle.queryPermission?await handle.queryPermission({mode}):'prompt';
      if(permission!=='granted'&&handle.requestPermission){
        try{permission=await handle.requestPermission({mode})}catch(error){return false}
      }
      return permission==='granted';
    }catch(error){return false}
  }
  // 刷新后由常驻本机服务继续生成；页面重开时只接续已交给后台且尚在流程中的任务。
  async function resumePending(record){
    if(!record?.projectId||typeof folderRoot==='undefined'||!folderRoot)return false;
    let handle=record.workHandle||null;
    if(!handle&&record.workPath&&window.AIPhotoDesktop)handle=window.AIPhotoDesktop.dirHandle(record.workPath);
    if(!handle||!await allowHandle(folderRoot)||!await allowHandle(handle))return false;
    let found;
    try{found=await api.scan(handle,{storeRoot:folderRoot})}catch(error){return false}
    const pending=found.flatMap(p=>p.data.jobs.filter(resumableBackground).map(j=>({p,j})));
    if(!pending.length)return false;
    const target=pending.find(item=>item.p.data.id===record.projectId&&item.j.key===record.jobKey)||
      pending.find(item=>item.p.data.id===record.projectId)||pending[0];
    await load(handle,{projectId:target.p.data.id,jobKey:target.j.key,jobName:target.j.name});
    if(!host)mount();
    await workspace.switchWorkspace('outfit');
    viewer.refitCompare();
    const tasks=projects.flatMap(p=>p.data.jobs.filter(resumableBackground).map(j=>({p,j})));
    if(!tasks.length)return false;
    toast('正在接续后台生图任务…');
    tasks.forEach(({p,j})=>{queue.run([p],{only:j}).catch(()=>{})});
    return true;
  }
  function reviewRefreshed(info){
    if(!info)return;
    const p=projects.find(x=>x.data.id===info.batchId&&(!info.storeName||x.store?.name===info.storeName));
    if(!p)return;
    const j=p.data.jobs.find(x=>x.resultId===info.resultId||x.key===info.jobKey);
    if(!j)return;
    Object.assign(j,{status:info.status,output:info.output??null,approved:!!info.approved,error:'',
      warnings:info.warnings||[],result:info.result,resultId:info.resultId});
    if(Number.isFinite(info.version))j.version=info.version;
    if(info.finishedAt)j.finishedAt=info.finishedAt;
    if(Array.isArray(info.history))j.history=info.history;
    if(Number.isFinite(info.revision))p.data.revision=info.revision;
    cache.clear();large.clear();savedViews.clear();activePair='';
    if(host)render();
  }
  function workspaceRoot(batchId){
    return root&&projects.some(x=>x.data.id===batchId)?root:null;
  }
  async function saveAll(){
    if(loading||!projects.length)return 0;
    if(typeof writableProjectRoot==='function')await ensureProjectRoot();
    let saved=0,firstError=null;
    for(const p of projects){
      if(!p||p.issue)continue;
      const active=p===current()&&generationWorkspace()==='outfit';
      if(!p.dirty&&!active)continue;
      try{await queue.save(p);p.dirty=false;manualSaved.add(p.data.id);saved++}catch(error){if(!firstError)firstError=error}
    }
    if(saved&&current()){rememberedKey='';remember('manual')}
    if(firstError)throw firstError;
    return saved
  }
  function offerRestore(record){
    if(!record||!record.projectId||$('#modalBackdrop').classList.contains('open'))return;
    if(!record.workHandle&&!(record.workPath&&window.AIPhotoDesktop))return;
    const label=record.label||record.project||'换装工程';
    const saved=record.savedAt&&typeof projectSavedTime==='function'?projectSavedTime(record.savedAt):'';
    openModal(`<h2>恢复上次换装工程</h2><p>${esc(label)}</p>`+(saved?`<p class="small">${esc(saved)}</p>`:'')+
      `<div class="modal-actions"><button class="btn" data-close>暂不恢复</button><button class="btn primary" id="restoreOutfit">恢复换装工程</button></div>`);
    $('#restoreOutfit').onclick=async()=>{
      const button=$('#restoreOutfit');button.disabled=true;
      try{
        closeModal();
        if(!host)mount();
        await reopen(record);
        toast('已恢复上次换装工程');
      }catch(error){toast('恢复失败：'+error.message)}
    };
  }
  globalThis.AIPhotoOutfitPanel={open,load,offerRestore,resumePending,reviewRefreshed,saveAll,workspaceRoot};
}());
