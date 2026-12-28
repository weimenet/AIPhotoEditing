/* Persistent batch jobs, provider adapters, and the workbench panel. */
(function () {
  'use strict';

  const core=AIPhotoBatchEdit, retouch=AIPhotoBatchRetouch, subjects=AIPhotoBatchSubject;
  const manifestName='批次.json', skillName='修图 Skill.json', projectFolder='工程', reviewFolder='审查 JPG', legacyReviewFolder='审查 PNG';
  // 历史批次成片仍为 PNG，新成片统一 JPG。
  const reviewPath=name=>name.endsWith('.png')?legacyReviewFolder+'/'+name:reviewFolder+'/'+name;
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
    const locate=name==='retouch_regions'||name==='outfit_target'||name==='outfit_review';
    const stage=locate?'locate':'sample';
    const label=({outfit_target:'底图分析',outfit_review:'换装审查',outfit_references:'参考组分析'})[name]||(locate?'待修图分析':'样图分析');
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

  async function generateEdit({edit,source,width,height,outline,references=[],imageSize}, label, onTask, resumeTaskId, origin='') {
    const config=loadConfig();
    if(!config.imageUrl||!config.imageKey)throw new Error('请先在 API 设置配置生图接口');
    const prompt=edit.taskPrompt||[
      edit.prompt,
      '图 1 是完整底图。请直接在图 1 整张底图上完成上述修图，不要分离主体、背景或输出透明图层。保持相同的画幅比例、构图、像素对应位置、镜头、人物身份、姿态、服装与光线，输出完整画幅的不透明成片。',
      references.length?'图 2 起是供本次指令使用的参考图。保持图 1 的像素坐标与画幅。':'',
      '目标部位在整张图上的大致范围（归一化坐标，x 向右、y 向下，仅用于定位，不是硬边界）：'+JSON.stringify(outline),
      '按修图动机和目标幅度直接修改目标部位；允许新轮廓超出旧轮廓，并自然补全旧轮廓露出的背景，不要为了保守而缩小修改幅度。',
      '目标部位以外不需要修改的画面、衣料纹理和图案保持原样。不要在成图上画标记，也不要把任何区域变为透明。'
    ].filter(Boolean).join('\n');
    const payload={model:config.imageModel||'nano-banana-3',image:[source,...references],prompt};
    return withGenerationTask(label,async task=>{
      const [result]=await generateImagesWithTask(config,payload,task,label,1,{onTask,resumeTaskId,imageSize});
      return {...result,prompt}
    },{owner:edit.outfit?'outfit':'batch',origin});
  }

  // 第一个版本沿用旧批次路径，后续每次独立生成都使用新的工程和 PNG。
  const runName=(job,index=job.history?.length||0)=>index?job.id+'--v'+(index+1):job.id;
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
      if(job.subjectAssets!==undefined){
        if(!Array.isArray(job.subjectAssets))throw new Error('批次主体素材列表无效');
        for(const asset of job.subjectAssets){
          if(!asset||typeof asset.subject!=='string')throw new Error('批次主体无效');
          for(const key of ['foreground','background']){
            if(asset[key]&&!/^主体素材\/[a-f0-9-]{36}\.png$/i.test(asset[key].path))throw new Error('批次主体素材路径无效');
          }
        }
      }
      if(job.history!==undefined&&!Array.isArray(job.history))throw new Error('批次历史版本无效');
      [...(job.history||[]),job].forEach((entry,index)=>{
        if(!entry)throw new Error('批次成片路径无效');
        if(entry.review===undefined&&entry.png!==undefined)entry.review=entry.png;
        if(entry.png!==undefined)delete entry.png;
        const expected=runName(job,index);
        if(entry.review&&entry.review!==expected+'.jpg'&&entry.review!==expected+'.png')throw new Error('批次成片路径无效');
      });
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
    if(data.analysis)data.analysis=retouch.validateSkill(data.analysis);
    if(data.skillHistory!==undefined){
      if(!Array.isArray(data.skillHistory))throw new Error('批次规则历史无效');
      for(const entry of data.skillHistory){
        entry.skill=retouch.validateSkill(entry.skill);
        if(entry.analysis)entry.analysis=retouch.validateSkill(entry.analysis);
      }
    }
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
    const projectId=batch.id+'-'+runName(job);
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
    let locationReference=null,locationReferencePromise=null,generationPair=null,generationPairPromise=null;
    let persistChain=Promise.resolve();
    const notify=()=>update();
    const setBatch=(next,record)=>{
      directory=next;batch=record;
      snapshots.clear();deferred.clear();
      locationReference=null;locationReferencePromise=null;generationPair=null;generationPairPromise=null;
      notify();
    };
    async function persist(changes={}){
      // 并行任务完成时都会更新同一份清单，串行化 revision 检查与写入，避免互相覆盖。
      const task=async()=>{
        const disk=await readJson(directory,manifestName);
        if(disk.revision!==batch.revision)throw new Error('此批次已在其他窗口更新，请重新打开批次');
        const saved={...batch,...changes,revision:batch.revision+1,updatedAt:new Date().toISOString()};
        await putProjectFile(directory,manifestName,JSON.stringify(saved,null,2));
        Object.assign(batch,saved);
      };
      const next=persistChain.catch(()=>{}).then(task);
      persistChain=next.catch(()=>{});
      return next;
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
        if(!batch?.samples)throw new Error('当前批次没有样图，无法重新分析');
        const guidance=String(instructions??batch.instructions).slice(0,1000);
        const [before,after]=await Promise.all([
          loadAsset(directory,batch.samples.before),loadAsset(directory,batch.samples.after)
        ]);
        const images=await Promise.all([core.loadImage(before),core.loadImage(after)]);
        const skill=await retouch.learn(...images,guidance,analyze);
        // 已确认批次只返回草稿，直到用户确认新规则才切换执行版本。
        if(!batch.approved)await persist({skill,analysis:skill,instructions:guidance});
        return skill;
      });
    }

    function freshJob(job,plan){
      const {id,name,original,created,corrections,review,checkpoint,finishedAt}=job;
      const history=[...(job.history||[])];
      if(review||checkpoint)history.push({review,checkpoint,finishedAt,warnings:[...(job.warnings||[])],archivedAt:Date.now()});
      return {id,name,original,created,history,corrections:corrections||[],phase:'locate',pipeline:'direct',
        ...(plan?{plan,status:'ready'}:{status:job.status==='skipped'?'skipped':'pending'})};
    }
    async function restartJobs(select,keepPlan,changes={}){
      const jobs=batch.jobs.map(job=>{
        if(!select(job))return job;
        const reusable=changes.skill&&['done','ready'].includes(job.status)&&
          retouch.reusePlan(job.plan,batch.skill,changes.skill);
        return freshJob(job,keepPlan?job.plan:reusable);
      });
      const previous=batch.jobs;
      await persist({...changes,jobs});
      jobs.forEach((job,index)=>{
        if(job!==previous[index]){snapshots.delete(job.id);deferred.delete(job.id)}
      });
      notify();
    }
    // 回退不调用生图：把旧版本工程与成片复制为新的当前版本，原当前版本继续留在历史中。
    async function rollback(id,index){
      return exclusive('回退历史版本',async()=>{
        const job=batch?.jobs.find(item=>item.id===id);
        if(!job)throw new Error('找不到待修图片');
        if(job.status!=='done')throw new Error('请等待当前版本完成后再回退');
        if(!Number.isInteger(index)||index<0||index>=(job.history||[]).length)throw new Error('找不到要回退的历史版本');
        const entry=job.history[index];
        if(!entry?.review||!entry.checkpoint)throw new Error('该历史版本缺少成片或工程，无法回退');
        const oldReviewHandle=await exists(()=>projectFileHandle(directory,reviewPath(entry.review)));
        const projectsRoot=await directory.getDirectoryHandle(projectFolder,{create:true});
        const oldFolder=await exists(()=>projectsRoot.getDirectoryHandle(runName(job,index)));
        if(!oldReviewHandle||!oldFolder)throw new Error('历史版本文件不完整，无法回退');
        const oldSnapshot=await readProjectFolder(oldFolder);
        const history=[...(job.history||[])];
        if(job.review||job.checkpoint)history.push({review:job.review,checkpoint:job.checkpoint,
          finishedAt:job.finishedAt,warnings:[...(job.warnings||[])],archivedAt:Date.now()});
        job.history=history;
        const name=runName(job);
        const oldFile=await oldReviewHandle.getFile();
        let blob=oldFile;
        if(!/\.jpe?g$/i.test(entry.review)){
          const image=await core.loadImage(await readFile(oldFile));
          const canvas=core.createCanvas(image.naturalWidth,image.naturalHeight);
          canvas.getContext('2d').drawImage(image,0,0);
          blob=(await core.exportReview(canvas,await loadAsset(directory,job.original))).blob;
        }
        oldSnapshot.projectId=batch.id+'-'+name;oldSnapshot.savedAt=new Date().toISOString();
        const newFolder=await projectsRoot.getDirectoryHandle(name,{create:true});
        await writeProjectFolder(oldSnapshot,projectsRoot,{folder:newFolder});
        const reviews=await directory.getDirectoryHandle(reviewFolder,{create:true});
        await putProjectFile(reviews,name+'.jpg',blob);
        Object.assign(job,{review:name+'.jpg',status:'done',phase:'complete',error:'',checkpoint:true,
          finishedAt:entry.finishedAt||Date.now(),warnings:[...(entry.warnings||[])]});
        delete job.activeRegion;delete job.remoteTasks;
        snapshots.delete(job.id);deferred.delete(job.id);
        await persist();notify();
        return name+'.jpg';
      });
    }
    async function approve(skill,{revise=false,analysis,instructions}={}){
      return exclusive('保存 Skill',async()=>{
        if(!batch||!!batch.approved!==revise)throw new Error('请重新检查批次的确认状态');
        const valid=retouch.validateSkill(skill);
        const changes={skill:valid,approved:true,analysis:analysis||batch.analysis||batch.skill,
          instructions:instructions??batch.instructions};
        await putProjectFile(directory,skillName,JSON.stringify(valid,null,2));
        if(revise){
          changes.skillHistory=[...(batch.skillHistory||[]),{skill:batch.skill,analysis:batch.analysis,
            instructions:batch.instructions,archivedAt:Date.now()}];
          await restartJobs(()=>true,false,changes);
        }else await persist(changes);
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
        if(!locationReferencePromise)locationReferencePromise=(async()=>{
          const sample=await loadAsset(directory,batch.samples.after);
          return core.preview(await core.loadImage(sample),960).toDataURL('image/jpeg',.9)
        })();
        locationReference=await locationReferencePromise;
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
        await core.runQueue([job],()=>true,()=>locateJob(job,action.correction),{priority:true,changed:async()=>{await persist();notify()}});
      }
    }

    async function locateAll({restart=false,id,correction}={}){
      return exclusive('逐张分析待修图',async()=>{
        if(!batch?.approved)throw new Error('请先确认 Skill');
        if(id){
          await restartJobs(job=>job.id===id,false);
          const job=batch.jobs.find(item=>item.id===id);
          if(!job)throw new Error('找不到待修图片');
          if(correction!==undefined)job.corrections=correction.trim()?[correction.trim().slice(0,1500)]:[];
        }else if(restart)await restartJobs(job=>job.status!=='skipped',false);
        await core.runQueue(batch.jobs,job=>(id?job.id===id:job.status==='pending')&&!deferred.has(job.id),job=>locateJob(job),{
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
        priority:true,changed:async()=>{await persist();notify()}
      }));
    }

    async function skip(id){
      const job=batch?.jobs.find(item=>item.id===id);
      if(!job||job.phase!=='locate'||!['pending','ready','uncertain','error'].includes(job.status))return;
      if(busy==='逐张分析待修图'){deferred.set(id,{skip:true});notify();return;}
      return exclusive('跳过图片',async()=>{job.status='skipped';await persist()});
    }

    async function openCheckpoint(job,src,image,{fresh=false}={}){
      const root=await directory.getDirectoryHandle(projectFolder,{create:true});
      const folder=await root.getDirectoryHandle(runName(job),{create:true});
      const old=await exists(()=>folder.getFileHandle(PROJECT_FILE))?await readProjectFolder(folder):null;
      if(old?.project)AIPhotoProjectStorage.repairLayerIds(old.project);
      const record={
        root,folder,job,src,width:image.naturalWidth,height:image.naturalHeight,
        layers:fresh?[]:old?.project.layers.filter(layer=>!layer.sourceImage).reverse()||[]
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

    // 只用未标注的整幅样张。先核对两张均可读，避免拆分后才发现缺图。
    async function generationReferences(){
      if(!batch.samples)return [];
      if(!generationPair){
        if(!generationPairPromise)generationPairPromise=Promise.all(['before','after'].map(async side=>{
          const image=await core.loadImage(await loadAsset(directory,batch.samples[side]));
          return core.preview(image,1536).toDataURL('image/jpeg',.92);
        })).then(result=>{generationPair=result;return result},error=>{
          generationPairPromise=null;
          throw new Error('无法读取修前、修后样张，请检查批次的「修前修后样图」目录。'+error.message);
        });
        await generationPairPromise;
      }
      return generationPair;
    }
    function groupPolygon(group){
      const boxes=(group.regions||[]).map(region=>core.inspectPolygon(region.polygon)).filter(Boolean);
      if(!boxes.length)throw new Error('主体修改范围无效');
      const left=Math.min(...boxes.map(box=>box.left)),top=Math.min(...boxes.map(box=>box.top));
      const right=Math.max(...boxes.map(box=>box.right)),bottom=Math.max(...boxes.map(box=>box.bottom));
      return [{x:left,y:top},{x:right,y:top},{x:right,y:bottom},{x:left,y:bottom}];
    }
    // 直接以完整底图生成，不再分离主体/背景。同一主体仍合并为一次修改，结果以差异蒙版回贴到当前画布。
    async function renderSubject(record,canvas,image,group){
      const {job,width:w,height:h}=record;
      const key='direct-'+group.key;
      const edit={...group,key:group.key,label:group.subject+' · 综合修图',method:'generate',
        polygon:groupPolygon(group),prompt:'',step:'direct'};
      const existing=record.layers.find(layer=>layer.batchRole==='result'&&layer.batchRegion?.key===edit.key);
      if(existing){
        if(existing.batchWarning)job.warnings.push(existing.batchWarning);
        await core.applyPatch(canvas,existing);
        return;
      }
      const pending=job.remoteTasks?.[key];
      const pair=await generationReferences();
      const taskPrompt=subjects.promptFor(edit,'direct',pair.length===2);
      edit.taskPrompt=taskPrompt;
      job.activeRegion=edit.label+(pending?'（继续查询）':'');notify();
      let patch;
      try{
        patch=await core.makePatch(canvas,edit,{
          references:pending?[]:pair,
          generate:request=>generate(request,job.name+' · '+edit.label,async task=>{
            job.remoteTasks={...job.remoteTasks,[key]:{...task,taskPrompt}};await persist();
          },pending,directory?.name||'')
        });
      }catch(error){
        if(error.candidate?.src){
          record.layers.push(rejectedLayer(edit,error.candidate,job));
          record.dirty=true;
          delete job.remoteTasks?.[key];
          await saveCheckpoint(record);
        }
        if(error.terminalGeneration)delete job.remoteTasks?.[key];
        throw error;
      }
      delete job.remoteTasks?.[key];
      const layer=core.patchLayer(patch,edit,w,h,'patch-'+edit.key);
      layer.batchRole='result';
      record.layers.push(layer);
      record.dirty=true;
      await saveCheckpoint(record);
      await persist();
      if(layer.batchWarning)job.warnings.push(layer.batchWarning);
      await core.applyPatch(canvas,layer);
    }
    async function renderJob(job){
      const legacy=!!job.pipeline&&job.pipeline!=='direct';
      job.pipeline='direct';
      if(legacy){
        // 旧版拆分/按区域检查点不再复用；待完成图片按新的直接生成流程从底图重新开始。
        delete job.remoteTasks;delete job.subjectAssets;delete job.assets;job.edit=null;job.checkpoint=false;
        snapshots.delete(job.id);
      }
      if(job.remoteTasks)for(const key of Object.keys(job.remoteTasks))if(!key.startsWith('direct-'))delete job.remoteTasks[key];
      active=job.id;job.status='working';job.phase='render';job.error='';
      await persist();notify();
      const original=await loadAsset(directory,job.original), image=await core.loadImage(original);
      const record=snapshots.get(job.id)||await openCheckpoint(job,original,image,{fresh:legacy});
      const canvas=core.createCanvas(record.width,record.height);
      canvas.getContext('2d').drawImage(image,0,0);
      const order=region=>region.scope==='global'?0:region.method==='generate'?2:1;
      const regions=[...(job.plan?.regions||[])].sort((a,b)=>order(a)-order(b));
      job.warnings=[];
      if(!job.checkpoint)await saveCheckpoint(record);
      for(const edit of subjects.colorEdits(regions)){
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
              },job.remoteTasks?.[edit.key],directory?.name||'')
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
      for(const group of subjects.groupEdits(regions)){
        if(pause){
          job.status='ready';return
        }
        if(record.dirty)await saveCheckpoint(record);
        await renderSubject(record,canvas,image,group);
      }
      await saveCheckpoint(record);
      const folder=await directory.getDirectoryHandle(reviewFolder,{create:true});
      const {blob,warnings}=await core.exportReview(canvas,original);
      const name=runName(job)+'.jpg';
      await putProjectFile(folder,name,blob);
      job.warnings.push(...warnings);job.review=name;job.status='done';job.phase='complete';job.finishedAt=Date.now();
      delete job.activeRegion;
      snapshots.delete(job.id);
    }

    async function renderAllJobs(id,{restart=false}={}){
      return exclusive('批量修图',async()=>{
        if(!batch?.approved)throw new Error('请先确认 Skill');
        if(!restart&&!id&&batch.jobs.some(job=>job.phase==='locate'&&!['ready','skipped'].includes(job.status))){
          throw new Error('请先完成定位，并对不明确的图片填写纠正或选择跳过');
        }
        const targets=batch.jobs.filter(job=>{
          if(id&&job.id!==id)return false;
          if(restart)return job.status==='done'&&job.plan;
          return job.status==='ready'||(id&&job.phase==='render'&&job.status==='error');
        });
        const ids=new Set(targets.map(job=>job.id));
        const selected=job=>ids.has(job.id);
        if(restart)await restartJobs(selected,true);
        await core.runQueue(batch.jobs,selected,renderJob,{
          changed:async job=>{delete job.activeRegion;await persist();notify()},cancelled:()=>pause
        });
      });
    }

    async function projectHandle(job,index){
      const root=await directory.getDirectoryHandle(projectFolder);
      return root.getDirectoryHandle(runName(job,index));
    }
    async function previewFile(job,original=false){
      const path=job.review&&!original?reviewPath(job.review):job.original;
      return (await projectFileHandle(directory,path)).getFile();
    }
    async function previewJob(job){
      return readFile(await previewFile(job));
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
    async function flush(){
      if(!batch||busy)return 0;
      let saved=0;
      for(const record of snapshots.values()){
        if(record.dirty){await saveCheckpoint(record);saved++}
      }
      if(saved)await persist();
      return saved
    }

    return {
      create,addJobs,open,learn,approve,rollback,locateAll,correct,skip,renderAllJobs,projectHandle,previewJob,sampleImages,
      previewFile,sampleSources,jobThumbnails,reset,flush,
      requestPause:()=>{pause=true;core.tickScheduler();notify()}, state:()=>({batch,directory,busy,pause,active,deferred})
    };
  }

  globalThis.AIPhotoBatchWorkbench = {createController,analyzeVision,generateEdit,projectCheckpoint,loadAsset,exists};
}());
