/* Persistent batch jobs, provider adapters, and the workbench panel. */
(function () {
  'use strict';

  const core=AIPhotoBatchEdit, retouch=AIPhotoBatchRetouch;
  const manifestName='批次.json', skillName='修图 Skill.json', projectFolder='工程', reviewFolder='审查 PNG';
  const inputFolder='待修原图', examplesFolder='修前修后样图';
  const format='aiphoto-batch-retouch', version=1;
  const imageFile=file=>file && (/^image\//i.test(file.type)||/\.(?:jpe?g|png|webp|bmp|gif|avif)$/i.test(file.name));
  const cleanName=name=>safeProjectName(name).replace(/[. ]+$/g,'').slice(0,58)||'图片';
  const suffix=file=>{
    const extension=file.name.match(/\.[a-z\d]{1,8}$/i)?.[0].toLowerCase();
    if(extension)return extension;
    const known=Object.entries(PROJECT_IMAGE_MIMES).find(([,mime])=>mime===file.type);
    return known?'.'+known[0]:'.img';
  };
  const errorText=error=>error?.message||String(error);
  const exists=async get=>{try{return await get()}catch(error){if(error.name==='NotFoundError')return null;throw error}};
  const readJson=async(directory,name)=>JSON.parse(await (await (await directory.getFileHandle(name)).getFile()).text());
  async function loadAsset(directory,path){
    const file=await (await projectFileHandle(directory,path)).getFile();
    if(file.type.startsWith('image/'))return readFile(file);
    const detected=psdAssetExtension(new Uint8Array(await file.slice(0,16).arrayBuffer()));
    const mime=PROJECT_IMAGE_MIMES[detected||path.split('.').at(-1).toLowerCase()];
    return readFile(mime?file.slice(0,file.size,mime):file);
  }

  // 分阶段分析：样图对比（2～3 张图）与逐张待修图定位（1 张图）各自独立请求、独立超时，
  // 前一步结果写回批次后再进入下一步，避免单次长任务超时导致整批丢失。
  async function analyzeVision({images,prompt,schema,name}) {
    const config=loadConfig(), model=config.analysisModel||'';
    const locate=name==='retouch_regions';
    const stage=locate?'locate':'sample';
    const label=locate?'待修图分析':'样图分析';
    try{
      if(config.analysisMode==='local'||!config.analysisMode){
        const signal=AbortSignal.timeout(locate?240000:400000);
        const data=await localServiceRequest('/api/batch-analyze',{images,model,prompt,schema,stage},signal);
        return data.result;
      }
      if(!config.analysisUrl||!config.analysisKey)throw new Error('请先在 API 设置配置能比较多张图片的识别模型');
      const signal=AbortSignal.timeout(locate?210000:330000);
      const compatible=/\/responses\/?(?:\?.*)?$/i.test(config.analysisUrl);
      const body=compatible?{
        model,input:[{role:'user',content:[{type:'input_text',text:prompt},
          ...images.map(image_url=>({type:'input_image',image_url,detail:'high'}))]}],
        text:{format:{type:'json_schema',name,strict:true,schema}}
      }:{model,images,prompt,schema};
      const response=await fetch(config.analysisUrl,{
        method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+config.analysisKey},
        body:JSON.stringify(body),signal
      });
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(apiErrorMessage(response.status,data,'批量识别接口返回 '+response.status));
      if(!compatible && !data.output && !data.output_text)return data.result||data;
      const output=data.output_text||(data.output||[]).flatMap(item=>item.content||[])
        .filter(part=>part.type==='output_text'||part.type==='text').map(part=>part.text).join('');
      if(!output)throw new Error('识别模型未返回结构化结果');
      try{return JSON.parse(output)}
      catch(error){throw new Error('识别服务未返回有效 JSON')}
    }catch(error){
      if(error?.name==='TimeoutError'||error?.name==='AbortError')throw new Error(label+'超时，请稍后重试。');
      throw error;
    }
  }

  async function generateEdit({edit,source,width,height,outline,references=[]}, label, onTask, resumeTaskId) {
    const config=loadConfig();
    if(!config.imageUrl||!config.imageKey)throw new Error('请先在 API 设置配置生图接口');
    const prompt=[
      edit.prompt,
      '图 1 是完整原图。请在图 1 的基础上完成上述修图，保持相同的画幅比例、构图、像素对应位置、镜头、人物身份、姿态、服装与光线，输出完整画布的修图结果。',
      references.length?'图 2 起是供本次指令使用的参考图。保持图 1 的像素坐标与画幅。':'',
      '目标部位在整张图上的大致范围（归一化坐标，x 向右、y 向下，仅用于定位，不是硬边界）：'+JSON.stringify(outline),
      '按修图动机和目标幅度直接修改目标部位；允许新轮廓超出旧轮廓，并自然补全旧轮廓露出的背景，不要为了保守而缩小修改幅度。',
      '目标部位以外不需要修改的画面、衣料纹理和图案保持原样。不要在成图上画标记，也不要把任何区域变为透明。'
    ].filter(Boolean).join('\n');
    const payload={model:config.imageModel||'nano-banana-3',image:[source,...references],prompt};
    return withGenerationTask(label,async task=>{
      const [result]=await generateImagesWithTask(config,payload,task,label,1,{onTask,resumeTaskId});
      return {...result,prompt}
    });
  }

  function validateManifest(data) {
    if(data?.format!==format||data.version!==version||!/^batch-retouch-[\w-]+$/.test(data.id)||
      !Array.isArray(data.jobs)||!Number.isInteger(data.revision)){
      throw new Error('此文件夹没有有效的批量修图任务');
    }
    const ids=new Set();
    for(const job of data.jobs){
      if(!job||!/^\d{3,}-[^/\\:]+$/.test(job.id)||ids.has(job.id)||
        typeof job.original!=='string'||!job.original.startsWith(inputFolder+'/'+job.id+'.')||
        job.original.split('/').length!==2||job.original.includes('\\')||
        !['pending','locating','uncertain','ready','working','done','skipped','error'].includes(job.status)||
        typeof job.name!=='string'){
        throw new Error('批次图片记录无效');
      }
      ids.add(job.id);
      if(job.status==='locating')job.status='pending';
      if(job.status==='working')job.status='ready';
      if(job.plan&&!Array.isArray(job.plan.regions))throw new Error('批次定位记录无效');
      for(const region of job.plan?.regions||[]){
        if(!core.inspectPolygon(region.polygon)||!retouch.methods.includes(region.method)||!/^edit-[\w-]+$/.test(region.key)){
          throw new Error('批次修改区域无效');
        }
      }
    }
    if(data.skill)data.skill=retouch.validateSkill(data.skill);
    if(data.approved&&!data.skill)throw new Error('批次缺少已确认的 Skill');
    if(data.samples && (
      !/^修前修后样图\/原图\.[a-z\d]+$/i.test(data.samples.before) ||
      !/^修前修后样图\/修后\.[a-z\d]+$/i.test(data.samples.after)
    ))throw new Error('批次样图路径无效');
    return data;
  }

  function safeJobLayerKey(job){
    let hash=2166136261;
    for(let index=0;index<job.id.length;index++){hash^=job.id.charCodeAt(index);hash=Math.imul(hash,16777619)}
    return (job.id.replace(/[^\w-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,32)||'job')+'-'+(hash>>>0).toString(36);
  }

  function sourceLayer(src,job,width,height){
    return {
      id:'original-'+safeJobLayerKey(job),name:'原图',type:'image',src,sourceImage:true,naturalWidth:width,naturalHeight:height,
      x:0,y:0,scale:1,scaleX:1,scaleY:1,rotation:0,opacity:1,visible:true,locked:true,
      versions:[{src,label:'原图',time:job.created}]
    };
  }

  function projectCheckpoint(batch,job,src,width,height,layers){
    const projectId=batch.id+'-'+job.id;
    const base={
      originalSrc:src,originalName:job.name,width,height,analyzed:false,exploded:false,
      elements:[],zoom:null,view:'result',references:[],compareOriginal:false,panX:0,panY:0,collapsedGroups:[],
      batch:{id:batch.id,skill:batch.skill,plan:job.plan,corrections:job.corrections||[]}
    };
    const original=sourceLayer(src,job,width,height);
    const entries=[], active=[original];
    for(const layer of layers){
      const before={...base,layers:active.slice()}, time=layer.versions.at(-1)?.time||Date.now();
      active.unshift(layer);
      entries.push({label:layer.name,time,before,after:{...base,layers:active.slice()}});
    }
    return {
      format:PROJECT_FORMAT,version:2,projectId,savedAt:new Date().toISOString(),
      project:{...base,layers:active,selectedLayerIds:[active[0].id],
        history:entries.map(({label,time})=>({label,time}))},
      undo:{entries:entries.slice(-40),cursor:Math.min(entries.length,40)}
    };
  }

  function rejectedLayer(edit,result,job){
    const image=result.image, src=result.src, time=Date.now();
    return {
      id:'candidate-'+crypto.randomUUID(),candidateFor:edit.key,
      name:edit.label+' · 待审候选',type:'image',src,naturalWidth:image.naturalWidth,naturalHeight:image.naturalHeight,
      x:0,y:0,scale:1,scaleX:1,scaleY:1,rotation:0,opacity:1,visible:false,locked:false,
      generationPrompt:result.prompt,generationInfo:result.info,versions:[{src,label:'AI 返回候选',time}]
    };
  }

  function createController({analyze=analyzeVision,generate=generateEdit,update=()=>{}}={}){
    let directory=null, batch=null, busy='', pause=false, active=null;
    const deferred=new Map();
    const snapshots=new Map();
    let locationReference=null;
    const notify=()=>update();
    const setBatch=(next,record)=>{
      directory=next;batch=record;
      snapshots.clear();deferred.clear();locationReference=null;notify();
    };
    async function persist(){
      const disk=await readJson(directory,manifestName);
      if(disk.revision!==batch.revision)throw new Error('此批次已在其他窗口更新，请重新打开批次');
      const saved={...batch,revision:batch.revision+1,updatedAt:new Date().toISOString()};
      await putProjectFile(directory,manifestName,JSON.stringify(saved,null,2));
      batch.revision=saved.revision;
    }
    async function exclusive(label,fn,crossWindow=true){
      if(busy)throw new Error('正在'+busy);
      busy=label;pause=false;notify();
      try{
        if(!crossWindow||!batch||!navigator.locks)return await fn();
        return await navigator.locks.request('aiphoto-batch-'+batch.id,{ifAvailable:true},async lock=>{
          if(!lock)throw new Error('此批次正在其他窗口处理');
          const disk=await readJson(directory,manifestName);
          if(disk.revision!==batch.revision)throw new Error('此批次已在其他窗口更新，请重新打开批次');
          return fn();
        });
      }finally{busy='';active=null;notify()}
    }

    async function create(root,{before,after,files,skill,instructions}){
      return exclusive('创建批次',async()=>{
        const list=[...(files||[])].filter(Boolean);
        if(list.some(file=>!imageFile(file)))throw new Error('请选择待处理的图片文件');
        const imported=skill?retouch.validateSkill(skill):null;
        if((before||after)&&(!imageFile(before)||!imageFile(after)))throw new Error('请选择成对的原图和修后样图');
        if(!imported&&(!imageFile(before)||!imageFile(after)))throw new Error('请导入原图和修后样图，或导入已有 Skill');
        const now=Date.now(), id='batch-retouch-'+crypto.randomUUID();
        const dirName='批量修图-'+projectTimestamp(new Date(now))+'-'+id.slice(-5);
        const created=await root.getDirectoryHandle(dirName,{create:true});
        const record={format,version,id,revision:0,created:now,
          instructions:String(instructions||'').slice(0,1000),skill:imported,approved:false,jobs:[]};
        if(before&&after){
          record.samples={before:examplesFolder+'/原图'+suffix(before),after:examplesFolder+'/修后'+suffix(after)};
          await putProjectFile(created,record.samples.before,before);
          await putProjectFile(created,record.samples.after,after);
        }
        for(const [index,file] of list.entries()){
          const id=String(index+1).padStart(3,'0')+'-'+cleanName(file.name);
          const original=inputFolder+'/'+id+suffix(file);
          await putProjectFile(created,original,file);
          record.jobs.push({id,name:file.name,original,created:now,status:'pending',phase:'locate',corrections:[]});
        }
        await putProjectFile(created,manifestName,JSON.stringify(record,null,2));
        setBatch(created,record);
        return record;
      },false);
    }

    async function addJobs(files){
      return exclusive('添加待修图片',async()=>{
        if(!batch)throw new Error('请先创建或打开批次');
        const list=[...(files||[])].filter(Boolean);
        if(!list.length)throw new Error('请选择要添加的图片');
        if(list.some(file=>!imageFile(file)))throw new Error('请选择待处理的图片文件');
        const now=Date.now(),added=[];
        for(const [index,file] of list.entries()){
          const id=String(batch.jobs.length+index+1).padStart(3,'0')+'-'+cleanName(file.name);
          const original=inputFolder+'/'+id+suffix(file);
          await putProjectFile(directory,original,file);
          added.push({id,name:file.name,original,created:now,status:'pending',phase:'locate',corrections:[]});
        }
        batch.jobs.push(...added);
        await persist();
        return added;
      });
    }

    async function open(handle){
      return exclusive('打开批次',async()=>{
        const data=validateManifest(await readJson(handle,manifestName));
        setBatch(handle,data);
        return data;
      },false);
    }

    async function learn(instructions){
      return exclusive('分析样图',async()=>{
        if(!batch?.samples||batch.approved)throw new Error('此批次的 Skill 无法重新提炼');
        batch.instructions=String(instructions??batch.instructions).slice(0,1000);
        const [before,after]=await Promise.all([
          loadAsset(directory,batch.samples.before),loadAsset(directory,batch.samples.after)
        ]);
        const images=await Promise.all([core.loadImage(before),core.loadImage(after)]);
        batch.skill=await retouch.learn(...images,batch.instructions,analyze);
        await persist();
        return batch.skill;
      });
    }

    async function approve(skill){
      return exclusive('保存 Skill',async()=>{
        if(!batch||batch.approved)throw new Error('此批次的 Skill 已经确认');
        const valid=retouch.validateSkill(skill);
        await putProjectFile(directory,skillName,JSON.stringify(valid,null,2));
        batch.skill=valid;batch.approved=true;
        try{await persist()}
        catch(error){batch.approved=false;throw error}
      });
    }

    async function locateJob(job,correction){
      active=job.id;job.status='locating';job.phase='locate';job.error='';
      if(correction)job.corrections=[...(job.corrections||[]),correction].slice(-12);
      await persist();notify();
      const source=await loadAsset(directory,job.original);
      const image=await core.loadImage(source);
      const hints=(job.corrections||[]).join('\n').slice(-1500);
      if(hints&&batch.samples&&!locationReference){
        const sample=await loadAsset(directory,batch.samples.after);
        locationReference=core.preview(await core.loadImage(sample),960).toDataURL('image/jpeg',.9)
      }
      job.plan=await retouch.locate(image,batch.skill,hints,analyze,hints?locationReference:null);
      job.status=job.plan.issues.length?'uncertain':'ready';
    }

    async function applyDeferred(){
      while(deferred.size&&!pause){
        const [id,action]=deferred.entries().next().value;
        deferred.delete(id);
        const job=batch.jobs.find(candidate=>candidate.id===id);
        if(!job||job.phase!=='locate')continue;
        if(action.skip){job.status='skipped';await persist();notify();continue;}
        await core.runQueue([job],()=>true,()=>locateJob(job,action.correction),{changed:async()=>{await persist();notify()}});
      }
    }

    async function locateAll(){
      return exclusive('逐张分析待修图',async()=>{
        if(!batch?.approved)throw new Error('请先确认 Skill');
        await core.runQueue(batch.jobs,job=>job.status==='pending'&&!deferred.has(job.id),job=>locateJob(job),{
          changed:async()=>{await persist();notify();await applyDeferred()}, cancelled:()=>pause
        });
        await applyDeferred();
      });
    }

    async function correct(id,correction){
      const job=batch?.jobs.find(item=>item.id===id);
      if(!job||job.phase!=='locate'||!['uncertain','error','ready','skipped'].includes(job.status)){
        throw new Error('这张图片当前无法重识别');
      }
      if(!correction?.trim() && job.status!=='error')throw new Error('请输入需要纠正的目标或范围');
      if(busy==='逐张分析待修图'){
        deferred.set(id,{correction:correction.trim().slice(0,1500)});notify();return
      }
      await exclusive('重新定位',()=>core.runQueue([job],()=>true,()=>locateJob(job,correction.trim().slice(0,1500)),{
        changed:async()=>{await persist();notify()}
      }));
    }

    async function skip(id){
      const job=batch?.jobs.find(item=>item.id===id);
      if(!job||job.phase!=='locate'||!['pending','ready','uncertain','error'].includes(job.status))return;
      if(busy==='逐张分析待修图'){deferred.set(id,{skip:true});notify();return;}
      return exclusive('跳过图片',async()=>{job.status='skipped';await persist()});
    }

    async function openCheckpoint(job,src,image){
      const root=await directory.getDirectoryHandle(projectFolder,{create:true});
      const folder=await root.getDirectoryHandle(job.id,{create:true});
      const old=await exists(()=>folder.getFileHandle(PROJECT_FILE))?await readProjectFolder(folder):null;
      if(old?.project)AIPhotoProjectStorage.repairLayerIds(old.project);
      const record={
        root,folder,job,src,width:image.naturalWidth,height:image.naturalHeight,
        layers:old?.project.layers.filter(layer=>!layer.sourceImage).reverse()||[]
      };
      snapshots.set(job.id,record);
      return record;
    }

    async function saveCheckpoint(record){
      const {job,src,width,height,layers,root,folder}=record;
      await writeProjectFolder(projectCheckpoint(batch,job,src,width,height,layers),root,{folder});
      job.checkpoint=true;
      record.dirty=false;
    }

    async function renderJob(job){
      active=job.id;job.status='working';job.phase='render';job.error='';
      await persist();notify();
      const original=await loadAsset(directory,job.original), image=await core.loadImage(original);
      const record=snapshots.get(job.id)||await openCheckpoint(job,original,image);
      const canvas=core.createCanvas(record.width,record.height);
      canvas.getContext('2d').drawImage(image,0,0);
      const order=region=>region.scope==='global'?0:region.method==='generate'?2:1;
      const regions=[...(job.plan?.regions||[])].sort((a,b)=>order(a)-order(b));
      job.warnings=[];
      if(!job.checkpoint)await saveCheckpoint(record);
      for(const edit of regions){
        if(pause){
          job.status='ready';return
        }
        job.activeRegion=edit.label;notify();
        if(record.dirty)await saveCheckpoint(record);
        let layer=record.layers.find(existing=>existing.batchRegion?.key===edit.key);
        if(!layer){
          let patch;
          try{
            patch=await core.makePatch(canvas,edit,{
              generate:request=>generate(request,job.name+' · '+edit.label,async taskId=>{
                job.remoteTasks={...job.remoteTasks,[edit.key]:taskId};
                await persist();
              },job.remoteTasks?.[edit.key])
            });
          }catch(error){
            if(error.candidate?.src){
              record.layers.push(rejectedLayer(edit,error.candidate,job));
              record.dirty=true;
              delete job.remoteTasks?.[edit.key];
              await saveCheckpoint(record);
            }
            if(error.terminalGeneration)delete job.remoteTasks?.[edit.key];
            throw error;
          }
          layer=core.patchLayer(patch,edit,record.width,record.height,'patch-'+edit.key);
          record.layers.push(layer);
          record.dirty=true;
          await saveCheckpoint(record);
          if(job.remoteTasks)delete job.remoteTasks[edit.key];
          await persist();
        }
        if(layer.batchWarning)job.warnings.push(edit.label+' · '+layer.batchWarning);
        await core.applyPatch(canvas,layer);
      }
      await saveCheckpoint(record);
      const folder=await directory.getDirectoryHandle(reviewFolder,{create:true});
      const {blob,warnings}=await core.exportReview(canvas,original);
      const name=job.id+'.png';
      await putProjectFile(folder,name,blob);
      job.warnings.push(...warnings);job.png=name;job.status='done';job.phase='complete';
      delete job.activeRegion;
      snapshots.delete(job.id);
    }

    async function renderAllJobs(id){
      return exclusive('批量修图',async()=>{
        if(!batch?.approved)throw new Error('请先确认 Skill');
        if(!id&&batch.jobs.some(job=>job.phase==='locate'&&!['ready','skipped'].includes(job.status))){
          throw new Error('请先完成定位，并对不明确的图片填写纠正或选择跳过');
        }
        await core.runQueue(batch.jobs,job=>id?job.id===id&&job.phase==='render'&&job.status==='error':job.status==='ready',
          job=>renderJob(job),{
            changed:async job=>{delete job.activeRegion;await persist();notify()},cancelled:()=>pause
          });
      });
    }

    async function projectHandle(job){
      const root=await directory.getDirectoryHandle(projectFolder);
      return root.getDirectoryHandle(job.id);
    }
    async function previewJob(job){
      const file=job.png
        ? await (await projectFileHandle(directory,reviewFolder+'/'+job.png)).getFile()
        : await (await projectFileHandle(directory,job.original)).getFile();
      return readFile(file);
    }
    async function sampleImages(){
      if(!batch?.samples)return [];
      const sources=await Promise.all([
        loadAsset(directory,batch.samples.before),loadAsset(directory,batch.samples.after)
      ]);
      const images=await Promise.all(sources.map(async src=>core.preview(await core.loadImage(src),640)));
      const [original]=images, ctx=original.getContext('2d');
      for(const rule of batch.skill?.rules||[]){
        for(const polygon of rule.sampleRegions){
          ctx.beginPath();
          polygon.forEach(({x,y},index)=>ctx[index?'lineTo':'moveTo'](x*original.width,y*original.height));
          ctx.closePath();
          ctx.strokeStyle='#73afff';ctx.lineWidth=2;ctx.stroke()
        }
      }
      return images.map(canvas=>canvas.toDataURL('image/jpeg',.9));
    }

    async function sampleSources(){
      if(!batch?.samples)return null;
      const [before,after]=await Promise.all([
        loadAsset(directory,batch.samples.before),loadAsset(directory,batch.samples.after)
      ]);
      return {before,after};
    }
    async function jobThumbnails(){
      if(!batch)return [];
      return Promise.all(batch.jobs.map(async job=>{
        try{
          const image=await core.loadImage(await loadAsset(directory,job.original));
          return {id:job.id,src:core.preview(image,240).toDataURL('image/jpeg',.82)};
        }catch(error){return null}
      }));
    }
    function reset(){
      if(busy)throw new Error('正在'+busy);
      setBatch(null,null);
    }

    return {
      create,addJobs,open,learn,approve,locateAll,correct,skip,renderAllJobs,projectHandle,previewJob,sampleImages,
      sampleSources,jobThumbnails,reset,
      requestPause:()=>{pause=true;notify()}, state:()=>({batch,directory,busy,pause,active,deferred})
    };
  }

  globalThis.AIPhotoBatchWorkbench = {createController,analyzeVision,generateEdit};
}());
