/* 单图工作区提供缩放栏与对比图标，批量工作区共用三栏、双画布和叠合视图。 */
(function(){
  'use strict';
  const SIDES=['before','after'];
  // 单图与双图都以视口中心为原点，保持指针下的像素不动。
  function anchoredPan(view,ratio,x,y){
    return {panX:x-(x-(view.panX||0))*ratio,panY:y-(y-(view.panY||0))*ratio};
  }
  function wheelScale(event,current,height){
    const unit=event.deltaMode===1?18:event.deltaMode===2?height:1;
    return current*Math.exp(-clamp(event.deltaY*unit,-240,240)*.0015);
  }
  let switching=false;
  async function switchWorkspace(mode){
    if(switching)return false;
    if(generationWorkspace()===mode)return true;
    switching=true;
    try{
      if(generationWorkspace()==='edit')await globalThis.AIPhotoFlushSave?.();
      const app=$('#app');
      app.dataset.workspace=mode;
      const left=mode==='edit'?$('.sidebar'):$('#'+mode+'Workspace .batch-pending');
      left.append($('#appFooter'));
      const canvas=mode==='edit'?$('.main'):$('#'+mode+'Workspace .batch-compare');
      canvas.append($('.canvas-generation-status'));
      renderGenerationStatus();
      if(mode==='edit')fitStage();
      return true;
    }finally{switching=false}
  }

  function mount(host,{id,actions,context='',leftTitle,leftTools='',pending='',rightTitle,rightTools='',taskId=''}){
    host.innerHTML=`<div class="batch-shell" id="${id}">
      <div class="workbench-options">
        <div class="toolbar-group project-actions workbench-button-row">${actions}</div>
        <span class="document-name"></span>
        <div class="toolbar-group workspace-actions workbench-button-row">${context}</div>
      </div>
      <aside class="batch-col batch-pending">
        <header class="batch-col-head"><h2>${leftTitle}</h2>${leftTools}</header>
        <div class="batch-pending-body">${pending}</div>
      </aside>
      <section class="batch-col batch-compare" aria-label="图片对比"></section>
      <aside class="batch-col batch-tasks">
        <header class="batch-col-head"><h2>${rightTitle}</h2>${rightTools}</header>
        <div class="batch-task-body" ${taskId?'id="'+taskId+'"':''}></div>
        <footer class="workspace-task-actions"></footer>
      </aside>
    </div>`;
    return host.firstElementChild;
  }

  function setTitle(panel,name,path){
    const title=panel.querySelector('.workbench-options .document-name');
    title.textContent=name;
    title.title=path||name;
  }

  function stageHead(step,label,badge=''){
    return '<div class="batch-stage-head"><h3><span class="batch-step">'+step+'</span>'+escapeHtml(label)+'</h3>'+
      (badge?'<span class="batch-stage-badge">'+escapeHtml(badge)+'</span>':'')+'</div>';
  }

  function paneStatusHtml(side,title,prefix='batch'){
    const bar=$('.main .canvas-status').cloneNode(true);
    bar.classList.add('batch-pane-status');
    bar.dataset.side=side;
    bar.querySelector('.document-info').remove();
    const actions={zoomIn:'in',zoomOut:'out',fitBtn:'fit',actualSizeBtn:'actual'};
    for(const el of bar.querySelectorAll('[id]')){
      if(el.id==='checkerBtn'){
        el.dataset.paneChecker=side;
        el.setAttribute('aria-pressed','false');
      }else if(el.id==='zoomLabel'){
        el.dataset.paneZoom=side;
        el.textContent='—';
        el.removeAttribute('title');
      }else{
        el.dataset.cmpZoom=actions[el.id];
        el.dataset.cmpSide=side;
        el.setAttribute('aria-label',title+' '+(el.title||el.textContent));
      }
      el.removeAttribute('id');
      el.classList.remove('selected');
      if(el.tagName==='BUTTON')el.type='button';
    }
    const sync=side==='after'?`<button type="button" class="btn icon" id="${prefix}LinkBtn" data-link aria-pressed="true" aria-label="同步控制" title="同步控制：缩放或拖动时同步左右图片"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M10.6 13.4a4 4 0 0 0 5.66 0l2.1-2.1a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M13.4 10.6a4 4 0 0 0-5.66 0l-2.1 2.1a4 4 0 0 0 5.66 5.66l1-1"/></svg></button>`:'';

    if(side==='after')bar.insertAdjacentHTML('beforeend',sync);
    if(side==='review')bar.insertAdjacentHTML('beforeend','<select id="batchReviewVersion" aria-label="成片版本" hidden></select>');
    return bar.outerHTML;
  }

  function pairHtml(prefix,{upload=false,stack=true}={}){
    const pane=(side,title)=>`<div class="batch-pane" data-side="${side}">
      <div class="batch-pane-head">
        <strong class="batch-pane-title">${title}</strong>
        <span class="batch-pane-name" data-pane-name="${side}"></span>
        ${upload?'<button type="button" class="btn batch-pane-change" data-pane-change="'+side+'" hidden>更换</button>':''}
        ${side==='after'&&stack?`<button type="button" class="btn batch-pane-change" id="${prefix}StackBtn" data-stack="open" aria-controls="${prefix}SampleStack" hidden>叠合对比</button>`:''}
      </div>
      <div class="batch-pane-view" data-side="${side}">
        <img class="batch-pane-img" alt="${title}" draggable="false" hidden>
        <div class="batch-pane-empty" data-pane-empty="${side}">${upload?`<span>拖拽图片到此处</span><span>或点击上传${title}</span>`:'暂无图片'}</div>
        ${upload?`<input id="batchSample${side==='before'?'Before':'After'}" type="file" accept="image/*" hidden>`:''}
      </div>
      ${paneStatusHtml(side,title,prefix)}
    </div>`;
    return `<div class="batch-compare-panes">
      ${pane('before',upload?'原图':'底图')+pane('after',upload?'修好样图':'参考图')}
      ${stack?`<section class="batch-preview pair-stack" id="${prefix}SampleStack" aria-label="叠合对比" hidden>
        <div class="batch-pane-head">
          <strong class="batch-pane-title" aria-live="polite"></strong>
          <span class="batch-pane-name"></span>
          <button type="button" class="btn canvas-compare" data-stack="compare" aria-pressed="false">
            ${$('#compareBtn svg').outerHTML}<span>对比原图</span>
          </button>
          <button type="button" class="btn" data-stack="close" title="返回左右并排视图（Esc）">并排对比</button>
        </div>
        <div class="batch-pane-view" data-side="stack"></div>
        ${paneStatusHtml('stack','叠合',prefix)}
      </section>`:''}
    </div>`;
  }

  function emptySide(){return {src:'',name:'',objectUrl:null,w:0,h:0,scale:1,panX:0,panY:0,fitted:true,checker:false}}

  function createPair(panel,{canUpload=()=>false,review=null}={}){
    const find=selector=>panel.querySelector(selector);
    const compare={linked:true,before:emptySide(),after:emptySide(),stack:emptySide(),review:emptySide()};
    const stackHost=find('.pair-stack'),stackBtn=find('[data-stack="open"]');
    const paneOf=side=>(side==='review'?review:panel).querySelector(`.batch-pane-view[data-side="${side}"]`);
    let drag=null,sequence=0;
    const zoomTargets=side=>SIDES.includes(side)&&compare.linked?SIDES:[side];
    function fitScale(side){
      const s=compare[side],view=paneOf(side);
      if(!view||!s.w||!s.h)return 1;
      const w=Math.max(40,view.clientWidth-40),h=Math.max(40,view.clientHeight-40);
      return clamp(Math.min(w/s.w,h/s.h),.02,8);
    }
    function fitSide(side){
      const s=compare[side];if(!s.w)return;
      s.scale=fitScale(side);s.panX=0;s.panY=0;s.fitted=true;
    }
    function fitLoadedSide(side){
      const other=compare[side==='before'?'after':'before'];
      if(!compare.linked||!other.w){fitSide(side);return}
      if(other.fitted){fitAll();return}
      const {scale,panX,panY}=other;
      Object.assign(compare[side],{scale,panX,panY,fitted:false});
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
      if(!panel.isConnected)return;
      // 切到其他工作区后图片仍可能加载完成。先更新图片，等面板重新可见再计算缩放。
      if(!panel.clientWidth){renderCompare();return}
      for(const side of ['stack','review']){
        if(compare[side].w&&compare[side].fitted&&paneOf(side).clientWidth){fitSide(side);renderViewport(side)}
      }
      const ready=SIDES.filter(side=>compare[side].src&&compare[side].w);
      if(!ready.length){renderCompare();return}
      ready.forEach(side=>{if(compare[side].fitted)fitSide(side)});
      if(compare.linked&&ready.length===2&&compare.before.fitted&&compare.after.fitted){
        const both=Math.min(compare.before.scale,compare.after.scale);
        compare.before.scale=both;compare.after.scale=both;
      }
      renderCompare();
    }
    function applyZoom(side,nextScale,ax=0,ay=0){
      const source=compare[side],scale=clamp(nextScale,.02,16),ratio=scale/source.scale;
      if(!Number.isFinite(ratio)||ratio<=0||Math.abs(ratio-1)<1e-4)return;
      // 以操作侧画布中心为原点，只计算一次指针锚定后的偏移，两侧共用。
      const {panX,panY}=anchoredPan(source,ratio,ax,ay);
      for(const key of zoomTargets(side)){
        if(!compare[key].w)continue;
        Object.assign(compare[key],{scale,panX,panY,fitted:false});
        renderViewport(key);
      }
    }
    function handleZoom(kind,side='before'){
      const targets=zoomTargets(side);
      if(kind==='fit'){
        if(targets===SIDES)fitAll();else fitSide(side);
        targets.forEach(renderViewport);return;
      }
      if(kind==='actual'){
        for(const key of targets){
          const s=compare[key];if(s.w){s.scale=1;s.panX=0;s.panY=0;s.fitted=false}
        }
        targets.forEach(renderViewport);return;
      }
      const factor=kind==='in'?1.25:1/1.25;
      const ref=compare[side].w?side:targets.find(key=>compare[key].w);
      if(ref)applyZoom(ref,compare[ref].scale*factor);
    }
    function toggleLink(){
      compare.linked=!compare.linked;
      if(compare.linked&&compare.before.w&&compare.after.w)fitLoadedSide('after');
      renderCompare();
    }
    function onWheel(event,side){
      const s=compare[side];if(!s.w)return;
      event.preventDefault();
      const view=event.currentTarget,rect=view.getBoundingClientRect();
      applyZoom(side,wheelScale(event,s.scale,rect.height),
        event.clientX-rect.left-rect.width/2,event.clientY-rect.top-rect.height/2);
    }
    function onPanePointerDown(event,side){
      const view=event.currentTarget,s=compare[side];
      if(event.button!==0||!s.w)return;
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
      const targets=zoomTargets(drag.side);
      for(const key of targets){
        const s=compare[key];if(!s.w)continue;
        s.panX+=dx;s.panY+=dy;s.fitted=false;
      }
      targets.forEach(renderViewport);
    }
    function onPanePointerUp(event){
      if(!drag||event.pointerId!==drag.pointerId)return;
      const {view,pointerId}=drag;drag=null;
      view.classList.remove('dragging');
      try{if(view.hasPointerCapture(pointerId))view.releasePointerCapture(pointerId)}catch(_){}
    }
    function renderComparison(side,toggle,returnLabel){
      const s=compare[side];
      toggle.disabled=!s.original;
      toggle.classList.toggle('selected',!!s.showOriginal);
      toggle.setAttribute('aria-pressed',String(!!s.showOriginal));
      toggle.querySelector('span').textContent=s.showOriginal?returnLabel:'对比原图';
      if(s.result)s.result.hidden=!!s.showOriginal;
      if(s.original)s.original.hidden=!s.showOriginal;
      renderViewport(side);
    }

    function renderViewport(side){
      const s=compare[side],root=side==='review'?review:panel;
      const img=SIDES.includes(side)?paneOf(side).querySelector('img'):(s.showOriginal?s.original:s.result);
      let {w,h,panX,panY,scale}=s;
      if(img&&s.w){
        // 未联动的参考图可独立构图，叠合时按两侧的相对缩放和偏移对齐。
        if(side==='stack'&&s.showOriginal&&!compare.linked){
          const left=compare.before,right=compare.after,k=scale/right.scale;
          w=left.w;h=left.h;scale=k*left.scale;
          panX+=(left.panX-right.panX)*k;panY+=(left.panY-right.panY)*k;
        }
        img.style.width=w+'px';img.style.height=h+'px';
        img.style.transform=`translate(-50%, -50%) translate(${panX.toFixed(2)}px, ${panY.toFixed(2)}px) scale(${scale})`;
      }
      img?.classList.toggle('show-checker',!!s.checker);
      root.querySelector(`[data-pane-checker="${side}"]`).setAttribute('aria-pressed',String(!!s.checker));
      root.querySelector(`[data-pane-zoom="${side}"]`).textContent=s.w?Math.round(scale*100)+'%':'—';
    }
    function renderCompare(){
      const link=find('[data-link]');
      if(stackBtn)stackBtn.hidden=!compare.before.w||!compare.after.w;
      link.classList.toggle('selected',compare.linked);
      link.setAttribute('aria-pressed',String(compare.linked));
      for(const side of SIDES){
        const s=compare[side],view=paneOf(side),pane=view.parentElement;
        const img=view.querySelector('img'),empty=view.querySelector('.batch-pane-empty');
        const name=pane.querySelector('.batch-pane-name'),change=pane.querySelector('[data-pane-change]');
        view.classList.toggle('is-locked',!canUpload()&&!s.w);
        if(s.src&&s.w){
          if(img.getAttribute('src')!==s.src)img.setAttribute('src',s.src);
          img.hidden=false;empty.hidden=true;
        }else{
          img.hidden=true;img.removeAttribute('src');empty.hidden=false;
        }
        if(s.title)pane.querySelector('strong').textContent=img.alt=s.title;
        if(s.empty)empty.textContent=s.empty;
        renderViewport(side);
        name.title=name.textContent=s.name||'';
        if(change)change.hidden=!s.src||!canUpload();
      }
    }
    function renderSampleStack(){
      const s=compare.stack;
      const source=s.showOriginal?compare.before:compare.after;
      const label=side=>paneOf(side).parentElement.querySelector('strong').textContent;
      stackHost.querySelector('strong').textContent=label(s.showOriginal?'before':'after');
      const name=stackHost.querySelector('.batch-pane-name');
      name.textContent=name.title=source.name;
      renderComparison('stack',find('[data-stack="compare"]'),'返回'+label('after'));
    }
    function openSampleStack(saved,focus=true){
      if(!stackHost||!compare.before.w||!compare.after.w||compare.stack.w)return;
      const {w,h,scale,panX,panY,fitted,checker}=compare.after;
      const [original,result]=SIDES.map(side=>paneOf(side).querySelector('img').cloneNode(false));
      Object.assign(compare.stack,{w,h,scale,panX,panY,fitted,checker,original,result},saved);
      paneOf('stack').replaceChildren(original,result);
      stackHost.hidden=false;
      for(const pane of panel.querySelectorAll('.batch-pane'))pane.inert=true;
      if(compare.stack.fitted)fitSide('stack');
      renderSampleStack();
      if(focus)find('[data-stack="compare"]').focus({preventScroll:true});
    }
    function closeSampleStack(focus=true){
      if(!compare.stack.w)return;
      stopDrag();
      compare.stack=emptySide();
      paneOf('stack').replaceChildren();
      stackHost.hidden=true;
      for(const pane of panel.querySelectorAll('.batch-pane'))pane.inert=false;
      if(focus)stackBtn.focus({preventScroll:true});
    }
    function stopDrag(){if(drag)onPanePointerUp(drag)}
    function snapshot(){
      const view=({scale,panX,panY,fitted,checker,showOriginal})=>({scale,panX,panY,fitted,checker,showOriginal});
      return {before:view(compare.before),after:view(compare.after),linked:compare.linked,
        stack:compare.stack.w?view(compare.stack):null};
    }
    // 只保存视图参数。切换图片时先清空旧画面，忽略迟到的读取结果。
    async function showPair(items,saved){
      const token=++sequence;
      stopDrag();closeSampleStack(false);
      compare.linked=saved?.linked??true;
      for(const side of SIDES){
        const item=items[side];
        compare[side]={...emptySide(),title:item.title,name:item.name||'',empty:item.load?'正在加载…':(item.empty||'暂无图片')};
      }
      renderCompare();
      await Promise.all(SIDES.map(async side=>{
        const s=compare[side],item=items[side];
        if(!item.load)return;
        try{
          const src=await item.load();
          if(token!==sequence)return;
          const image=await AIPhotoBatchEdit.loadImage(src);
          Object.assign(s,{src,w:image.naturalWidth,h:image.naturalHeight,checker:!!item.checker},saved?.[side]);
        }catch(error){s.empty='读取失败：'+error.message}
      }));
      if(token!==sequence)return;
      refitCompare();
      if(saved?.stack)openSampleStack(saved.stack,false);
    }
    function click(event){
      const b=event.target.closest('button');
      if(!b)return;
      const d=b.dataset;
      if(d.stack==='open')openSampleStack();
      else if(d.stack==='close')closeSampleStack();
      else if(d.stack==='compare'){compare.stack.showOriginal=!compare.stack.showOriginal;renderSampleStack()}
      else if(d.paneChecker){
        const s=compare[d.paneChecker];
        s.checker=!s.checker;renderViewport(d.paneChecker);
      }else if(d.cmpZoom)handleZoom(d.cmpZoom,d.cmpSide);
      else if(d.link!=null)toggleLink();
      else return;
      event.stopPropagation();
    }
    function bindView(view){
      const side=view.dataset.side;
      view.addEventListener('wheel',event=>onWheel(event,side),{passive:false});
      view.addEventListener('pointerdown',event=>onPanePointerDown(event,side));
      view.addEventListener('pointermove',onPanePointerMove);
      for(const type of ['pointerup','pointercancel','lostpointercapture'])view.addEventListener(type,onPanePointerUp);
    }
    panel.querySelectorAll('.batch-pane-view').forEach(bindView);
    panel.addEventListener('click',click);
    const observer=new ResizeObserver(entries=>{
      if(entries.some(entry=>entry.contentRect.width>0))refitCompare();
    });
    observer.observe(panel);
    // 参考组工具条和窄窗标题换行可能只改变内部可用高度。
    SIDES.forEach(side=>observer.observe(paneOf(side)));
    if(stackHost)observer.observe(paneOf('stack'));
    if(review){
      bindView(paneOf('review'));
      review.addEventListener('click',click);
      observer.observe(review);
    }
    renderCompare();
    return {compare,fitSide,fitLoadedSide,refitCompare,renderCompare,renderComparison,closeSampleStack,
      paneOf,stopDrag,showPair,snapshot};
  }
  globalThis.AIPhotoWorkspace={anchoredPan,wheelScale,mount,setTitle,stageHead,switchWorkspace,createPair,pairHtml,paneStatusHtml,emptySide};
}());
