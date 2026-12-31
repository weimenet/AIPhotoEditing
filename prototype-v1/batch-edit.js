/* Region processing shared by retouch recipes and other batch image workflows. */
(function () {
  'use strict';

  const cropLimit = 1536;
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const createCanvas = (width, height) => Object.assign(document.createElement('canvas'), {width, height});
  const sizeOf = image => ({width: image.naturalWidth || image.width, height: image.naturalHeight || image.height});
  const rgbToLinear = v => v <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4;
  const linearToRgb = v => v <= .0031308 ? 12.92*v : 1.055*v**(1/2.4)-.055;
  const toLabCurve = v => v > .008856 ? Math.cbrt(v) : 7.787*v+16/116;
  const fromLabCurve = v => v > .206897 ? v**3 : (v-16/116)/7.787;

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('无法解码图片'));
      image.src = src;
    });
  }

  function canvasBlob(canvas) {
    return new Promise((resolve, reject) => canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error('无法编码 PNG'));
    }, 'image/png'));
  }

  function preview(image, maxEdge = cropLimit) {
    const {width, height} = sizeOf(image);
    const scale = Math.min(1, maxEdge/Math.max(width, height));
    const canvas = createCanvas(Math.max(1, Math.round(width*scale)), Math.max(1, Math.round(height*scale)));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  function inspectPolygon(points) {
    if (!Array.isArray(points) || points.length < 3 || points.length > 96 ||
        points.some(p => !Number.isFinite(p?.x) || !Number.isFinite(p?.y) ||
          p.x < 0 || p.y < 0 || p.x > 1 || p.y > 1)) return null;
    const left = Math.min(...points.map(p => p.x)), right = Math.max(...points.map(p => p.x));
    const top = Math.min(...points.map(p => p.y)), bottom = Math.max(...points.map(p => p.y));
    const signedArea = points.reduce((sum, p, i) => {
      const next = points[(i+1)%points.length];
      return sum+p.x*next.y-p.y*next.x;
    }, 0);
    if (Math.abs(signedArea) < 1e-7) return null;
    const area = Math.abs(signedArea)/2;
    return {left, right, top, bottom, area};
  }

  function regionCrop(points, width, height, generate) {
    const bounds = inspectPolygon(points);
    if (!bounds) throw new Error('修改范围的轮廓无效');
    const wide = (bounds.right-bounds.left)*width, tall = (bounds.bottom-bounds.top)*height;
    // 局部调色的裁片要容纳轮廓外的羽化带。
    const pad = generate ? clamp(Math.ceil(Math.min(wide, tall)*.16), 12, 144) : 10;
    const x = Math.max(0, Math.floor(bounds.left*width)-pad);
    const y = Math.max(0, Math.floor(bounds.top*height)-pad);
    return {
      x, y,
      width: Math.min(width, Math.ceil(bounds.right*width)+pad)-x,
      height: Math.min(height, Math.ceil(bounds.bottom*height)+pad)-y
    };
  }

  function regionMask(polygons, crop, width, height, feather) {
    const hard = createCanvas(crop.width, crop.height), ctx = hard.getContext('2d');
    ctx.fillStyle = '#fff';
    for(const points of polygons){
      ctx.beginPath();
      points.forEach(({x,y}, index) => ctx[index ? 'lineTo' : 'moveTo'](x*width-crop.x, y*height-crop.y));
      ctx.closePath();ctx.fill();
    }
    if (!feather) return hard;
    const alpha=ctx.getImageData(0,0,crop.width,crop.height).data;
    const bits=new Uint8Array(crop.width*crop.height);
    for(let i=0;i<bits.length;i++)bits[i]=alpha[4*i+3]>=128?1:0;
    return AIPhotoBatchSubject.maskCanvas(
      AIPhotoBatchSubject.roundedMask(bits,crop.width,crop.height,feather,polygons.length>1?feather:0),crop.width,crop.height);
  }

  function rgbToLab(r, g, b) {
    r = rgbToLinear(r/255); g = rgbToLinear(g/255); b = rgbToLinear(b/255);
    const x = toLabCurve((.4124564*r+.3575761*g+.1804375*b)/.95047);
    const y = toLabCurve(.2126729*r+.7151522*g+.0721750*b);
    const z = toLabCurve((.0193339*r+.1191920*g+.9503041*b)/1.08883);
    return [116*y-16, 500*(x-y), 200*(y-z)];
  }

  function labToRgb(l, a, b) {
    const f = (l+16)/116;
    const x = .95047*fromLabCurve(f+a/500), y = fromLabCurve(f), z = 1.08883*fromLabCurve(f-b/200);
    return [
      255*linearToRgb(3.2404542*x-1.5371385*y-.4985314*z),
      255*linearToRgb(-.9692660*x+1.8760108*y+.0415560*z),
      255*linearToRgb(.0556434*x-.2040259*y+1.0572252*z)
    ];
  }

  function median(values) {
    values.sort((a, b) => a-b);
    return values[Math.floor(values.length/2)];
  }

  function sampleReferenceColor(image, points) {
    if (!points?.length) return null;
    const canvas = preview(image, 768), ctx = canvas.getContext('2d', {willReadFrequently:true});
    const channels = [[], [], []];
    for (const point of points) {
      if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y) || point.x<0 || point.x>1 || point.y<0 || point.y>1) continue;
      const x = clamp(Math.round(point.x*canvas.width)-2, 0, Math.max(0,canvas.width-5));
      const y = clamp(Math.round(point.y*canvas.height)-2, 0, Math.max(0,canvas.height-5));
      const pixels = ctx.getImageData(x, y, Math.min(5,canvas.width), Math.min(5,canvas.height)).data;
      for (let i=0; i<pixels.length; i+=4) {
        for (let c=0; c<3; c++) channels[c].push(pixels[i+c]);
      }
    }
    return channels[0].length ? '#'+channels.map(channel => median(channel).toString(16).padStart(2,'0')).join('') : null;
  }

  function adjustColor(source, mask, edit) {
    const {width,height} = source, output = createCanvas(width,height), ctx = output.getContext('2d');
    const pixels = source.getContext('2d').getImageData(0,0,width,height);
    const coverage = mask.getContext('2d').getImageData(0,0,width,height).data;
    let dL = edit.lightness||0, dA = edit.a||0, dB = edit.b||0;
    if (edit.method==='match-color' && /^#[0-9a-f]{6}$/i.test(edit.targetColor)) {
      const rgb = edit.targetColor.slice(1).match(/../g).map(hex => parseInt(hex,16));
      const target = rgbToLab(...rgb), a = [], b = [];
      const stride = Math.max(1, Math.ceil(width*height/4096));
      for (let i=0; i<pixels.data.length; i+=4*stride) {
        if (coverage[i+3]<224 || pixels.data[i+3]<224) continue;
        const [l, pa, pb] = rgbToLab(pixels.data[i],pixels.data[i+1],pixels.data[i+2]);
        if (l>7 && l<97) { a.push(pa); b.push(pb); }
      }
      if (a.length) { dA = clamp(target[1]-median(a),-90,90); dB = clamp(target[2]-median(b),-90,90); }
    }
    for (let i=0; i<pixels.data.length; i+=4) {
      if (!coverage[i+3] || !pixels.data[i+3]) continue;
      const [l,a,b] = rgbToLab(pixels.data[i],pixels.data[i+1],pixels.data[i+2]);
      const strength = clamp(Math.min(l,100-l)/15,.15,1);
      const rgb = labToRgb(clamp(l+dL*strength,0,100), a+dA*strength,b+dB*strength);
      pixels.data.set(rgb, i);
    }
    ctx.putImageData(pixels,0,0);
    return output;
  }

  async function recolor(source, mask, edit) {
    const image=await loadImage(source), {width,height}=sizeOf(image);
    const base=createCanvas(width,height), coverage=createCanvas(width,height), ctx=coverage.getContext('2d');
    base.getContext('2d').drawImage(image,0,0);
    if(mask)ctx.drawImage(await loadImage(mask),0,0,width,height);
    else ctx.fillRect(0,0,width,height);
    return adjustColor(base,coverage,edit).toDataURL('image/png');
  }

  // 生成范围是整张图；回贴只保留“语义包络 ∩ 生成前后实际变化”的像素，
  // 未变化区域保持原图，避免整图被重绘发灰，同时允许大幅修改超出旧轮廓。
  // 旧工程续跑仍按单个选区生成，边缘也使用相同的外侧羽化。
  function changeMask(base,generated,edit,width,height){
    const {alpha,warning}=AIPhotoBatchSubject.subjectDifference(base,generated,[edit],width,height);
    let left=width,top=height,right=0,bottom=0;
    for(let i=0;i<alpha.length;i++)if(alpha[i]){
      const x=i%width,y=Math.floor(i/width);
      left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);
    }
    return {mask:AIPhotoBatchSubject.maskCanvas(alpha,width,height),warning,
      bbox:{x:left,y:top,width:right-left+1,height:bottom-top+1}};
  }

  async function makePatch(base, edit, {generate,references=[],imageSize,fullFrame=false}) {
    const {width,height} = sizeOf(base);
    if (edit.method==='generate') {
      // 生成阶段发送完整原图（不裁切、不按紧轮廓限制），由模型按语义部位和动机自由修改。
      const source = base.toDataURL('image/jpeg',.94);
      const result = await generate({edit, source, width, height, outline: edit.outline||edit.polygon, references, imageSize});
      const info = result.info, prompt = result.prompt||edit.taskPrompt||edit.prompt, raw = result.src, rawSize = sizeOf(result.image);
      // fullFrame（整图生成）直接保留模型返回的原始高分辨率成片，不缩回底图尺寸；
      // 也不计算差异蒙版。回贴原图仍由本地像素差异生成完整画布尺寸蒙版。
      let generated, diff = null;
      if (fullFrame) {
        const img = result.image;
        const mismatch = Math.abs(Math.log((img.naturalWidth/img.naturalHeight)/(width/height)));
        if (mismatch > .08) throw Object.assign(new Error('生成画幅与原图不符'), {candidate: result});
        generated = createCanvas(img.naturalWidth, img.naturalHeight);
        generated.getContext('2d').drawImage(img, 0, 0);
        rawSize.width = img.naturalWidth; rawSize.height = img.naturalHeight;
      } else {
        generated = AIPhotoBatchSubject.normalizeDirect(result, base, width, height);
        try{diff=changeMask(base, generated, edit, width, height)}
        catch(error){throw Object.assign(error,{candidate:result})}
      }
      const crop = {x:0,y:0,width,height};
      const input = createCanvas(width,height), ictx = input.getContext('2d');
      ictx.drawImage(base,0,0,width,height);
      const outW = fullFrame ? generated.width : width, outH = fullFrame ? generated.height : height;
      const output = createCanvas(outW,outH), octx = output.getContext('2d');
      octx.drawImage(generated,0,0,outW,outH);
      const mask = diff?diff.mask:null;
      const warning = diff?.warning||'';
      return {crop, input, output, mask, raw, rawSize, info, prompt, warning,
        ...(fullFrame?{fullFrame:true,nativeSize:{width:outW,height:outH}}:{})};
    }
    const polygons=edit.polygons||[edit.polygon];
    const crops=polygons.map(points=>regionCrop(points,width,height,false));
    const x=Math.min(...crops.map(c=>c.x)),y=Math.min(...crops.map(c=>c.y));
    const crop={x,y,width:Math.max(...crops.map(c=>c.x+c.width))-x,height:Math.max(...crops.map(c=>c.y+c.height))-y};
    const input = createCanvas(crop.width,crop.height);
    input.getContext('2d').drawImage(base,crop.x,crop.y,crop.width,crop.height,0,0,crop.width,crop.height);
    const feather = edit.scope==='global'?0:clamp(Math.round(Math.min(crop.width,crop.height)/100),2,8);
    const mask = regionMask(polygons,crop,width,height,feather);
    const output = adjustColor(input,mask,edit);
    const info = {method:edit.method,time:new Date().toISOString()};
    const prompt = edit.prompt;
    return {crop, input, output, mask, raw:null, rawSize:null, info, prompt, warning:''};
  }

  function patchLayer(patch, edit, width, height, id) {
    const {crop, input, output, mask, info, prompt, raw, rawSize} = patch;
    const original = input.toDataURL('image/png'), result = output.toDataURL('image/png');
    const time = Date.now(), scale = crop.width/width;
    const versions = [{src:original,label:edit.step==='direct'?'处理前底图':'处理前裁片',time,batchBase:true,naturalWidth:crop.width,naturalHeight:crop.height}];
    if (raw && raw!==result) versions.push({
      src:raw,label:'AI 原始返回',time,auditOnly:true,generationPrompt:prompt,generationInfo:info,
      naturalWidth:rawSize.width,naturalHeight:rawSize.height
    });
    versions.push({
      src:result,label:edit.method==='generate'?(mask?'回贴版本':'整图版本'):'调色版本',time,generationPrompt:prompt,generationInfo:info,
      naturalWidth:crop.width,naturalHeight:crop.height,
      ...(edit.method==='generate'?{}:{batchColor:{lightness:edit.lightness,a:edit.a,b:edit.b,targetColor:edit.targetColor}})
    });
    return {
      id, name:edit.label, type:'image', src:result, ...(mask?{mask:mask.toDataURL('image/png')}:{}),
      naturalWidth:crop.width,naturalHeight:crop.height,
      x:crop.x+crop.width/2-width/2, y:crop.y+crop.height/2-height/2,
      scale,scaleX:1,scaleY:crop.height/height/scale, rotation:0,opacity:1,visible:true,locked:false,
      generationPrompt:prompt||edit.label,generationInfo:info,versions,batchRegion:edit,
      batchCrop:crop,batchWarning:patch.warning||''
    };
  }

  async function applyPatch(destination, layer) {
    const {x,y,width,height} = layer.batchCrop;
    const patch = createCanvas(width,height), ctx = patch.getContext('2d');
    const image=await loadImage(layer.src);
    ctx.drawImage(image,0,0,width,height);
    if(layer.mask){
      const mask=await loadImage(layer.mask);
      ctx.globalCompositeOperation = 'destination-in';
      ctx.drawImage(mask,0,0,width,height);
    }
    destination.getContext('2d').drawImage(patch,x,y);
  }

  async function exportReview(destination,original) {
    return AIPhotoImageMetadata.encodeJpeg(destination,original);
  }

  // 全局批量任务调度器：启动时先放行 initial 个；之后每 intervalMs 把并发上限上调 1 个，
  // 直到达到 maxActive；任意时刻进行中低于当前上限且有排队任务时立即补启（不等下一拍）。
  // 修改/重试等 priority 任务插入队列顶部优先执行，但仍受同一并发上限约束。
  function createBatchScheduler(options = {}) {
    let initial = clamp(options.initial ?? 2, 1, 8);
    let maxActive = clamp(options.maxActive ?? 4, 1, 8);
    if (initial > maxActive) initial = maxActive;
    let intervalMs = Math.max(10, options.intervalMs ?? 60000);
    let now = options.now || (() => Date.now());
    let active = 0, cap = initial, nextTick = now() + intervalMs;
    let timer = null, burstTimer = null, drainScheduled = false;
    let paused = false, burstPending = true, burstUsed = 0, entrySeq = 0;
    const waiting = [], activeEntries = new Set(), history = [];
    const listeners = new Set();
    const HISTORY_LIMIT = 150;
    const archive = record => {
      history.push(record);
      if (history.length > HISTORY_LIMIT) history.splice(0, history.length - HISTORY_LIMIT);
    };
    const resetBurst = () => {
      burstPending = true; burstUsed = 0; cap = initial; nextTick = now() + intervalMs;
      if (burstTimer) { clearTimeout(burstTimer); burstTimer = null; }
    };
    const state = () => ({active, waiting: waiting.length, cap, maxActive, initial, intervalMs,
      paused, burstPending, nextTick, now: now(), enabled: active > 0 || waiting.length > 0,
      queue: [...activeEntries, ...waiting].map(entry => entry.record),
      history: history.slice().reverse()});
    const notify = () => listeners.forEach(fn => { try { fn(state()); } catch (error) {} });
    function scheduleTimer() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (paused || burstPending || cap >= maxActive || !waiting.length) return;
      timer = setTimeout(() => { timer = null; drain(); }, Math.max(1, nextTick - now()));
    }
    function drain() {
      if (paused) return;
      // 等待中的任务若已被所属流程取消（暂停/中止），立即出队，不占用后续放行节拍。
      for (let i = waiting.length - 1; i >= 0; i--) {
        if (waiting[i].cancelled && waiting[i].cancelled()) waiting.splice(i, 1)[0].cancel('cancelled');
      }
      if (!burstPending && cap < maxActive && now() >= nextTick) {
        cap = Math.min(maxActive, cap + 1);
        nextTick = now() + intervalMs;
      }
      if (burstPending) {
        const count = Math.min(maxActive - active, initial - burstUsed, waiting.length);
        burstUsed += count;
        for (let i = 0; i < count; i++) {
          const entry = waiting.shift();
          active++;
          entry.start();
        }
        if (burstUsed >= initial) { burstPending = false; nextTick = now() + intervalMs; }
      }
      // 空位即补：进行中少于当前并发上限时立即启动，无需等待下一分钟。
      while (!burstPending && active < cap && waiting.length) {
        const entry = waiting.shift();
        active++;
        entry.start();
      }
      scheduleTimer();
      notify();
    }
    function submit(run, {priority = false, cancelled, label = '生成任务', key = null, meta = null, onCancel} = {}) {
      return new Promise((resolve, reject) => {
        const id = ++entrySeq;
        const record = {id, label, key, priority: !!priority, status: 'queued',
          submittedAt: now(), startedAt: null, finishedAt: null, meta, error: null};
        const entry = {
          id, priority, cancelled, record, onCancel,
          start: () => {
            record.startedAt = now();
            record.status = 'running';
            activeEntries.add(entry);
            notify();
            Promise.resolve().then(run).then(
              value => { record.status = 'done'; resolve(value); },
              error => { record.status = 'failed'; record.error = error?.message || String(error); reject(error); }
            ).finally(() => {
              activeEntries.delete(entry);
              record.finishedAt = now();
              archive(record);
              active--;
              if (!active && !waiting.length) resetBurst();
              drain();
            });
          },
          cancel: status => {
            record.status = status;
            record.finishedAt = now();
            archive(record);
            if (onCancel) { try { onCancel(); } catch (error) {} }
            resolve();
          }
        };
        if (priority) {
          const firstNormal = waiting.findIndex(item => !item.priority);
          if (firstNormal < 0) waiting.push(entry);
          else waiting.splice(firstNormal, 0, entry);
        } else waiting.push(entry);
        // 同一事件循环内提交的任务先聚齐再消耗启动名额，避免单笔重试提前用尽 burst。
        if (burstPending && !burstTimer) {
          burstTimer = setTimeout(() => {
            burstTimer = null;
            if (burstPending) { burstPending = false; nextTick = now() + intervalMs; drain(); }
          }, 200);
        }
        if (!drainScheduled) {
          drainScheduled = true;
          Promise.resolve().then(() => { drainScheduled = false; drain(); });
        }
        notify();
      });
    }
    function cancelQueued(id) {
      const index = waiting.findIndex(entry => entry.id === id);
      if (index < 0) return false;
      waiting.splice(index, 1)[0].cancel('removed');
      scheduleTimer();
      notify();
      return true;
    }
    function pause() {
      paused = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (burstTimer) { clearTimeout(burstTimer); burstTimer = null; }
      notify();
    }
    function resume() { paused = false; drain(); notify(); }
    function configure(next = {}) {
      if (Number.isInteger(next.initial)) initial = clamp(next.initial, 1, 8);
      if (Number.isInteger(next.maxActive)) maxActive = clamp(next.maxActive, 1, 8);
      if (initial > maxActive) initial = maxActive;
      if (Number.isFinite(next.intervalMs)) intervalMs = Math.max(10, next.intervalMs);
      if (next.now) now = next.now;
      if (!active && !waiting.length) resetBurst();
      else {
        cap = clamp(cap, initial, maxActive);
        burstPending = false; burstUsed = initial;
        nextTick = now() + intervalMs;
      }
      drain();
      notify();
    }
    return {submit, state, pause, resume, cancelQueued, configure, subscribe: fn => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }, tick: drain};
  }
  const scheduler = createBatchScheduler();
  const configureScheduler = options => scheduler.configure(options);
  const schedulerState = () => scheduler.state();
  const schedulerSubscribe = fn => scheduler.subscribe(fn);
  function mountSchedulerStatus(element) {
    if (!element) return () => {};
    const render = () => {
      const s = scheduler.state();
      if (!s.enabled) { element.textContent = ''; return; }
      const remaining = Math.max(0, Math.ceil((s.nextTick - s.now) / 1000));
      const next = s.waiting && !s.burstPending && s.cap < s.maxActive
        ? ' · 下个扩容 ' + Math.floor(remaining / 60) + ':' + String(remaining % 60).padStart(2, '0') : '';
      element.textContent = '进行中 ' + s.active + '/' + s.maxActive + (s.waiting ? ' · 排队 ' + s.waiting : '') + next;
    };
    render();
    const off = scheduler.subscribe(render);
    const timer = setInterval(render, 1000);
    return () => { off(); clearInterval(timer); };
  }

  // Jobs are independent. A failure writes its checkpoint and leaves other jobs runnable.
  async function runTasks(tasks, execute, {eligible, changed, onError, cancelled = () => false, priority = false,
    label, key, meta, onCancel} = {}) {
    const targets = eligible ? tasks.filter(item => eligible(item)) : tasks.slice();
    if (!targets.length) return;
    await Promise.all(targets.map(item => scheduler.submit(async () => {
      if (cancelled() || (eligible && !eligible(item))) return;
      try { await execute(item); }
      catch (error) {
        if (onError) onError(item, error);
        else {
          item.status = 'error';
          item.error = error?.message || String(error);
        }
      }
      if (changed) await changed(item);
    }, {priority, cancelled,
      label: typeof label === 'function' ? label(item) : label,
      key: typeof key === 'function' ? key(item) : key,
      meta: typeof meta === 'function' ? meta(item) : meta,
      onCancel: typeof onCancel === 'function' ? () => onCancel(item) : onCancel})));
  }
  async function runQueue(items, eligible, execute, options = {}) {
    return runTasks(items, execute, {...options, eligible});
  }

  globalThis.AIPhotoBatchEdit = {
    createCanvas, loadImage, canvasBlob, preview, inspectPolygon, regionCrop,
    sampleReferenceColor, makePatch, patchLayer, applyPatch, exportReview, recolor,
    runQueue, runTasks, configureScheduler, schedulerState, schedulerSubscribe, mountSchedulerStatus,
    pauseScheduler: () => scheduler.pause(), resumeScheduler: () => scheduler.resume(),
    cancelQueued: id => scheduler.cancelQueued(id),
    tickScheduler: () => scheduler.tick()
  };
}());
