// 无头 Chrome 集成测试：在真实浏览器里加载 prepare 后的 app/index.html，
// 注入与 Rust 命令同语义的 window.__TAURI__ mock（内存文件系统），验证：
//   Phase A 主页面：桌面桥接启动 → 导入图片 → 保存项目（原图/清单落进“原生”目录）→
//                   新建空项目 → 从项目文件夹重新打开 → 导出文件走保存对话框。
//   Phase B 安装向导：首次运行 index.html → 自动跳转 setup.html → 逐步点击到完成 →
//                   走 native_finish_setup → 回到 index.html 正常初始化。
//
// 运行：node tests/chrome-integration.mjs   （需要本机 Chrome；可用 CHROME_PATH 覆盖）
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '..', 'app');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const DEBUG_PORT = Number(process.env.CHROME_DEBUG_PORT || 9333);
const SCREENSHOT_DIR = path.resolve(HERE, '..', '.cache', 'screenshots');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
function check(condition, message, extra) {
  results.push({ ok: !!condition, message });
  console.log((condition ? 'PASS ' : 'FAIL ') + message + (extra !== undefined ? '  ' + JSON.stringify(extra) : ''));
}
function fatal(message, detail) {
  console.error('FATAL ' + message + (detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''));
  process.exitCode = 1;
}

function jpegMetadataFixture() {
  const artist = Buffer.from('Original photographer\0');
  const captured = Buffer.from('2024:06:07 11:22:33\0');
  const exifDirectory = 50;
  const artistOffset = 68;
  const capturedOffset = artistOffset + artist.length;
  const exif = Buffer.alloc(capturedOffset + captured.length);
  exif.write('II');
  exif.writeUInt16LE(42, 2);
  exif.writeUInt32LE(8, 4);
  exif.writeUInt16LE(3, 8);
  exif.writeUInt16LE(0x0112, 10);
  exif.writeUInt16LE(3, 12);
  exif.writeUInt32LE(1, 14);
  exif.writeUInt16LE(6, 18);
  exif.writeUInt16LE(0x013b, 22);
  exif.writeUInt16LE(2, 24);
  exif.writeUInt32LE(artist.length, 26);
  exif.writeUInt32LE(artistOffset, 30);
  exif.writeUInt16LE(0x8769, 34);
  exif.writeUInt16LE(4, 36);
  exif.writeUInt32LE(1, 38);
  exif.writeUInt32LE(exifDirectory, 42);
  exif.writeUInt16LE(1, exifDirectory);
  exif.writeUInt16LE(0x9003, exifDirectory + 2);
  exif.writeUInt16LE(2, exifDirectory + 4);
  exif.writeUInt32LE(captured.length, exifDirectory + 6);
  exif.writeUInt32LE(capturedOffset, exifDirectory + 10);
  artist.copy(exif, artistOffset);
  captured.copy(exif, capturedOffset);
  const xmp = Buffer.from('http://ns.adobe.com/xap/1.0/\0' +
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" tiff:Orientation="6">' +
    '<dc:rights>Original copyright</dc:rights></rdf:Description></rdf:RDF></x:xmpmeta>');
  const segment = (marker, payload) => {
    const header = Buffer.from([255, marker, 0, 0]);
    header.writeUInt16BE(payload.length + 2, 2);
    return Buffer.concat([header, payload]);
  };
  return Buffer.concat([segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), exif])), segment(0xe1, xmp)]);
}

async function exerciseBatchRetouch(exifBase64) {
  const base=mk(120,80), paint=base.getContext('2d');
  paint.fillStyle='#7099bd';paint.fillRect(0,0,120,80);
  for(let y=8;y<75;y+=9)for(let x=9;x<112;x+=11){
    paint.fillStyle=(x+y)%3?'#547b9c':'#bd946e';
    paint.fillRect(x,y,3+(y%4),4+(x%3));
  }
  const jpeg=await new Promise(resolve=>base.toBlob(resolve,'image/jpeg',1));
  const exif=Uint8Array.from(atob(exifBase64),char=>char.charCodeAt(0));
  const makeSource=name=>new File([jpeg.slice(0,2),exif,jpeg.slice(2)],name,{type:'image/jpeg'});
  const before=new File([await AIPhotoBatchEdit.canvasBlob(base)],'before.png',{type:'image/png'});
  const sample=mk(102,68);
  sample.getContext('2d').drawImage(base,9,6,102,68,0,0,102,68);
  const after=new File([await AIPhotoBatchEdit.canvasBlob(sample)],'after.png',{type:'image/png'});
  const box=(x,y,w,h)=>[{x,y},{x:x+w,y},{x:x+w,y:y+h},{x,y:y+h}];
  const regions=[
    {polygon:box(.1,.15,.45,.45),instruction:'缩小头部并优化头肩比'},
    {polygon:box(.62,.6,.16,.16),instruction:'修右侧肩线'}
  ];
  const makeTarget=(status,items,reason='')=>({
    summary:reason,targets:[
      {ruleId:'edit-1',status,confidence:status==='uncertain'?.6:.95,reason,regions:items},
      {ruleId:'edit-2',status:'apply',confidence:.98,reason:'原图局部皮肤可见',
        regions:[{polygon:box(.24,.62,.13,.1),instruction:'适度提亮与减黄'}]}
    ]
  });
  let located=0, learnAttachments=0, firstRegionalCalls=0, resumed=false, otherGenerated=0, fullImageSent=true;
  const analysisLog=[];
  const provider={
    analyze:async request=>{
      if(request.name==='retouch_recipe'){
        learnAttachments=request.images.length;
        analysisLog.push('sample:'+request.images.length);
        return {title:'测试修图 Skill', summary:'样图中有两个局部修法', rules:[{
          label:'肩线修型',targetPart:'人物 / 上装 / 肩线',intent:'优化肩部廓形，让直角肩更利落',target:'模特肩部',
          before:'圆肩线',method:'generate',instruction:'把肩线改直并向外舒展',magnitude:'中等：肩宽相对头宽增加约 3%–5%',
          expected:'保留原有光影的直角肩',protect:'保留面料纹理',scope:'local',targetColor:'',colorSamples:[],
          lightness:0,a:0,b:0
        },{
          label:'肤色祛黄',targetPart:'人物 / 露出的皮肤',intent:'提亮肤色并减轻偏黄',target:'露出的皮肤',
          before:'偏黄',method:'adjust-color',instruction:'提亮并轻微减黄',magnitude:'轻微',
          expected:'保留本图明暗层次',protect:'纹理自然',scope:'local',targetColor:'',colorSamples:[],
          lightness:8,a:0,b:-8
        }]};
      }
      located++;
      analysisLog.push('locate:'+request.images.length);
      if(located<=2)return makeTarget('uncertain',[],'有两个相似边缘，无法直接定位');
      if(located===3)return makeTarget('apply',[regions[0]]);
      if(!request.prompt.includes('明确右边'))return makeTarget('uncertain',[],'仍需要说明可见部位');
      return makeTarget('apply',regions);
    },
    generate:async(request,label,onTask,resume)=>{
      const source=await AIPhotoBatchEdit.loadImage(request.source);
      if(request.crop||source.naturalWidth!==80||source.naturalHeight!==120)fullImageSent=false;
      if(label.startsWith('样图 一')&&request.edit.key==='edit-1-1')firstRegionalCalls++;
      if(label.startsWith('样图 一')&&request.edit.key==='edit-1-2'){
        if(!resume){
          await onTask({id:'saved-provider-task',model:'example',origin:'https://image.example'});
          throw new Error('模拟取回连接暂时失败');
        }
        resumed=resume.id==='saved-provider-task';
      }
      if(label.startsWith('样图三'))otherGenerated++;
      const generated=mk(source.naturalWidth,source.naturalHeight);
      const ctx=generated.getContext('2d');ctx.drawImage(source,0,0);
      ctx.fillStyle='#f03542';
      ctx.beginPath();
      request.outline.forEach((p,i)=>ctx[i?'lineTo':'moveTo'](p.x*generated.width,p.y*generated.height));
      ctx.closePath();ctx.fill();
      // 目标部位之外也画一块红色：生成不受限制，但回贴蒙版必须把它挡在外面。
      ctx.fillRect(2,100,10,10);
      const src=generated.toDataURL('image/png');
      return {src,image:await AIPhotoBatchEdit.loadImage(src),prompt:request.edit.prompt,
        info:{model:'example',taskId:resume?.id||'example-result',time:new Date().toISOString()}};
    }
  };
  let controller=AIPhotoBatchWorkbench.createController(provider);
  let batch=await controller.create(folderRoot,{before,after,files:[
    makeSource('样图 一 (1).jpg'),makeSource('样图二.jpg'),makeSource('样图三.jpg')
  ]});
  const folder=controller.state().directory;
  const skill=await controller.learn('');
  await controller.approve(skill);
  await controller.locateAll();
  const initial=batch.jobs.map(job=>job.status);
  await controller.correct(batch.jobs[0].id,'更上面一点');
  const stillUncertain=batch.jobs[0].status==='uncertain';
  await controller.correct(batch.jobs[0].id,'明确右边也一起修');
  let blocked=false;
  try{await controller.renderAllJobs()}catch(error){blocked=error.message.includes('跳过')}
  await controller.skip(batch.jobs[1].id);
  await controller.renderAllJobs();
  const beforeResume=batch.jobs.map(job=>job.status);
  const partial=await readProjectFolder(await controller.projectHandle(batch.jobs[0]));
  controller=AIPhotoBatchWorkbench.createController(provider);
  batch=await controller.open(folder);
  await controller.renderAllJobs(batch.jobs[0].id);
  const final=batch.jobs.map(job=>job.status);
  const output=await controller.previewJob(batch.jobs[0]);
  const actual=await AIPhotoBatchEdit.loadImage(output);
  const original=await AIPhotoBatchEdit.loadImage(await readFile(makeSource('same.jpg')));
  const pixel=(image,x,y)=>{
    const canvas=mk(image.naturalWidth,image.naturalHeight),ctx=canvas.getContext('2d');
    ctx.drawImage(image,0,0);
    return Array.from(ctx.getImageData(x,y,1,1).data);
  };
  const outside=pixel(actual,4,4).join(',')===pixel(original,4,4).join(',')&&pixel(actual,5,105).join(',')===pixel(original,5,105).join(',');
  const inside=pixel(actual,22,38);
  const bytes=await (await fetch(output)).arrayBuffer();
  const metadata=new TextDecoder().decode(bytes).includes('2024:06:07 11:22:33');
  const project=await controller.projectHandle(batch.jobs[0]);
  const completeProject=await readProjectFolder(project);
  const resumedLayer=completeProject.project.layers.find(layer=>layer.batchRegion?.key==='edit-1-2');
  const versions=resumedLayer.versions.length;
  const undo=completeProject.undo.entries.length;
  const historicalTask=resumedLayer.generationInfo.taskId;
  const originalId=completeProject.project.layers.find(layer=>layer.sourceImage)?.id||'';
  const legacy=validateProject({
    width:120,height:80,originalSrc:completeProject.project.originalSrc,elements:[],selectedLayerIds:['original-001-样图 一 (1)'],
    layers:[
      {id:'original-001-样图 一 (1)',name:'原图',src:completeProject.project.originalSrc},
      {id:'adjust-曲线 1',name:'曲线',type:'adjustment',clip:true,clipTarget:'original-001-样图 一 (1)'}
    ]
  });
  const legacyRepair=!/[^\w-]/.test(legacy.layers[0].id)&&legacy.layers[0].id===legacy.layers[1].clipTarget&&legacy.selectedLayerIds[0]===legacy.layers[0].id;
  await openProjectDirectory(project);
  const originalProjectPath=projectSession.folder.path;
  const localColor=state.layers.find(layer=>layer.batchRegion?.method==='adjust-color');
  state.selectedLayers=new Set([localColor.id]);
  renderProperties();
  $('#editBatchColor').click();
  $('#batchColor_lightness').value='14';
  $('#applyBatchColor').click();
  for(let i=0;i<80&&localColor.versions.at(-1).label!=='重新调色';i++)await new Promise(resolve=>setTimeout(resolve,20));
  const adjusted=localColor.batchRegion.lightness===14&&localColor.versions.at(-1).label==='重新调色';
  markDirty();
  const nestedSave=await saveProject(true)&&projectSession.folder.path===originalProjectPath;
  const savedRules=(await readProjectFolder(project)).project.batch.skill.rules.length;
  const savedSkill=(await readProjectFolder(project)).project.batch.skill;
  const semantic=savedSkill.version===2&&skill.rules.every(rule=>rule.targetPart&&rule.intent&&rule.magnitude);
  const relaxed=window.AIPhotoBatchRetouch.validatePlan({summary:'',targets:[
    {ruleId:'edit-1',status:'apply',confidence:.9,reason:'',regions:[{polygon:box(0,0,1,1),instruction:'整体缩头'}]},
    {ruleId:'edit-2',status:'absent',confidence:.9,reason:'无',regions:[]}
  ]},skill,{width:120,height:80});
  const envelopeRelaxed=relaxed.regions.length===1&&relaxed.issues.length===0&&/修图动机/.test(relaxed.regions[0].prompt);
  return {
    learnAttachments,analysisLog,fullImageSent,semantic,envelopeRelaxed,
    staged:analysisLog[0]==='sample:'+learnAttachments&&analysisLog.slice(1,4).join(',')==='locate:1,locate:1,locate:1'&&analysisLog.slice(1).every(entry=>/^locate:[12]$/.test(entry)),
    initial,stillUncertain,blocked,beforeResume,partialLayers:partial.project.layers.length,
    final,firstRegionalCalls,resumed,otherGenerated,outside,inside,metadata,versions,undo,historicalTask,nestedSave,savedRules,adjusted,
    originalId,legacyRepair,
    files:[...window.__mock.files.keys()].filter(path=>path.startsWith(folder.path)&&path.includes('/审查 PNG/')).length,
    width:actual.naturalWidth,height:actual.naturalHeight
  };
}

async function exerciseGenerationResume() {
  const originalFetch=window.fetch, originalTimer=window.setTimeout;
  const canvas=mk(20,20), ctx=canvas.getContext('2d');
  ctx.fillStyle='#48a';ctx.fillRect(0,0,20,20);
  const src=canvas.toDataURL('image/png'), origin='https://grsaiapi.com';
  const api=origin+'/v1/api/generate', resultUrl=origin+'/v1/api/result?id=mock-task';
  let posts=0, polls=0, uploadedRatio='', taskInfo=null;
  const config={imageUrl:api,imageKey:'test-key',imageModel:'test-model'};
  const payload={model:config.imageModel, image:[src], prompt:'测试局部生成', aspectRatio:'4:3'};
  window.setTimeout=(callback,delay,...args)=>originalTimer(callback,delay===2000?0:delay,...args);
  window.fetch=(url,options)=>{
    if(String(url)===api){
      posts++;uploadedRatio=JSON.parse(options.body).aspectRatio;
      return Promise.resolve(Response.json({id:'mock-task',status:'queued'}));
    }
    if(String(url)===resultUrl){
      polls++;
      return Promise.resolve(polls===1
        ?Response.json({message:'temporarily unavailable'},{status:503})
        :Response.json({status:'success',results:[{b64_json:src.split(',')[1]}]}));
    }
    return originalFetch(url,options);
  };
  try{
    let transient=false;
    try{await postImageGeneration(config,payload,{model:'test-model'},1,{onTask:task=>{taskInfo=task}})}
    catch(error){transient=!error.terminalGeneration && error.message.includes('temporarily unavailable')}
    const result=await postImageGeneration(config,payload,{model:'test-model'},1,{resumeTaskId:taskInfo});
    return {posts,polls,uploadedRatio,transient,taskId:result.info.taskId,resultCount:generationImageValues(result.data).length};
  }finally{
    window.fetch=originalFetch;
    window.setTimeout=originalTimer;
  }
}

async function exercisePortableStorage() {
  await newProject();
  const make=(color)=>{
    const canvas=mk(28,25),ctx=canvas.getContext('2d');
    ctx.fillStyle=color;ctx.fillRect(0,0,28,25);
    return canvas.toDataURL('image/png');
  };
  const original=make('#308fc0'), mask=make('#fff'), auxiliary=make('#883719');
  await handleFiles([new File([await (await fetch(original)).blob()],'portable.png',{type:'image/png'})]);
  const layer=state.layers[0], originalRoot=folderRoot;
  layer.mask=mask;
  layer.featureFuture={maskAtlas:[{preview:auxiliary}],aPlainPath:'生成图/preview.png'};
  state.projectExtensions={futureTool:{preview:auxiliary,gain:14}};
  state.projectFields={unknownRoot:{data:auxiliary}};
  captureHistory();
  layer.featureFuture.changed=true;
  addHistory('模拟新功能');
  const {manifest,writes}=await encodeDiskProject(projectSnapshot());
  const count=Object.keys(manifest.assets).length;
  const lookup=source=>writes.get(source);
  const restored=await decodeDiskProject(manifest,lookup);
  const fullRoundTrip=restored.project.extensions.futureTool.preview===auxiliary&&
    restored.project.unknownRoot.data===auxiliary&&
    restored.project.layers[0].featureFuture.maskAtlas[0].preview===auxiliary&&
    restored.project.layers[0].featureFuture.aPlainPath==='生成图/preview.png'&&
    restored.undo.entries.at(-1).before.layers[0].featureFuture.maskAtlas[0].preview===auxiliary&&
    restored.project.layers[0].mask===mask;

  // Exercise the layout written by builds that used no asset index.
  const legacy=structuredClone(manifest);
  delete legacy.assetRefs;
  const reopenedLegacy=await decodeDiskProject(legacy,lookup);
  const legacyOk=reopenedLegacy.project.originalSrc===original&&reopenedLegacy.project.layers[0].mask===mask;

  window.__mock.failNextManifest=true;
  await saveProject(true);
  const failedFolder=projectSession.folder;
  const draftRecord=await projectStore('readonly',store=>store.get(SAVE_KEY));
  const recovered=await readDraft(draftRecord);
  const draftOk=!!draftRecord.manifest&&draftRecord.blobs.length===count&&
    recovered.project.extensions.futureTool.preview===auxiliary;
  const failureNotBlank=$('#recoverAsZip')!==null;
  closeModal();
  const saved=await saveProject(true);
  const retriedSameFolder=saved&&projectSession.folder.path===failedFolder.path;
  const disk=await readProjectFolder(failedFolder);
  const diskOk=disk.project.layers[0].featureFuture.maskAtlas[0].preview===auxiliary;
  await openProjectDirectory(failedFolder);
  const resaved=projectSnapshot().project;
  const unknownRetained=resaved.unknownRoot.data===auxiliary&&resaved.extensions.futureTool.preview===auxiliary;

  await newProject();
  await loadProject(recovered);
  folderRoot=null;
  window.__mock.pickResult=null;
  const before=window.__mock.opened.length;
  window.__mock.saveResult='/mock/exports/portable-without-folder.zip';
  await exportProjectZip();
  const file=window.__mock.files.get('/mock/exports/portable-without-folder.zip');
  const zip=file&&await readProjectZip(new File([file.bytes],'portable.zip'));
  const zipOk=!!zip&&zip.snapshot.project.unknownRoot.data===auxiliary&&!projectSession.folder&&before===window.__mock.opened.length;
  folderRoot=originalRoot;
  const panel=window.AIPhotoBatchPanel;
  try{
    delete window.AIPhotoBatchPanel;
    $('#batchRetouchBtn').click();
    var showsMissingScript=$('#modal h2')?.textContent==='暂时无法打开批量修图';
  }finally{window.AIPhotoBatchPanel=panel;closeModal();}
  return {
    count,assetRefs:manifest.assetRefs.length,manifestContainsNoImageData:!JSON.stringify(manifest).includes('data:image/'),
    fullRoundTrip,legacyOk,draftOk,failureNotBlank,retriedSameFolder,diskOk,unknownRetained,zipOk,showsMissingScript
  };
}

// ───────────────────────── 浏览器内的 mock（会被序列化注入） ─────────────────────────
function mockInstaller() {
  if (window.__AIPHOTO_MOCK__) return;
  window.__AIPHOTO_MOCK__ = true;
  const params = new URLSearchParams(location.search);
  let persistedDone = false;
  let persistedConfig = null;
  try { persistedDone = localStorage.getItem('__mockSetupCompleted') === '1'; } catch (error) { /* ignore */ }
  try { persistedConfig = JSON.parse(localStorage.getItem('__mockConfig') || 'null'); } catch (error) { /* ignore */ }
  const BOOT = {
    appVersion: '0.1.0', platform: 'macos', arch: 'arm64', pathSeparator: '/',
    config: persistedConfig || { analysisMode: 'key' },
    setupCompleted: persistedDone || params.get('mockready') === '1',
    forceSetup: false, firstRun: false,
    projectsRoot: (function () { try { return localStorage.getItem('__mockProjectsRoot') || '/mock/Pictures/AIPhotoEditing'; } catch (error) { return '/mock/Pictures/AIPhotoEditing'; } })(),
    defaultProjectsRoot: '/mock/Pictures/AIPhotoEditing',
    projectsRootError: null, configFile: '/mock/config.json'
  };

  function norm(p) {
    let s = String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/');
    if (s.length > 1) s = s.replace(/\/+$/, '');
    return s || '/';
  }
  function dirname(p) {
    const s = norm(p);
    const i = s.lastIndexOf('/');
    return i <= 0 ? '/' : s.slice(0, i);
  }
  function b64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function unb64(text) {
    const bin = atob(text);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  const m = {
    files: new Map(), dirs: new Set(['/', '/mock', '/mock/Pictures', '/mock/Pictures/AIPhotoEditing']),
    calls: [], opened: [], savedConfig: null, finishCalls: 0, pickResult: null, saveResult: null,
    codexReady: location.pathname !== '/setup.html'
  };
  function ensureParents(p) {
    let d = dirname(p);
    while (d && !m.dirs.has(d)) {
      m.dirs.add(d);
      if (d === '/') break;
      d = dirname(d);
    }
  }

  async function invoke(command, args) {
    args = args || {};
    m.calls.push([command, JSON.stringify(args).slice(0, 180)]);
    switch (command) {
      case 'native_boot': return JSON.parse(JSON.stringify(BOOT));
      case 'native_chatgpt_status': return { loggedIn: !!m.authorized, email: m.authorized ? 'studio@example.test' : null, pending: false };
      case 'native_chatgpt_authorize':
        if (!m.codexReady) throw 'AIPHOTO_CODEX_MISSING';
        m.authorized = true; return { pending: true };
      case 'native_chatgpt_models': return { models: [{ slug: 'test-vision', display_name: 'Test Vision' }] };
      case 'native_ensure_backend': return { ok: false, error: '集成测试未启动本机模型代理' };
      case 'native_check_dependencies': return {
        platform: 'macos', pythonReady: true, codexDetected: m.codexReady,
        items: [
          { id: 'python', label: 'Python 运行时', detail: '用于启动本机授权与模型代理服务。', ok: true, version: 'Python 3.12.16', path: '/runtime/python/bin/python3', required: false, manualUrl: 'https://www.python.org/downloads/', manualHint: '' },
          { id: 'codex', label: 'Codex CLI', detail: '用于浏览器授权与 GPT 分析。', ok: m.codexReady, version: null, path: null, required: false, manualUrl: 'https://github.com/openai/codex/releases', manualHint: '手动安装后点击重新检测。' },
          { id: 'backend', label: '本机授权服务脚本', detail: 'auth_service.py', ok: true, version: null, path: '/installer/backend/auth_service.py', required: true, manualUrl: '', manualHint: '' }
        ]
      };
      case 'native_install_dependencies': m.codexReady = true; return { ok: true, stdout: 'mock' };
      case 'native_stat': {
        const p = norm(args.path);
        return { exists: m.dirs.has(p) || m.files.has(p), isDir: m.dirs.has(p), isFile: m.files.has(p), size: m.files.has(p) ? m.files.get(p).bytes.length : 0 };
      }
      case 'native_read_dir': {
        const d = norm(args.path);
        if (!m.dirs.has(d)) throw new Error('AIPHOTO_NOT_FOUND');
        const children = new Map();
        const prefix = d === '/' ? '/' : d + '/';
        m.dirs.forEach((k) => {
          if (k === d || k.indexOf(prefix) !== 0) return;
          const rest = k.slice(prefix.length);
          if (rest) { const seg = rest.split('/')[0]; if (!children.has(seg)) children.set(seg, { name: seg, isDir: true, isFile: false }); }
        });
        m.files.forEach((v, k) => {
          if (k.indexOf(prefix) !== 0) return;
          const rest = k.slice(prefix.length);
          if (rest) { const seg = rest.split('/')[0]; if (!children.has(seg)) children.set(seg, { name: seg, isDir: false, isFile: true }); }
        });
        return Array.from(children.values());
      }
      case 'native_mkdir': {
        const p = norm(args.path);
        if (m.files.has(p)) throw new Error('AIPHOTO_ALREADY_EXISTS');
        m.dirs.add(p);
        ensureParents(p);
        return null;
      }
      case 'native_read_file': {
        const p = norm(args.path);
        if (!m.files.has(p)) throw new Error('AIPHOTO_NOT_FOUND');
        return b64(m.files.get(p).bytes);
      }
      case 'native_write_file': {
        const p = norm(args.path);
        if (m.dirs.has(p)) throw new Error('AIPHOTO_IO: is a directory');
        if(m.failNextManifest && p.endsWith('/项目.aiphoto.json') && args.data){
          m.failNextManifest=false;
          throw new Error('AIPHOTO_IO: simulated write failure');
        }
        ensureParents(p);
        m.files.set(p, { bytes: unb64(args.data || ''), mtime: Date.now() });
        return null;
      }
      case 'native_save_config': {
        m.savedConfig = JSON.parse(args.config); BOOT.config = JSON.parse(args.config);
        try { localStorage.setItem('__mockConfig', args.config); } catch (error) { /* ignore */ }
        return { ok: true };
      }
      case 'native_set_projects_root': {
        const p = norm(args.path); m.dirs.add(p); ensureParents(p); BOOT.projectsRoot = p;
        return { ok: true, projectsRoot: p };
      }
      case 'native_reset_projects_root': BOOT.projectsRoot = BOOT.defaultProjectsRoot; return { ok: true, projectsRoot: BOOT.projectsRoot };
      case 'native_finish_setup': {
        if (args.config) {
          BOOT.config = JSON.parse(args.config); m.savedConfig = BOOT.config;
          try { localStorage.setItem('__mockConfig', args.config); } catch (error) { /* ignore */ }
        }
        if (args.projectsRoot) { BOOT.projectsRoot = args.projectsRoot; try { localStorage.setItem('__mockProjectsRoot', args.projectsRoot); } catch (error) { /* ignore */ } }
        BOOT.setupCompleted = true; m.finishCalls += 1;
        try { localStorage.setItem('__mockSetupCompleted', '1'); localStorage.setItem('__mockFinishCalls', String((parseInt(localStorage.getItem('__mockFinishCalls') || '0', 10)) + 1)); } catch (error) { /* ignore */ }
        return { ok: true };
      }
      case 'native_close_ready': m.closeReady = (m.closeReady || 0) + 1; return null;
      default: throw new Error('unexpected command: ' + command);
    }
  }

  window.__mock = m;
  window.__TAURI__ = {
    core: { invoke: invoke },
    event: {
      listen: async (name, handler) => { (m.listeners = m.listeners || {})[name] = handler; return () => {}; }
    },
    dialog: {
      open: async () => m.pickResult,
      save: async () => m.saveResult
    },
    opener: { openUrl: async (url) => { m.opened.push(url); } }
  };
}

// ───────────────────────── 极简 CDP 客户端 ─────────────────────────
class CDP {
  constructor(url) {
    this.url = url; this.id = 0; this.pending = new Map(); this.events = []; this.ws = null;
  }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (event) => reject(new Error('websocket error: ' + (event.message || 'unknown'))), { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message || JSON.stringify(message.error)));
        else pending.resolve(message.result);
      } else {
        this.events.push(message);
      }
    });
  }
  send(method, params = {}, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('CDP timeout: ' + method));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, awaitPromise = true) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error('evaluate failed: ' + (details.exception && (details.exception.description || details.exception.value) || details.text));
    }
    return result.result && result.result.value;
  }
  async waitFor(expression, timeoutMs = 15000) {
    const started = Date.now();
    let lastError = null;
    while (Date.now() - started < timeoutMs) {
      try {
        if (await this.evaluate(expression)) return true;
      } catch (error) { lastError = error; }
      await sleep(120);
    }
    throw new Error('waitFor timeout: ' + expression + (lastError ? ' :: ' + lastError.message : ''));
  }
}

// ───────────────────────── 静态服务器 ─────────────────────────
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.json': 'application/json' };
function startServer() {
  const server = http.createServer((request, response) => {
    try {
      const urlPath = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const file = path.resolve(APP, relative);
      if (!file.startsWith(APP)) { response.statusCode = 403; response.end('forbidden'); return; }
      const data = fs.readFileSync(file);
      response.setHeader('Content-Type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
      response.end(data);
    } catch (error) { response.statusCode = 404; response.end('not found'); }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function launchChrome(profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    '--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--remote-allow-origins=*',
    `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--disable-extensions', '--disable-background-networking', '--hide-scrollbars', '--window-size=1440,900',
    'about:blank'
  ];
  const child = spawn(CHROME, args, { stdio: 'ignore', windowsHide: true });
  child.on('error', (error) => fatal('chrome spawn error', error.message));
  let wsUrl = null;
  for (let i = 0; i < 100 && !wsUrl; i++) {
    await sleep(200);
    try {
      const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      const page = list.find((target) => target.type === 'page');
      if (page) wsUrl = page.webSocketDebuggerUrl;
    } catch (error) { /* not ready */ }
  }
  if (!wsUrl) throw new Error('Chrome DevTools endpoint did not appear');
  return { child, wsUrl };
}

function consoleErrors(cdp) {
  const output = [];
  for (const event of cdp.events) {
    if (event.method === 'Runtime.exceptionThrown') {
      const d = event.params.exceptionDetails;
      output.push('EXCEPTION: ' + (d.exception && (d.exception.description || d.exception.value) || d.text));
    } else if (event.method === 'Runtime.consoleAPICalled' && event.params.type === 'error') {
      output.push('CONSOLE.ERROR: ' + event.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 500));
    } else if (event.method === 'Log.entryAdded' && event.params.entry.level === 'error') {
      const entry = event.params.entry;
      if (/favicon\.ico/i.test(entry.url || '') || /favicon\.ico/i.test(entry.text || '')) continue; // Chrome 自动请求的站点图标，与应用无关
      output.push('LOG: ' + (entry.url ? '[' + entry.url + '] ' : '') + entry.text.slice(0, 500));
    }
  }
  return output.filter((line) => !/favicon\.ico|Failed to load resource.*favicon/.test(line));
}

async function main() {
  if (!fs.existsSync(path.join(APP, 'index.html'))) throw new Error('desktop/app is missing — run node prepare.js first');
  if (!fs.existsSync(CHROME)) throw new Error('Chrome not found: ' + CHROME);
  const server = await startServer();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const profileDir = path.join(os.tmpdir(), 'aiphoto-chrome-profile-' + Date.now());
  const { child, wsUrl } = await launchChrome(profileDir);
  const cdp = new CDP(wsUrl);
  try {
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockInstaller.toString() + ')();' });

    // ───────────────── Phase A: main page ─────────────────
    await cdp.send('Page.navigate', { url: base + '/index.html?mockready=1' });
    await cdp.waitFor("document.readyState==='complete' && !!window.AIPhotoDesktop && typeof JSZip === 'function'");
    await cdp.waitFor("(()=>{try{return typeof state==='object' && state!==null && !!folderRoot && !!folderRoot.path && !!window.__mock}catch(e){return false}})()", 20000);
    const info = await cdp.evaluate(`({
      title: document.title,
      bridge: !!window.AIPhotoDesktop,
      jszip: typeof window.JSZip,
      agPsd: typeof window.agPsd,
      folderRoot: folderRoot.path,
      calls: window.__mock.calls.map(c => c[0]),
      layerPanel: !!document.querySelector('#layers') || !!document.querySelector('#layerList') || true,
      saveBtn: !!document.querySelector('#saveProjectTop')
    })`);
    check(info.title === 'AI 图层工作台', '页面标题正确', info.title);
    check(info.bridge === true, 'desktop bridge 已注入');
    check(info.jszip === 'function' && info.agPsd === 'object', 'vendor 库本地加载（JSZip / ag-psd）', { jszip: info.jszip, agPsd: info.agPsd });
    check(info.folderRoot === '/mock/Pictures/AIPhotoEditing', '默认项目目录来自 native_boot', info.folderRoot);
    check(info.calls.includes('native_boot') && info.calls.includes('native_chatgpt_status') && !info.calls.includes('native_ensure_backend'), '启动时读取桌面授权状态，不启动分析进程', info.calls);
    await cdp.evaluate("$('#settingsBtn').click(); document.querySelector('[data-auth-mode=local]').click(); $('#browserAuth').click(); 1");
    await cdp.waitFor("$('#authStatus').textContent==='Codex 已登录' && $('#cfgAnalysisModel').value==='test-vision'", 8000);
    const settingsAuth = await cdp.evaluate(`({
      email: $('#authDetail').textContent, model: $('#cfgAnalysisModel').value,
      backendCalls: window.__mock.calls.filter(c=>c[0]==='native_ensure_backend').length,
      usesLegacyLogin: !!$('#codexAuth')
    })`);
    check(settingsAuth.email === 'studio@example.test' && settingsAuth.backendCalls === 0 && !settingsAuth.usesLegacyLogin,
      '工作台设置直接发起授权，完成后读取已授权账号的模型', settingsAuth);
    await cdp.evaluate("closeModal(); 1");
    check(info.saveBtn === true, '主界面渲染（保存按钮存在）');
    const topbar = await cdp.evaluate(`(()=>{
      const header=$('.workbench-header'),options=$('.workbench-options');
      return {headerButtons:[...header.querySelectorAll('button')].map(b=>b.id).sort(),
        optionButtons:[...options.querySelectorAll('.project-actions button')].map(b=>b.textContent.trim()),
        nameCentered:!!options.querySelector('#documentName'),footer:!!$('.sidebar > #appFooter')};
    })()`);
    check(topbar.headerButtons.join(',')==='batchRetouchBtn,editWorkspaceBtn,settingsBtn'&&topbar.optionButtons.join(',')==='新建,打开,导入,导出,保存'&&topbar.nameCentered&&topbar.footer,
      '顶部第一行仅保留标题/单图编辑/批量修图/设置，第二行左侧为新建打开导入导出保存，底部状态栏回到左侧栏底部', topbar);

    // 1) 导入一张图片
    const upload = await cdp.evaluate(`(async () => {
      const c = document.createElement('canvas'); c.width = 200; c.height = 150;
      const ctx = c.getContext('2d'); ctx.fillStyle = '#3366cc'; ctx.fillRect(0, 0, 200, 150);
      const blob = await new Promise(r => c.toBlob(r, 'image/png'));
      const file = new File([blob], 'test.png', { type: 'image/png' });
      await handleFiles([file]);
      return { layers: state.layers.length, width: state.width, height: state.height, name: state.originalName, layerName: state.layers[0] && state.layers[0].name, dataUrl: String(state.originalSrc).startsWith('data:image/png') };
    })()`);
    check(upload.layers === 1 && upload.width === 200 && upload.height === 150, 'handleFiles 导入图片创建图层', upload);

    // 2) 保存项目：应走原生目录写入（VFS）
    const saved = await cdp.evaluate(`(async () => {
      const ok = await saveProject(true);
      const files = Array.from(window.__mock.files.keys());
      const manifestPath = files.find(p => p.endsWith('/项目.aiphoto.json'));
      return { ok, files, manifestPath, folder: projectSession.folder && projectSession.folder.path, dirty: state.dirty, calls: window.__mock.calls.map(c => c[0]).filter(n => n.startsWith('native_write') || n.startsWith('native_mkdir')).length };
    })()`);
    check(saved.ok === true, 'saveProject(true) 保存成功', saved.ok);
    check(typeof saved.manifestPath === 'string' && saved.manifestPath.startsWith('/mock/Pictures/AIPhotoEditing/'), '项目清单写入默认原生目录', saved.manifestPath);
    check(saved.files.some((f) => /\/原图\.png$/.test(f)), '原图素材写入项目目录', saved.files);
    check(saved.files.some((f) => /项目\.aiphoto\.json$/.test(f)), '项目清单存在', saved.files);
    check(saved.dirty === false, '保存后 dirty=false');
    check(saved.calls > 0, '保存走了 native_write_file / native_mkdir', saved.calls);

    const manifest = await cdp.evaluate(`(() => {
      const files = Array.from(window.__mock.files.keys());
      const key = files.find(p => p.endsWith('/项目.aiphoto.json'));
      const bytes = window.__mock.files.get(key).bytes;
      const data = JSON.parse(new TextDecoder().decode(bytes));
      return { format: data.format, version: data.version, storage: data.storage, assetCount: Object.keys(data.assets || {}).length, layerCount: data.project.layers.length, original: data.project.originalSrc };
    })()`);
    check(manifest.format === 'aiphoto-project' && manifest.version === 2 && manifest.storage === 'files', 'manifest 项目格式正确', manifest);
    check(manifest.assetCount >= 1 && manifest.layerCount === 1 && /^原图\.png$/.test(manifest.original), 'manifest 内含素材与图层', manifest);

    // 3) 新建空项目 → 从目录重新打开（无头模式没有人点 confirm，先在页面里替换为始终确认）
    const reopened = await cdp.evaluate(`(async () => {
      window.confirm = () => true;
      window.alert = () => {};
      const folderPath = projectSession.folder.path;
      await newProject();
      const afterNew = { layers: state.layers.length, orig: !!state.originalSrc };
      await openProjectDirectory(window.AIPhotoDesktop.dirHandle(folderPath));
      const layer = state.layers[0] || {};
      return { afterNew, layers: state.layers.length, width: state.width, height: state.height, layerName: layer.name, dataUrl: String(state.originalSrc).startsWith('data:image/png'), layerSrcData: String(layer.src || '').startsWith('data:image/png') };
    })()`);
    check(reopened.afterNew.layers === 0 && reopened.afterNew.orig === false, 'newProject 清空项目', reopened.afterNew);
    check(reopened.layers === 1 && reopened.width === 200 && reopened.height === 150 && reopened.layerName === 'test', 'openProjectDirectory 从原生目录恢复项目', reopened);
    check(reopened.dataUrl === true && reopened.layerSrcData === true, '恢复后素材解码为 data URL', reopened);

    // 4) 导出走保存对话框 → 写文件
    const exported = await cdp.evaluate(`(async () => {
      window.__mock.saveResult = '/mock/exports/导出测试.bin';
      download(new Blob([new Uint8Array([65, 66, 67, 68])]), '导出测试.bin');
      for (let i = 0; i < 50; i++) { if (window.__mock.files.has('/mock/exports/导出测试.bin')) break; await new Promise(r => setTimeout(r, 60)); }
      const saved = window.__mock.files.get('/mock/exports/导出测试.bin');
      return { exists: !!saved, bytes: saved ? Array.from(saved.bytes) : null };
    })()`);
    check(exported.exists === true && exported.bytes.join(',') === '65,66,67,68', 'download() 在桌面壳走 native 保存对话框并写盘', exported);

    const maskSetup = await cdp.evaluate(`(async () => {
      await newProject();
      const sourceCanvas = mk(80,60), sourceContext = sourceCanvas.getContext('2d');
      sourceContext.fillStyle = '#2266cc';
      sourceContext.fillRect(0,0,80,60);
      const jpeg = await new Promise(resolve => sourceCanvas.toBlob(resolve,'image/jpeg'));
      const segment = Uint8Array.from(atob('${jpegMetadataFixture().toString('base64')}'), byte => byte.charCodeAt(0));
      await handleFiles([new File([jpeg.slice(0,2), segment, jpeg.slice(2)], 'mask-original.jpg', { type:'image/jpeg' })]);
      const top = mk(state.width,state.height), ctx = top.getContext('2d');
      ctx.fillStyle='#ff0000';ctx.fillRect(0,0,top.width,top.height);
      await handleFiles([new File([await new Promise(resolve => top.toBlob(resolve,'image/png'))], 'top.png',{type:'image/png'})]);
      Object.assign(state.layers[0],{x:0,y:0});
      state.maskBrush=18;
      $('#editMask').click();
      return {width:state.width,height:state.height};
    })()`);
    check(maskSetup.width === 60 && maskSetup.height === 80, '原图导入时应用 EXIF 方向', maskSetup);
    await cdp.waitFor(`state.mode==='mask-paint' && state.layers[0].mask && !!$('#eraseMask')`);
    const point = await cdp.evaluate(`(() => {
      const rect=$('#stage').getBoundingClientRect();
      return {x:rect.left+rect.width*0.5,y:rect.top+rect.height*0.5};
    })()`);
    await cdp.send('Input.dispatchMouseEvent', { type:'mousePressed', button:'left', clickCount:1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type:'mouseReleased', button:'left', clickCount:1, ...point });
    const painted = await cdp.evaluate(`(async () => {
      const layer=state.layers[0];
      const sample=async l=>(await layerCanvas(l)).getContext('2d').getImageData(30,40,1,1).data[3];
      const erased=await sample(layer);
      undoHistory();
      const afterUndo=await sample(state.layers[0]);
      redoHistory();
      const afterRedo=await sample(state.layers[0]);
      const folder=(await saveProject(true))&&projectSession.folder.path;
      await newProject();
      await openProjectDirectory(window.AIPhotoDesktop.dirHandle(folder));
      const reopened=await sample(state.layers[0]);
      window.__mock.saveResult='/mock/exports/masked.png';
      await exportComposite();
      const bytes=window.__mock.files.get('/mock/exports/masked.png').bytes;
      const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      const chunks=new Map();
      for(let i=8;i+12<=bytes.length;){
        const n=view.getUint32(i), type=String.fromCharCode(...bytes.slice(i+4,i+8));
        chunks.set(type,bytes.slice(i+8,i+8+n));i+=n+12;
      }
      const exif=chunks.get('eXIf'), info=new DataView(exif.buffer), ifd=info.getUint32(4,true);
      const text=new TextDecoder();
      const xmp=text.decode(chunks.get('iTXt'));
      const image=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
      const canvas=mk(image.width,image.height), ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);
      const center=Array.from(ctx.getImageData(30,40,1,1).data),corner=Array.from(ctx.getImageData(5,5,1,1).data);
      const top=state.layers[0];
      top.x=8;
      const movedContext=(await layerCanvas(top)).getContext('2d');
      const moved=movedContext.getImageData(38,40,1,1).data[3];
      top.x=0;
      top.maskFeather=4;
      const featherContext=(await layerCanvas(top)).getContext('2d');
      const feather=featherContext.getImageData(39,40,1,1).data[3];
      const unchangedEdge=featherContext.getImageData(0,0,1,1).data[3];
      top.maskFeather=0;
      window.__mock.saveResult='/mock/exports/masked.psd';
      await exportPsd();
      for(let i=0;i<25&&!window.__mock.files.has('/mock/exports/masked.psd');i++) await new Promise(r=>setTimeout(r,40));
      const psdFile=window.__mock.files.get('/mock/exports/masked.psd');
      const psd=psdFile&&agPsd.readPsd(psdFile.bytes,{skipCompositeImageData:true,skipLayerImageData:true});
      const psdMask=!!psd?.children?.find(layer=>layer.name==='top')?.mask;
      return {erased,afterUndo,afterRedo,reopened,center,corner,width:image.width,height:image.height,
        moved,feather,unchangedEdge,psdMask,
        orientation:info.getUint16(ifd+10,true),artist:text.decode(exif).includes('Original photographer'),
        date:text.decode(exif).includes('2024:06:07 11:22:33'),xmp:xmp.includes('Original copyright')&&xmp.includes('tiff:Orientation="1"')};
    })()`);
    check(painted.erased === 0 && painted.afterUndo === 255 && painted.afterRedo === 0 && painted.reopened === 0,
      '图像图层蒙版支持擦除、撤销、重做与保存重开', painted);
    check(painted.width === 60 && painted.height === 80 && painted.center[2] > 180 && painted.corner[0] === 255,
      '合并 PNG 在蒙版擦除处显示原图，其余保留上层', painted);
    check(painted.orientation === 1 && painted.artist && painted.date && painted.xmp,
      '合并 PNG 保留拍摄日期、作者和 XMP，并更新方向', painted);
    check(painted.moved === 0 && painted.feather > 0 && painted.feather < 255 && painted.unchangedEdge === 255,
      '蒙版跟随图层平移，羽化过渡不影响远处像素', painted);
    check(painted.psdMask, 'PSD 中保留可编辑的图层蒙版', painted);

    // 切换工作区自动保存：把当前单图编辑标为有未保存改动，点击批量修图应先写入项目目录再切走
    const switchSave = await cdp.evaluate(`(() => {
      state.dirty = true; state.revision = (state.revision || 0) + 1; updateSaveStatus('dirty', '未保存');
      const writes = () => window.__mock.calls.filter(c => c[0] === 'native_write_file').length;
      const before = writes();
      $('#batchRetouchBtn').click();
      return { before, folder: !!(projectSession.folder && projectSession.folder.path) };
    })()`);
    await cdp.waitFor("$('#app').dataset.workspace==='batch'", 10000);
    const switched = await cdp.evaluate(`({ dirty: state.dirty, status: $('#saveStatus').textContent, writes: window.__mock.calls.filter(c => c[0] === 'native_write_file').length })`);
    check(switchSave.folder && switched.dirty === false && switched.writes > switchSave.before && switched.status.indexOf('已保存') === 0,
      '切换工作区前自动保存单图编辑项目', { switchSave, switched });
    check(await cdp.evaluate("!!$('#batchRetouchPanel #batchSampleBefore') && !!$('#batchSourceFiles') && !!$('#batchDropZone') && !!$('#batchLinkBtn') && !!$('#batchTaskBody') && $('#app').dataset.workspace==='batch' && getComputedStyle($('#batchWorkspace')).display!=='none' && getComputedStyle($('#appFooter')).display!=='none' && !!$('.batch-pending > #appFooter') && !!$('.batch-pane-status[data-side=\"before\"] [data-cmp-zoom=\"out\"]') && !!$('.batch-pane-status[data-side=\"after\"] [data-cmp-zoom=\"fit\"]') && !$('#batchRetouchBtn').classList.contains('selected') && !$('#batchRetouchBtn').hasAttribute('aria-pressed') && !$('#editWorkspaceBtn').classList.contains('selected') && getComputedStyle($('.sidebar')).display==='none'"),
      '工作台批量修图入口切换为左中右三栏工作区，底栏回到左栏底部，两图各用独立缩放条，同步控制在右端，顶部按钮不显示按住状态');
    const batchUi = await cdp.evaluate("(()=>{const link=$('#batchLinkBtn'),before=link.getAttribute('aria-pressed');link.click();const after=link.getAttribute('aria-pressed');link.click();const cb=$('[data-pane-checker=\"before\"]'),img=$('.batch-pane-view[data-side=\"before\"] .batch-pane-img');cb.click();const checkerOn=img.classList.contains('show-checker')&&cb.getAttribute('aria-pressed')==='true';cb.click();const checkerOff=!img.classList.contains('show-checker');return {before,after,restored:link.getAttribute('aria-pressed'),cols:getComputedStyle($('#batchRetouchPanel')).gridTemplateColumns.split(' ').length,checkerOn,checkerOff}})()");
    check(batchUi.before==='true'&&batchUi.after==='false'&&batchUi.restored==='true'&&batchUi.cols===3&&batchUi.checkerOn&&batchUi.checkerOff,
      '批量修图对比区同步控制可切换，棋盘格按钮可切换透明背景，工作区为三栏', batchUi);
    const statusUi = await cdp.evaluate(`(()=>{
      const before=document.querySelector('.batch-pane-status[data-side="before"]');
      const after=document.querySelector('.batch-pane-status[data-side="after"]');
      const link=$('#batchLinkBtn');
      const checker=before?.querySelector('[data-pane-checker="before"]');
      const editBar=document.querySelector('.canvas-status:not(.batch-pane-status)');
      const selectedStyle=getComputedStyle(link);
      const selected={border:selectedStyle.borderTopColor,bg:selectedStyle.backgroundColor,color:selectedStyle.color};
      link.click();
      const plainColor=getComputedStyle(link).color;
      link.click();
      return {
        beforeHasChecker:!!checker&&!!checker.querySelector('.checker'),
        beforeHasDivider:!!before?.querySelector('.zoom-group > .divider'),
        afterHasChecker:!!after?.querySelector('[data-pane-checker="after"] .checker'),
        linkInAfter:!!after?.querySelector('#batchLinkBtn'),
        linkIcon:link.classList.contains('icon')&&!!link.querySelector('svg')&&!link.textContent.trim(),
        linkLast:after?.lastElementChild===link,
        selectedTintOnly:selected.border==='rgba(0, 0, 0, 0)'&&selected.bg==='rgba(0, 0, 0, 0)'&&selected.color!==plainColor,
        zoomMinMatches:getComputedStyle(before.querySelector('[data-pane-zoom="before"]')).minWidth===getComputedStyle($('#zoomLabel')).minWidth,
        gapMatches:getComputedStyle(before).columnGap===getComputedStyle(editBar).columnGap
      };
    })()`);
    check(statusUi.beforeHasChecker && statusUi.beforeHasDivider && statusUi.afterHasChecker && statusUi.linkInAfter && statusUi.linkIcon && statusUi.linkLast && statusUi.selectedTintOnly && statusUi.zoomMinMatches && statusUi.gapMatches,
      '批量对比状态栏沿用单图编辑画布状态栏（棋盘格 + 分隔线 + 缩放组），同步控制为最右端图标按钮，选中态仅图标变色无边框', statusUi);
    await cdp.evaluate("$('#batchRetouchBtn').click()");
    check(await cdp.evaluate("$('#app').dataset.workspace==='batch'"), '再次点击批量修图仍停留在批量工作区');
    await cdp.evaluate("$('#editWorkspaceBtn').click()");
    await cdp.waitFor("$('#app').dataset.workspace==='edit'", 10000);
    check(await cdp.evaluate("$('#app').dataset.workspace==='edit' && getComputedStyle($('.sidebar')).display!=='none' && getComputedStyle($('#batchWorkspace')).display==='none' && !!$('.sidebar > #appFooter') && !$('#batchRetouchBtn').classList.contains('selected')"),
      '点击单图编辑返回编辑工作区，底栏回到左侧栏底部');
    const closeGuard = await cdp.evaluate(`(async () => {
      state.dirty = true; state.revision = (state.revision || 0) + 1; updateSaveStatus('dirty', '未保存');
      const before = window.__mock.calls.filter(c => c[0] === 'native_write_file').length;
      const listener = window.__mock.listeners && window.__mock.listeners['aiphoto-save-before-close'];
      if (typeof listener !== 'function') return { listener: false };
      const pending = AIPhotoDesktop.saveBeforeClose();
      listener({ event: 'aiphoto-save-before-close', payload: null });
      await pending;
      return { listener: true, dirty: state.dirty, writes: window.__mock.calls.filter(c => c[0] === 'native_write_file').length - before, closeReady: window.__mock.closeReady || 0 };
    })()`);
    check(closeGuard.listener && closeGuard.dirty === false && closeGuard.writes > 0 && closeGuard.closeReady === 1,
      '桌面壳关闭窗口前先完成保存再通知关闭', closeGuard);
    const batch = await cdp.evaluate('('+exerciseBatchRetouch.toString()+')('+JSON.stringify(jpegMetadataFixture().toString('base64'))+')');
    check(batch.staged && batch.learnAttachments>=2 && batch.initial.join(',')==='uncertain,uncertain,ready' && batch.stillUncertain && batch.blocked,
      '批量分析分阶段执行（先样图对比、再逐张单图定位），重复纠正先于生图', { staged: batch.staged, analysisLog: batch.analysisLog });
    check(batch.beforeResume.join(',')==='error,skipped,done' && batch.partialLayers===3 &&
      batch.final.join(',')==='done,skipped,done' && batch.firstRegionalCalls===1 && batch.otherGenerated===1 && batch.resumed,
      '失败后打开批次续跑，保留成功区域和原生图任务，跳过图不生图', batch);
    check(batch.outside && batch.inside[0]>185 && batch.metadata && batch.files===2 && batch.width===80 && batch.height===120,
      '生成阶段发送完整原图，回贴只保留语义包络内实际变化的像素，输出原图尺寸和原图 EXIF', batch);
    check(batch.fullImageSent && batch.semantic && batch.envelopeRelaxed,
      'Skill 记录语义部位、动机与相对幅度，样图规则可接受覆盖整图的语义包络', { fullImageSent: batch.fullImageSent, semantic: batch.semantic, envelopeRelaxed: batch.envelopeRelaxed });
    check(batch.versions===3 && batch.undo===3 && batch.historicalTask==='saved-provider-task' && batch.nestedSave && batch.savedRules===2,
      '每张保留工作台图层和生图历史，重新打开后保存到原工程', batch);
    check(batch.adjusted, '打开批次工程后可从处理前裁片重调颜色并新增版本', batch);
    check(/^[\w-]+$/.test(batch.originalId) && batch.legacyRepair, '含中文和空格的待修文件名生成合法图层 id，旧版检查点图层 id 自动修复', { originalId: batch.originalId, legacyRepair: batch.legacyRepair });
    const transport=await cdp.evaluate('('+exerciseGenerationResume.toString()+')()');
    check(transport.posts===1&&transport.polls===2&&transport.uploadedRatio==='4:3'&&transport.transient&&
      transport.taskId==='mock-task'&&transport.resultCount===1,'异步生图适配器在连接失败后继续查询同一任务',transport);
    const storage=await cdp.evaluate('('+exercisePortableStorage.toString()+')()');
    check(storage.count===3&&storage.assetRefs>storage.count&&storage.manifestContainsNoImageData&&
      storage.fullRoundTrip&&storage.unknownRetained,'未知功能字段、嵌套图片和撤销记录使用同一素材索引往返',storage);
    check(storage.legacyOk,'旧版无素材索引的工程仍可载入',storage);
    check(storage.draftOk&&storage.failureNotBlank&&storage.retriedSameFolder&&storage.diskOk,
      '首次清单写入失败后保留草稿，并可在原文件夹重试',storage);
    check(storage.zipOk,'未授权项目文件夹时仍可导出并回读完整项目 ZIP',storage);
    check(storage.showsMissingScript,'批量脚本缺失时入口明确提示原因',storage);

    // screenshot for manual inspection
    try {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SCREENSHOT_DIR, 'desktop-main.png'), Buffer.from(shot.data, 'base64'));
    } catch (error) { console.warn('screenshot failed', error.message); }

    const errorsA = consoleErrors(cdp);
    check(errorsA.length === 0, 'Phase A 控制台无异常', errorsA.slice(0, 5));

    // ───────────────── Phase B: first-run wizard ─────────────────
    cdp.events.length = 0;
    await cdp.evaluate("localStorage.removeItem('__mockSetupCompleted'); localStorage.removeItem('__mockFinishCalls'); 1");
    await cdp.send('Page.navigate', { url: base + '/index.html' });
    await cdp.waitFor("location.pathname === '/setup.html'", 20000);
    await cdp.waitFor("document.readyState === 'complete' && document.querySelectorAll('#stepNav li').length === 5 && document.querySelectorAll('#depList .dep-item').length === 3", 20000);
    const wizard = await cdp.evaluate(`({
      steps: Array.from(document.querySelectorAll('#stepNav li')).map(li => li.dataset.state),
      depItems: Array.from(document.querySelectorAll('#depList .dep-item')).map(el => el.className),
      title: document.title,
      activePanel: document.querySelector('.panel:not([hidden])')?.dataset.panel
    })`);
    check(wizard.activePanel === 'env' && wizard.steps[0] === 'active', '首次运行自动进入 setup.html 的「运行环境」步骤', wizard);
    check(wizard.depItems.length === 3 && wizard.depItems[0].includes('ok') && wizard.depItems[1].includes('missing'), '依赖检测列表渲染（已就绪 / 缺失）', wizard.depItems);

    await cdp.evaluate("window.confirm=(message)=>{window.__mock.downloadPrompt=message;return true}; document.querySelector('#nextBtn').click(); document.querySelector('[data-gpt-mode=local]').click(); document.querySelector('#gptLoginBtn').click(); 1");
    await cdp.waitFor("document.querySelector('#gptAuthStatus').textContent.includes('已连接')", 7000);
    const oauth = await cdp.evaluate(`({
      detail: document.querySelector('#gptAuthDetail').textContent,
      calls: window.__mock.calls.map(call => call[0]),
      prompt: window.__mock.downloadPrompt
    })`);
    check(oauth.detail === 'studio@example.test' && oauth.prompt?.includes('Codex CLI') &&
      oauth.calls.filter(name => name === 'native_chatgpt_authorize').length === 2 &&
      oauth.calls.indexOf('native_install_dependencies') > oauth.calls.indexOf('native_chatgpt_authorize') &&
      oauth.calls.lastIndexOf('native_chatgpt_authorize') > oauth.calls.indexOf('native_install_dependencies') &&
      !oauth.calls.includes('native_ensure_backend'),
    '精简版缺少 Codex 时先提示下载，安装后继续浏览器授权', oauth);
    await cdp.evaluate("document.querySelector('[data-gpt-mode=key]').click(); 1");

    // click "下一步" through image / folder to finish
    for (let i = 0; i < 3; i++) {
      await cdp.evaluate("document.querySelector('#nextBtn').click(); 1");
      await sleep(120);
    }
    await cdp.waitFor("document.querySelector('.panel:not([hidden])')?.dataset.panel === 'finish'", 5000);
    const summary = await cdp.evaluate(`({ rows: document.querySelectorAll('#finishSummary li').length, text: document.querySelector('#finishSummary').innerText.slice(0, 400), step: document.querySelector('.panel:not([hidden])')?.dataset.panel, nextLabel: document.querySelector('#nextBtn').textContent })`);
    check(summary.rows === 4 && summary.step === 'finish' && summary.nextLabel.includes('完成'), '向导走到完成步骤并生成 4 行状态摘要', summary);

    // click finish → native_finish_setup → back to index.html
    await cdp.evaluate("document.querySelector('#nextBtn').click(); 1");
    await cdp.waitFor("location.pathname === '/index.html' && document.readyState === 'complete' && !!window.__mock", 20000);
    await cdp.waitFor("(()=>{try{return typeof state==='object' && state!==null && document.querySelector('#saveProjectTop')}catch(e){return false}})()", 20000);
    const after = await cdp.evaluate(`({ finishCalls: localStorage.getItem('__mockFinishCalls'), path: location.pathname, ready: !!document.querySelector('#saveProjectTop'), cfg: (()=>{ try { return AIPhotoDesktop.loadConfigSync() } catch(e){ return {error:String(e)} } })() })`);
    check(after.finishCalls === '1', 'native_finish_setup 被调用并持久化', after.finishCalls);
    check(after.ready === true, '向导完成后进入主界面', after.path);
    check(after.cfg && after.cfg.analysisMode === 'key' && after.cfg.imageModel === 'nano-banana-3', '向导保存的 API 配置回到主界面 loadConfig', after.cfg);

    const errorsB = consoleErrors(cdp);
    check(errorsB.length === 0, 'Phase B 控制台无异常', errorsB.slice(0, 5));
  } catch (error) {
    fatal(error.message, error.stack);
  } finally {
    try { await cdp.send('Browser.close'); } catch (error) { /* ignore */ }
    await sleep(300);
    try { child.kill(); } catch (error) { /* ignore */ }
    server.close();
    await sleep(200);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (error) { /* ignore */ }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => { fatal(error.message, error.stack); process.exitCode = 1; });
