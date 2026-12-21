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
  const oldThumbnail = Buffer.concat([Buffer.from([0xff,0xd8,0xff,0xe0,0,16,74,70,73,70,0,1,1,0,0,1,0,1,0,0]), Buffer.from('OLDTHUMB_MARKER'), Buffer.from([0xff,0xd9])]);
  const ifd1 = 110, thumbnailOffset = ifd1 + 2 + 4 * 12 + 4;
  const exif = Buffer.alloc(thumbnailOffset + oldThumbnail.length);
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
  exif.writeUInt32LE(ifd1, 46);
  exif.writeUInt16LE(4, ifd1);
  exif.writeUInt16LE(0x0103, ifd1 + 2); exif.writeUInt16LE(3, ifd1 + 4); exif.writeUInt32LE(1, ifd1 + 6); exif.writeUInt16LE(6, ifd1 + 10);
  exif.writeUInt16LE(0x0128, ifd1 + 14); exif.writeUInt16LE(3, ifd1 + 16); exif.writeUInt32LE(1, ifd1 + 18); exif.writeUInt16LE(2, ifd1 + 22);
  exif.writeUInt16LE(0x0201, ifd1 + 26); exif.writeUInt16LE(4, ifd1 + 28); exif.writeUInt32LE(1, ifd1 + 30); exif.writeUInt32LE(thumbnailOffset, ifd1 + 34);
  exif.writeUInt16LE(0x0202, ifd1 + 38); exif.writeUInt16LE(4, ifd1 + 40); exif.writeUInt32LE(1, ifd1 + 42); exif.writeUInt32LE(oldThumbnail.length, ifd1 + 46);
  exif.writeUInt32LE(0, thumbnailOffset - 4);
  oldThumbnail.copy(exif, thumbnailOffset);
  const xmp = Buffer.from('http://ns.adobe.com/xap/1.0/\0' +
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" tiff:Orientation="6">' +
    '<dc:rights>Original copyright</dc:rights><xmp:Thumbnails>old-thumb</xmp:Thumbnails></rdf:Description></rdf:RDF></x:xmpmeta>');
  const segment = (marker, payload) => {
    const header = Buffer.from([255, marker, 0, 0]);
    header.writeUInt16BE(payload.length + 2, 2);
    return Buffer.concat([header, payload]);
  };
  return Buffer.concat([segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), exif])), segment(0xe1, xmp)]);
}

function exerciseAdaptiveMask(){
  const w=240,h=180,at=(x,y)=>y*w+x;
  const before=mk(w,h),after=mk(w,h),base=before.getContext('2d'),edited=after.getContext('2d');
  base.fillStyle='#34465a';base.fillRect(50,65,130,80);
  base.fillStyle='rgba(0,0,0,.45)';base.fillRect(48,145,130,15);
  edited.drawImage(before,0,0);
  const region=(x,y,width,height,label)=>({label,polygon:[[x,y],[x+width,y],[x+width,y+height],[x,y+height]]
    .map(([a,b])=>({x:a/w,y:b/h}))});
  const shoulder=region(70,65,40,30,'直角肩'),sleeve=region(51,106,20,17,'上袖');
  // 完全位于蓝线之外，但紧邻肩部。另一处同色偏差在远端，不能一并采用。
  edited.fillStyle='#ef3344';edited.fillRect(60,72,3,8);edited.fillRect(157,88,12,20);
  const nearby=AIPhotoBatchSubject.difference(before,after,[shoulder],w,h);
  const expanded=nearby.alpha[at(61,75)]===255&&nearby.alpha[at(159,94)]===0;
  let distantOnly=false;
  try{AIPhotoBatchSubject.difference(before,after,[{...shoulder,label:'面部'}],w,h)}
  catch(error){distantOnly=error.message.includes('有效修改')}
  // 向上连续越过预扩展范围直至画布顶边；内收衣袖和旧投影也越过预扩展范围。
  edited.fillRect(76,0,28,65);
  edited.clearRect(48,95,12,65);
  const delta=AIPhotoBatchSubject.difference(before,after,[shoulder,sleeve],w,h,{feather:5,join:2});
  const tracked=delta.extended>0&&delta.alpha[at(85,0)]===255&&delta.alpha[at(85,44)]===255&&
    delta.alpha[at(159,94)]===0&&delta.alpha[at(125,120)]===0;
  const compensated=delta.background[at(54,140)]===255&&delta.background[at(54,158)]===255&&
    delta.alpha[at(54,158)]===255&&delta.background[at(85,20)]===0;
  const fade=Array.from({length:6},(_,i)=>delta.alpha[at(76-i,30)]);
  const feathered=fade[0]===255&&fade.at(-1)===0&&fade.slice(1).every((v,i)=>v<fade[i]);
  return {expanded,distantOnly,tracked,compensated,feathered,fade};
}

async function exerciseEdgeRecovery(){
  const w=160,h=120,subject=AIPhotoBatchSubject,edit=AIPhotoBatchEdit;
  const before=mk(w,h),after=mk(w,h),clean=mk(w,h),scene=mk(w,h);
  const draw=(c,color,x,y,width,height)=>{
    const ctx=c.getContext('2d');ctx.fillStyle=color;ctx.fillRect(x,y,width,height);
  };
  const rgb=(x,y)=>Array.from(scene.getContext('2d').getImageData(x,y,1,1).data).slice(0,3);
  const dark='#202020',wall='#dedede';
  draw(clean,wall,0,0,w,h);
  draw(before,dark,40,16,80,90);
  draw(before,'rgba(0,0,0,.5)',39,78,1,12);
  const ctx=scene.getContext('2d');
  ctx.drawImage(clean,0,0);ctx.drawImage(before,0,0);
  // 抠出的旧主体漏了左右两处细边，旁边另有一条与主体同色、隔开的小物件。
  draw(scene,dark,37,30,3,12);draw(scene,dark,120,50,4,3);
  draw(scene,dark,125,50,2,3);
  draw(scene,'#e00000',36,58,4,8);
  draw(scene,dark,31,46,9,4);
  const hair=rgb(39,82)[0];
  const out=after.getContext('2d');out.drawImage(before,0,0);
  out.clearRect(40,24,8,44);out.clearRect(112,45,8,14);
  draw(after,'#946754',40,78,10,12);
  const group={key:'head',subject:'人物',regions:[{label:'帽沿和眼镜',
    polygon:[{x:.2,y:.1},{x:.8,y:.1},{x:.8,y:.85},{x:.2,y:.85}]}]};
  const wide=subject.difference(before,after,group.regions,w,h,{scene,clean,feather:8,join:4});
  const guarded=wide.background[61*w+37]===0&&wide.background[51*w+125]===0&&
    wide.background[48*w+35]===0&&wide.warning.includes('补偿边界');
  const src=after.toDataURL(),result={src,image:await edit.loadImage(src)};
  const layers=subject.compose(group,before,{src:clean.toDataURL(),canvas:clean},result,w,h,scene);
  for(const layer of layers)await edit.applyPatch(scene,layer);
  const recovered=layers[1].batchRegion.recoveredPixels;
  const cleared=rgb(37,35)[0]===222&&rgb(123,51)[0]===222&&rgb(47,35)[0]===222;
  const protectedDetail=rgb(125,51)[0]===32&&rgb(39,61)[1]===0;
  const singleAlpha=Math.abs(hair-rgb(39,82)[0])<=1;
  return {recovered,cleared,protectedDetail,guarded,singleAlpha,hairBefore:hair,hairAfter:rgb(39,82)[0],
    object:rgb(125,51),occlusion:rgb(39,61)};
}

async function exerciseSubjectMasks(){
  const subject=AIPhotoBatchSubject,retouch=AIPhotoBatchRetouch;
  const w=160,h=100,at=(x,y)=>y*w+x;
  const core=new Uint8Array(w*h);
  const rect=(x,y,width,height)=>{
    for(let i=y;i<y+height;i++)core.fill(1,at(x,i),at(x+width,i));
  };
  rect(20,20,25,40);rect(50,20,25,40);rect(120,30,12,15);
  core[at(25,25)]=0;
  const hard=core.slice(),alpha=subject.roundedMask(core,w,h,10,7);
  const sealed=alpha[at(47,40)]===255&&alpha[at(25,25)]===255&&alpha[at(99,40)]===0;
  const ramp=Array.from({length:11},(_,i)=>alpha[at(20-i,40)]);
  const outward=hard.every((v,i)=>!v||alpha[i]===255)&&ramp[0]===255&&ramp.at(-1)===0&&
    ramp.slice(1).every((v,i)=>v<ramp[i]);
  const source=mk(w,h),edit=mk(w,h),ctx=source.getContext('2d');
  ctx.fillStyle='#334466';ctx.fillRect(20,10,100,56);
  ctx.fillStyle='rgba(0,0,0,.4)';ctx.fillRect(20,66,80,10);
  const dx=edit.getContext('2d');dx.drawImage(source,0,0);dx.clearRect(20,51,12,25);
  dx.clearRect(32,66,68,10);dx.fillStyle='rgba(0,0,0,.2)';dx.fillRect(32,66,68,10);
  dx.fillStyle='red';dx.fillRect(129,10,20,20);
  const region={polygon:[{x:.05,y:.4},{x:.75,y:.4},{x:.75,y:.9},{x:.05,y:.9}]};
  const delta=subject.difference(source,edit,[region],w,h);
  const shadow=delta.background[at(24,63)]===255&&delta.alpha[at(24,63)]===255&&
    delta.background[at(50,70)]===255&&delta.alpha[at(50,70)]===255&&
    dx.getImageData(50,70,1,1).data[3]===51&&delta.alpha[at(136,16)]===0;
  let badAlpha=false;
  const opaque=mk(80,80);opaque.getContext('2d').fillRect(0,0,80,80);
  try{subject.normalize({image:await AIPhotoBatchEdit.loadImage(opaque.toDataURL())},'foreground',{},null,80,80)}
  catch(e){badAlpha=!!e.candidate}
  let badBackground=false,badPosition=false;
  try{subject.normalize({image:await AIPhotoBatchEdit.loadImage(opaque.toDataURL())},'background',{},opaque,80,80,opaque)}
  catch(e){badBackground=!!e.candidate}
  const moved=mk(w,h);moved.getContext('2d').drawImage(source,36,0);
  try{subject.difference(source,moved,[region],w,h)}catch(e){badPosition=e.message.includes('漂移')}
  const lengths=[];
  let outputFields=false,poseAware=false;
  const shoulder={subject:'模特',part:'肩线与上袖',label:'直角肩',intent:'调整肩膀比例',
    target:'斜方肌至肩峰与上袖',method:'generate',change:'上臂外侧内推，肩线相对平直',magnitude:'跟随样张',
    expected:'肩部更骨感、瘦削',protect:'保留针织纹理、袖褶、领口与肩带走向',color:'',values:[]};
  const skill=await retouch.learn(source,edit,'',async req=>{
    lengths.push(req.prompt.length);
    outputFields=Object.keys(shoulder).every(key=>req.schema.properties.rules.items.required.includes(key))&&
      req.prompt.includes('同一效果')&&req.prompt.includes('不能照套');
    return {title:'同一模特',rules:['压低帽顶','收窄下巴','收腰','直角肩','减少衣褶','拉长裤腿','整理袖口','调整裤脚'].map(label=>
      label==='直角肩'?shoulder:{subject:'模特',label,part:label,method:'generate',change:label+'约3%',protect:'保留纹理',
        intent:'改善比例',target:label,magnitude:'跟随样张',expected:label+'后协调',color:'',values:[]})};
  });
  const photo=mk(2200,1600);
  let edge=0;
  const plan=await retouch.locate(photo,skill,'',async req=>{
    lengths.push(req.prompt.length);
    poseAware=req.prompt.includes(shoulder.target)&&req.prompt.includes(shoulder.expected)&&req.prompt.includes('抬臂');
    edge=(await AIPhotoBatchEdit.loadImage(req.images[0])).naturalWidth;
    return {subjects:[{who:'模特',box:[100,0,900,1000],areas:[
      {ids:[1,2],confidence:.98,xy:[200,0,800,0,800,300,200,300],note:''},
      {ids:[3,4,5,7],confidence:.95,xy:[100,300,900,300,900,680,100,680],note:'正面'}
    ]}],absent:[6,8],uncertain:[]};
  });
  const groups=subject.groupEdits(plan.regions);
  const editPrompt=subject.promptFor(groups[0],'edit',true);
  const rulesApplied=outputFields&&poseAware&&[shoulder.label,shoulder.intent,shoulder.target,shoulder.change,
    shoulder.magnitude,shoulder.expected,shoulder.protect].every(s=>editPrompt.includes(s))&&
    editPrompt.includes('以确认的规则为准')&&editPrompt.includes('禁止复制样张')&&editPrompt.includes('姿势、视角、构图');
  const compact=lengths[0]<1000&&lengths[1]<1500&&edge===1024&&plan.absent.length===2&&
    !plan.issues.length&&groups.length===1&&groups[0].regions.length===6&&
    subject.promptFor(groups[0],'edit').includes('本次无样张')&&editPrompt.includes('压低帽顶');
  const updated=structuredClone(skill);updated.rules[0].protect='保持帽檐';
  const reuse=retouch.reusePlan(plan,skill,updated);
  updated.rules[0].target='换到另一位模特';
  const reusable=reuse.regions[0].prompt.includes('保持帽檐')&&!retouch.reusePlan(plan,skill,updated);
  const global=await retouch.locate(photo,{rules:[{...skill.rules[0],method:'adjust-color',scope:'global'}]},'',
    ()=>{throw new Error('全图调色无需视觉定位')});
  const distinct=subject.groupEdits([...plan.regions,{...plan.regions[0],subject:'第二位模特'}]).length===2;
  const color=global.regions[0];
  const local=subject.colorEdits(plan.regions.slice(0,2).map(r=>({...color,scope:'local',polygon:r.polygon})));
  const patch=await AIPhotoBatchEdit.makePatch(source,local[0],{generate:()=>{throw new Error('调色不应调用生图')}});
  const localMerged=local.length===1&&local[0].polygons.length===2&&patch.raw===null;
  return {sealed,outward,ramp,shadow,badAlpha,badBackground,badPosition,lengths,compact,rulesApplied,reusable,distinct,localMerged,global:global.regions.length===1};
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
    subjects:[{who:'人物',box:[100,0,925,1000],areas:[
      ...items.map(item=>({ids:[1],xy:item.polygon.flatMap(p=>[p.x*1000,p.y*1000]),confidence:.95,note:item.instruction})),
      {ids:[2],xy:[240,620,370,620,370,720,240,720],confidence:.98,note:'适度提亮与减黄'}
    ]}],absent:[],uncertain:status==='uncertain'?[{id:1,reason}]:[]
  });
  let located=0, learnAttachments=0, firstRegionalCalls=0, resumed=false, otherGenerated=0, fullImageSent=true;
  const analysisLog=[];
  const steps=[];
  let orderedSamples=true,pairCount=0,importedOnly=false;
  const expectedPair=[base,sample].map(canvas=>AIPhotoBatchEdit.preview(canvas,1536).toDataURL('image/jpeg',.92));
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
      const {step}=request.edit;
      if(step==='edit'&&label.startsWith('无样张')){
        importedOnly=!request.references.length&&request.edit.taskPrompt.includes('本次无样张')&&
          !request.edit.taskPrompt.includes('图2是修前样张');
      }else if(step==='edit'&&!resume){
        pairCount++;
        orderedSamples&&=request.references.length===2&&expectedPair.every((src,i)=>request.references[i]===src)&&
          request.edit.taskPrompt.includes('图2是修前样张，图3是对应的修后样张');
      }else orderedSamples&&=!request.references.length;
      if(!label.startsWith('无样张'))steps.push((label.startsWith('样图 一')?'1':'3')+step);
      if(label.startsWith('样图 一')&&step==='foreground')firstRegionalCalls++;
      if(label.startsWith('样图 一')&&step==='edit'){
        if(!resume){
          await onTask({id:'saved-provider-task',model:'example',origin:'https://image.example'});
          throw new Error('模拟取回连接暂时失败');
        }
        resumed=resume.id==='saved-provider-task'&&request.edit.taskPrompt===resume.taskPrompt;
      }
      if(label.startsWith('样图三')&&step==='edit')otherGenerated++;
      const generated=mk(source.naturalWidth,source.naturalHeight);
      const ctx=generated.getContext('2d');ctx.drawImage(source,0,0);
      if(step==='foreground'){
        ctx.clearRect(0,0,8,120);ctx.clearRect(74,0,6,120);
      }else if(step==='background'){
        ctx.fillStyle='#209944';ctx.fillRect(0,0,80,120);
      }else if(step==='edit'){
        ctx.fillStyle='#f03542';
        for(const region of request.edit.regions){
          ctx.beginPath();
          region.polygon.forEach((p,i)=>ctx[i?'lineTo':'moveTo'](p.x*generated.width,p.y*generated.height));
          ctx.closePath();ctx.fill();
        }
        ctx.fillRect(20,1,12,22);
        ctx.clearRect(8,1,5,46);
        ctx.fillRect(2,100,10,10);
      }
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
  const near=(a,b,tolerance=20)=>a.slice(0,3).every((value,index)=>Math.abs(value-b[index])<=tolerance);
  const outside=near(pixel(actual,4,4),pixel(original,4,4))&&near(pixel(actual,5,105),pixel(original,5,105));
  const inside=pixel(actual,22,38);
  const bytes=await (await fetch(output)).arrayBuffer();
  const metadata=new TextDecoder().decode(bytes).includes('2024:06:07 11:22:33');
  const project=await controller.projectHandle(batch.jobs[0]);
  const completeProject=await readProjectFolder(project);
  const resumedLayer=completeProject.project.layers.find(layer=>layer.batchRole==='subject');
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
  const results={
    learnAttachments,analysisLog:[...analysisLog],fullImageSent,semantic,envelopeRelaxed,
    staged:analysisLog[0]==='sample:'+learnAttachments&&analysisLog.slice(1,4).join(',')==='locate:1,locate:1,locate:1'&&analysisLog.slice(1).every(entry=>/^locate:[12]$/.test(entry)),
    initial,stillUncertain,blocked,beforeResume,partialLayers:partial.project.layers.length,
    final,firstRegionalCalls,resumed,otherGenerated,outside,inside,metadata,versions,undo,historicalTask,nestedSave,savedRules,adjusted,
    originalId,legacyRepair,
    adaptive:resumedLayer.batchRegion.extendedPixels>0&&pixel(actual,25,2)[0]>185&&
      near(pixel(actual,10,3),[32,153,68]),
    merged:resumedLayer.batchRegion.regions.length===2&&completeProject.project.layers.filter(l=>l.batchRole==='subject').length===1&&
      completeProject.project.layers.some(l=>l.batchRole==='background')&&near(pixel(actual,10,30),[32,153,68]),
    files:[...window.__mock.files.keys()].filter(path=>path.startsWith(folder.path)&&path.includes('/审查 JPG/')).length,
    reviewJpeg:(()=>{
      const path=[...window.__mock.files.keys()].find(item=>item.startsWith(folder.path)&&item.includes('/审查 JPG/')&&item.endsWith('.jpg'));
      if(!path)return false;
      const bytes=window.__mock.files.get(path).bytes;
      return bytes[0]===0xff&&bytes[1]===0xd8;
    })(),
    width:actual.naturalWidth,height:actual.naturalHeight,folder:folder.path
  };
  const third=batch.jobs[2],first=JSON.stringify(batch.jobs[0]);
  const oldPng=await controller.previewJob(third),oldFolder=await controller.projectHandle(third);
  const revision=batch.revision;
  await controller.learn('重新分析，等待确认');
  results.draft=batch.approved&&batch.revision===revision&&!batch.instructions;
  await controller.renderAllJobs(third.id,{restart:true});
  const imported=await controller.create(folderRoot,{skill,files:[makeSource('无样张.jpg')]});
  await controller.approve(skill);
  await controller.locateAll({id:imported.jobs[0].id,correction:'明确右边'});
  await controller.renderAllJobs();
  results.importedOnly=importedOnly&&imported.jobs[0].status==='done';
  controller=AIPhotoBatchWorkbench.createController(provider);
  batch=await controller.open(folder);
  const newer=batch.jobs[2],prior=newer.history[0];
  results.references=orderedSamples&&pairCount===3;
  results.cached=steps.filter(s=>s==='3foreground').length===1&&steps.filter(s=>s==='3background').length===1&&
    steps.filter(s=>s==='1background').length===1&&steps.filter(s=>s==='3edit').length===2;
  results.versioned=otherGenerated===2&&newer.review!==third.review&&prior.review===third.review&&/\.jpg$/.test(newer.review)&&
    await controller.previewJob(prior)===oldPng&&JSON.stringify(batch.jobs[0])===first&&
    (await controller.projectHandle(newer,0)).path===oldFolder.path&&
    (await readProjectFolder(await controller.projectHandle(newer))).projectId!==(await readProjectFolder(oldFolder)).projectId;
  return results;
}

async function exerciseBatchReview(folder) {
  const wait=async ready=>{
    for(let i=0;i<150;i++){
      if(ready())return;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    throw new Error('审查视图未就绪 '+($('#batchReviewMessage')?.textContent||$('.batch-error')?.textContent||''));
  };
  await AIPhotoBatchPanel.open();
  const previous=window.__mock.pickResult;
  try{
    window.__mock.pickResult=folder;
    $('[data-batch-action="open"]').click();
    const sample=$('.batch-pane[data-side="before"] img'),after=$('.batch-pane[data-side="after"] img');
    await wait(()=>!$('[data-review="start"]').hidden&&sample.naturalWidth&&after.naturalWidth);
    const wheel=(image,deltaY)=>{
      const view=image.parentElement,rect=view.getBoundingClientRect();
      const clientX=Math.round(rect.left+rect.width*.72),clientY=Math.round(rect.top+rect.height*.28);
      const point=()=>{
        const bounds=image.getBoundingClientRect();
        return [(clientX-bounds.left)/bounds.width,(clientY-bounds.top)/bounds.height];
      };
      const before=point(),transform=image.style.transform;
      view.dispatchEvent(new WheelEvent('wheel',{clientX,clientY,deltaY,cancelable:true}));
      return transform!==image.style.transform&&point().every((value,i)=>Math.abs(value-before[i])<.001);
    };
    const synced=()=>sample.style.transform===after.style.transform;
    const linked=wheel(sample,120)&&synced()&&wheel(after,-60)&&synced();
    $('#batchLinkBtn').click();
    const left=sample.style.transform;
    const separate=wheel(after,90)&&sample.style.transform===left&&!synced();
    $('#batchLinkBtn').click();
    const relinked=synced(),sampleTransform=sample.style.transform;
    const stack=$('#batchSampleStack'),stackBtn=$('#batchStackBtn'),flip=$('[data-stack="compare"]');
    const shownSample=()=>stack.querySelector('img:not([hidden])');
    const startsSplit=stack.hidden&&stackBtn.offsetWidth>0;
    stackBtn.click();
    const edited=shownSample();
    const stacked=startsSplit&&!stack.hidden&&edited.src===after.src&&stack.clientWidth>after.parentElement.clientWidth*1.9&&
      edited.style.transform===sampleTransform&&wheel(edited,-120);
    for(const [type,x] of [['pointerdown',20],['pointermove',44],['pointerup',44]]){
      edited.parentElement.dispatchEvent(new PointerEvent(type,{pointerId:13,clientX:x,clientY:20}));
    }
    const stackTransform=edited.style.transform;
    flip.click();
    const switched=shownSample().src===sample.src&&flip.getAttribute('aria-pressed')==='true'&&
      shownSample().style.transform===stackTransform&&shownSample().offsetWidth===after.naturalWidth&&
      getComputedStyle(shownSample()).objectFit==='contain'&&stack.querySelector('.batch-pane-title').textContent==='原图';
    flip.click();
    const backToSample=shownSample()===edited&&edited.style.transform===stackTransform;
    $('[data-stack="close"]').click();
    const splitAgain=stack.hidden&&!shownSample()&&synced()&&sample.style.transform===sampleTransform;
    stackBtn.click();
    flip.click();
    const visible=()=>$('#batchPreview img:not([hidden])');
    const toggle=$('#batchCompareBtn');
    $('[data-review="start"]').click();
    await wait(()=>visible()&&!toggle.disabled);
    const result=visible(),view=$('#batchPreview .batch-pane-view');
    const initial=result.alt==='成片'&&$('#batchReviewCount').textContent==='1 / 2'&&$('[data-review="prev"]').disabled;
    $('#batchPreview [data-cmp-zoom="actual"]').click();
    for(const [type,x] of [['pointerdown',20],['pointermove',40],['pointerup',40]]){
      view.dispatchEvent(new PointerEvent(type,{pointerId:11,clientX:x,clientY:20}));
    }
    toggle.click();
    const original=visible();
    const pixel=image=>{
      const ctx=mk(1,1).getContext('2d');
      ctx.drawImage(image,-22,-38);
      return ctx.getImageData(0,0,1,1).data[0];
    };
    const aligned=original.alt==='原图'&&original.naturalWidth===80&&original.naturalHeight===120&&
      pixel(result)>185&&pixel(original)!==pixel(result)&&toggle.getAttribute('aria-pressed')==='true'&&
      original.style.transform===result.style.transform&&original.style.transform.includes('20px')&&
      $('#batchPreview [data-pane-zoom]').textContent==='100%';
    toggle.click();
    const restored=visible()===result&&toggle.getAttribute('aria-pressed')==='false';
    $('[data-review="next"]').click();
    await wait(()=>visible()&&!toggle.disabled);
    const navigation=$('#batchReviewCount').textContent==='2 / 2'&&$('[data-review="next"]').disabled&&
      $('.batch-thumb.active')===$$('.batch-thumb')[2]&&$('#batchReviewName').textContent==='样图三.jpg';
    const selector=$('#batchReviewVersion');
    $('#batchPreview [data-cmp-zoom="actual"]').click();
    const current=visible(),hasVersions=!selector.hidden&&selector.value==='1'&&selector.options.length===2;
    selector.value='0';selector.dispatchEvent(new Event('change',{bubbles:true}));
    await wait(()=>visible()&&visible()!==current);
    const history=hasVersions&&selector.value==='0'&&visible().style.transform===current.style.transform;
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft'}));
    await wait(()=>visible()&&$('#batchReviewCount').textContent==='1 / 2');
    $$('.batch-thumb')[2].click();
    await wait(()=>visible()&&$('#batchReviewCount').textContent==='2 / 2');
    $('[data-batch-action="preview"]').click();
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
    await new Promise(resolve=>setTimeout(resolve,80));
    const stackRestored=$('#batchPreview').hidden&&!stack.hidden&&!stack.inert&&shownSample().src===sample.src;
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
    const closed=$('#batchPreview').hidden&&stack.hidden&&!visible()&&sample.style.transform===sampleTransform&&!sample.closest('.batch-pane').inert;
    const action=name=>$('[data-batch-action="'+name+'"]').click();
    action('edit-location');
    await wait(()=>$('#batchPreview canvas'));
    const inspect=!!$('[data-batch-correction]')&&toggle.hidden&&!$('#batchLocationHint').hidden;
    action('cancel-location');
    action('edit-analysis');
    const analysis=!!$('#batchGuidance')&&!!$('[data-batch-action="learn"]');
    action('cancel-edit');
    action('edit-skill');
    const field=$('[data-rule="0"][data-rule-field="instruction"]');
    field.value='重修肩线';field.dispatchEvent(new Event('input',{bubbles:true}));
    action('revise');
    await wait(()=>!$('#batchSkillTitle')&&!!$('.batch-history'));
    action('edit-skill');
    const revised=$('[data-rule="0"][data-rule-field="instruction"]').value==='重修肩线'&&
      $('#batchSkillHistory').options.length===2&&$$('.batch-job[data-status="pending"]').length===2&&
      $$('.batch-job[data-status="skipped"]').length===1;
    action('cancel-edit');
    action('preview');
    await wait(()=>visible()&&!toggle.disabled);
    const retained=selector.selectedOptions[0].textContent==='历史 V1';
    $('[data-review="close"]').click();
    const directory=await showDirectoryPicker({mode:'readwrite'});
    let requestPrompt='',generations=0;
    const retryController=AIPhotoBatchWorkbench.createController({
      analyze:async request=>{
        requestPrompt=request.prompt;
        return {summary:'单张定位',targets:[
          {ruleId:'edit-1',status:'apply',confidence:.95,regions:[{polygon:[
            {x:.1,y:.1},{x:.5,y:.1},{x:.5,y:.5},{x:.1,y:.5}
          ]}]},
          {ruleId:'edit-2',status:'absent',confidence:.95,reason:'无',regions:[]}
        ]};
      },
      generate:async()=>{generations++;throw new Error('模拟新版生成失败')}
    });
    let batch=await retryController.open(directory);
    const prior=await retryController.previewJob(batch.jobs[0].history[0]),id=batch.jobs[0].id;
    await retryController.locateAll({id,correction:'只修改左肩'});
    const single=requestPrompt.includes('只修改左肩')&&batch.jobs[0].plan.regions[0].prompt.includes('重修肩线')&&
      batch.jobs.map(job=>job.status).join(',')==='ready,skipped,pending';
    await retryController.renderAllJobs(id);
    batch=await retryController.open(directory);
    const failed=batch.jobs[0];
    const safeFailure=generations===1&&failed.status==='error'&&failed.phase==='render'&&!failed.review&&
      failed.history.length===1&&await retryController.previewJob(failed.history[0])===prior&&
      (await retryController.projectHandle(failed,0)).path!==(await retryController.projectHandle(failed)).path;
    await retryController.locateAll({restart:true});
    const restarted=batch.jobs.map(job=>job.status).join(',')==='ready,skipped,ready'&&
      batch.jobs[0].history.length===2&&!batch.jobs[0].checkpoint&&!batch.jobs[0].remoteTasks;
    // 模拟升级前已经提交、尚未取回的按区域任务，不能再发起新拆分。
    const pending=batch.jobs[2];
    pending.phase='render';pending.status='error';
    pending.remoteTasks={'edit-1-1':{id:'legacy-remote'}};
    await putProjectFile(directory,'批次.json',JSON.stringify(batch));
    let resumedOld=false;
    const legacy=AIPhotoBatchWorkbench.createController({generate:async(request,label,onTask,resume)=>{
      resumedOld=resume?.id==='legacy-remote'&&request.edit.key==='edit-1-1'&&!request.edit.step;
      const image=await AIPhotoBatchEdit.loadImage(request.source),copy=mk(image.naturalWidth,image.naturalHeight);
      const ctx=copy.getContext('2d');ctx.drawImage(image,0,0);ctx.fillStyle='red';ctx.fillRect(14,16,16,20);
      const src=copy.toDataURL();
      return {src,image:await AIPhotoBatchEdit.loadImage(src),prompt:request.edit.prompt,info:{taskId:resume?.id}};
    }});
    const priorBatch=await legacy.open(directory);
    await legacy.renderAllJobs(pending.id);
    const legacyResume=resumedOld&&priorBatch.jobs[2].status==='done'&&priorBatch.jobs[2].history.length===2;
    return {linked,separate,relinked,stacked,switched,backToSample,splitAgain,stackRestored,
      initial,aligned,restored,navigation,closed,history,inspect,analysis,revised,retained,single,safeFailure,restarted,legacyResume};
  }finally{
    window.__mock.pickResult=previous;
    await AIPhotoBatchPanel.close();
  }
}

async function exerciseGenerationResume() {
  const originalFetch=window.fetch, originalTimer=window.setTimeout;
  const originalConfig=loadConfig;
  const canvas=mk(20,20), ctx=canvas.getContext('2d');
  ctx.fillStyle='#48a';ctx.fillRect(0,0,20,20);
  const src=canvas.toDataURL('image/png'), origin='https://grsaiapi.com';
  const api=origin+'/v1/api/generate', resultUrl=origin+'/v1/api/result?id=mock-task';
  let posts=0, polls=0, uploadedRatio='', taskInfo=null;
  let submitted=null;
  const config={imageUrl:api,imageKey:'test-key',imageModel:'test-model'};
  const payload={model:config.imageModel, image:[src], prompt:'测试局部生成', aspectRatio:'4:3'};
  window.setTimeout=(callback,delay,...args)=>originalTimer(callback,delay===2000?0:delay,...args);
  window.fetch=(url,options)=>{
    if(String(url)===api){
      if(JSON.parse(options.body).prompt==='主体参考顺序测试'){
        submitted=JSON.parse(options.body).images;
        return Promise.resolve(Response.json({status:'success',results:[{b64_json:src.split(',')[1]}]}));
      }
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
    const references=[mk(12,12).toDataURL(),mk(15,15).toDataURL()];
    loadConfig=()=>config;
    await AIPhotoBatchWorkbench.generateEdit({source:src,references,edit:{taskPrompt:'主体参考顺序测试'}},'检查参考顺序');
    const ordered=submitted?.length===3&&[src,...references].every((value,i)=>value===submitted[i]);
    return {posts,polls,uploadedRatio,transient,ordered,taskId:result.info.taskId,resultCount:generationImageValues(result.data).length};
  }finally{
    loadConfig=originalConfig;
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
      save: async (options) => { (m.saveOptions = m.saveOptions || []).push(options); return m.saveResult }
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
    const tint=await cdp.evaluate(`(async()=>{
      const layer=state.layers[0],cv=$('#maskOverlay'),ctx=cv.getContext('2d');
      const rgba=(x,y)=>Array.from(ctx.getImageData(x,y,1,1).data);
      const css=getComputedStyle(cv),mask=layer.mask;
      const colored=css.display==='block'&&css.mixBlendMode==='normal'&&Number(css.opacity)>0&&
        Number(css.opacity)<1&&rgba(5,5).join(',')==='0,200,255,255'&&rgba(30,40)[3]===0;
      $('#showMaskTint').click();
      const off=css.display==='none';
      $('#paintMask').click();
      const retained=!$('#showMaskTint').checked;
      $('#showMaskTint').click();
      $('#eraseMask').click();
      const on=css.display==='block'&&mask===layer.mask;
      layer.x=10;layer.maskFeather=3;
      await renderLayerStack();
      const painted=await layerCanvas(layer),alpha=painted.getContext('2d').getImageData(0,0,60,80).data;
      const projected=rgba(5,5)[3]===0&&rgba(40,40)[3]<20&&rgba(31,40)[3]>50&&rgba(31,40)[3]<205&&
        ctx.getImageData(0,0,60,80).data.every((v,i)=>i%4!==3||v===alpha[i]);
      layer.x=0;layer.maskFeather=0;
      $('#finishMask').click();
      return {colored,off,retained,on,projected,finished:css.display==='none'};
    })()`);
    check(Object.values(tint).every(Boolean),'蒙版颜色示意跟随擦除、平移和羽化，可临时关闭，完成后自动隐藏',tint);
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
      window.__mock.saveResult='/mock/exports/masked.jpg';
      window.__mock.saveOptions=[];
      await exportComposite();
      const bytes=window.__mock.files.get('/mock/exports/masked.jpg').bytes;
      const exportName=String(window.__mock.saveOptions?.[0]?.defaultPath||'').split(/[\\/]/).pop();
      let exif=null,xmpText='';
      for(let off=2;off+4<=bytes.length;){
        if(bytes[off]!==0xff)break;
        const marker=bytes[off+1];
        if(marker===0xda)break;
        const len=(bytes[off+2]<<8)|bytes[off+3];
        const payload=bytes.subarray(off+4,off+2+len);
        if(marker===0xe1){
          if(payload[0]===0x45&&payload[1]===0x78&&payload[2]===0x69&&payload[3]===0x66&&payload[4]===0&&payload[5]===0)exif=payload.slice(6);
          else if(new TextDecoder().decode(payload.slice(0,28))==='http://ns.adobe.com/xap/1.0/')xmpText=new TextDecoder().decode(payload.slice(29));
        }
        off+=2+len;
      }
      const ev=new DataView(exif.buffer,exif.byteOffset,exif.byteLength);
      const little=exif[0]===0x49;
      const ifd0=ev.getUint32(4,little),ifd0Count=ev.getUint16(ifd0,little),ifd0End=ifd0+2+ifd0Count*12;
      let orientation=0;
      for(let i=0;i<ifd0Count;i++){
        const entry=ifd0+2+i*12;
        if(ev.getUint16(entry,little)===0x0112)orientation=ev.getUint16(entry+8,little);
      }
      const ifd1=ev.getUint32(ifd0End,little);
      let thumbEntries=0,thumbOffset=0,thumbLength=0;
      if(ifd1){
        thumbEntries=ev.getUint16(ifd1,little);
        for(let i=0;i<thumbEntries;i++){
          const entry=ifd1+2+i*12,tag=ev.getUint16(entry,little);
          if(tag===0x0201)thumbOffset=ev.getUint32(entry+8,little);
          if(tag===0x0202)thumbLength=ev.getUint32(entry+8,little);
        }
      }
      const thumbBytes=exif.slice(thumbOffset,thumbOffset+thumbLength);
      const thumbImage=await createImageBitmap(new Blob([thumbBytes],{type:'image/jpeg'}));
      const thumbCanvas=mk(thumbImage.width,thumbImage.height),thumbCtx=thumbCanvas.getContext('2d');thumbCtx.drawImage(thumbImage,0,0);
      const thumbCenter=Array.from(thumbCtx.getImageData(Math.floor(thumbImage.width/2),Math.floor(thumbImage.height/2),1,1).data);
      const thumbCorner=Array.from(thumbCtx.getImageData(1,1,1,1).data);
      const text=new TextDecoder();
      const image=await createImageBitmap(new Blob([bytes],{type:'image/jpeg'}));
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
        moved,feather,unchangedEdge,psdMask,jpeg:bytes[0]===0xff&&bytes[1]===0xd8,exportName,
        orientation,artist:text.decode(exif).includes('Original photographer'),
        date:text.decode(exif).includes('2024:06:07 11:22:33'),
        oldThumbRemoved:!text.decode(exif).includes('OLDTHUMB_MARKER')&&!xmpText.includes('old-thumb'),
        xmp:xmpText.includes('Original copyright')&&xmpText.includes('tiff:Orientation="1"'),
        thumbEntries,thumbWidth:thumbImage.width,thumbHeight:thumbImage.height,thumbCenter,thumbCorner};
    })()`);
    check(painted.erased === 0 && painted.afterUndo === 255 && painted.afterRedo === 0 && painted.reopened === 0,
      '图像图层蒙版支持擦除、撤销、重做与保存重开', painted);
    check(painted.jpeg && painted.width === 60 && painted.height === 80 && painted.center[2] > 180 && painted.corner[0] > 240,
      '合并 JPG 在蒙版擦除处显示原图，其余保留上层', painted);
    check(painted.orientation === 1 && painted.artist && painted.date && painted.xmp && painted.oldThumbRemoved,
      '合并 JPG 保留拍摄日期、作者和 XMP，并更新方向', painted);
    check(painted.thumbEntries === 6 && painted.thumbWidth === 60 && painted.thumbHeight === 80 &&
      painted.thumbCenter[2] > 170 && painted.thumbCorner[0] > 200,
      '合并 JPG 重新生成 EXIF 缩略图，移除原缩略图与 XMP 旧缩略图', painted);
    check(painted.exportName === 'mask-original-合并结果.jpg',
      '合并 JPG 以当前项目名命名导出文件', painted.exportName);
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
    const adaptive=await cdp.evaluate('('+exerciseAdaptiveMask.toString()+')()');
    check(adaptive.expanded&&adaptive.distantOnly&&adaptive.tracked&&adaptive.compensated&&adaptive.feathered,
      '蓝线只定位，按部位扩展并追踪越界的轮廓和投影，过滤远处变化，保留外侧羽化',adaptive);
    const edges=await cdp.evaluate('('+exerciseEdgeRecovery.toString()+')()');
    check(edges.recovered>0&&edges.cleared&&edges.protectedDetail&&edges.guarded&&edges.singleAlpha,
      '轮廓补偿清除漏抠的帽沿和镜腿，保护相邻物件及羽化带的发丝亮度',edges);
    const masks=await cdp.evaluate('('+exerciseSubjectMasks.toString()+')()');
    check(masks.outward&&masks.sealed&&masks.shadow&&masks.badAlpha,
      '蒙版核心不减弱、近邻封闭远处分离、向外衰减，半透明投影补偿并拒绝伪透明底',masks);
    check(masks.badBackground&&masks.badPosition,'拒绝未移除主体的原样背景和明显错位的主体结果',masks);
    check(masks.compact&&masks.reusable&&masks.distinct&&masks.global&&masks.localMerged,
      '精简分析按主体共用轮廓，复用定位、隔离多人，全图调色跳过定位',masks);
    check(masks.rulesApplied,'审美规则独立保留动机、定位、手法、幅度、效果和保护项，明确禁止复制构图与姿态',masks);
    const batch = await cdp.evaluate('('+exerciseBatchRetouch.toString()+')('+JSON.stringify(jpegMetadataFixture().toString('base64'))+')');
    check(batch.staged && batch.learnAttachments>=2 && batch.initial.join(',')==='uncertain,uncertain,ready' && batch.stillUncertain && batch.blocked,
      '批量分析分阶段执行（先样图对比、再逐张单图定位），重复纠正先于生图', { staged: batch.staged, analysisLog: batch.analysisLog });
    check(batch.beforeResume.join(',')==='error,skipped,done' && batch.partialLayers===2 &&
      batch.final.join(',')==='done,skipped,done' && batch.firstRegionalCalls===1 && batch.otherGenerated===1 && batch.resumed,
      '失败后打开批次续跑，保留已分离主体和原生图任务，跳过图不生图', batch);
    check(batch.merged&&batch.cached,'主体多点一次修改，露出区域使用补全背景，重修复用主体与背景',batch);
    check(batch.adaptive,'成片 JPG 回贴超出定位边界的新增主体和背景补偿');
    check(batch.references,'仅在新提交的主体修改中按序附上无标记修前、修后样张，续查不重传',{references:batch.references});
    check(batch.importedOnly,'仅导入 Skill 时按规则执行，不带入上一批次的样张');
    check(batch.outside && batch.inside[0]>185 && batch.metadata && batch.files===2 && batch.reviewJpeg && batch.width===80 && batch.height===120,
      '生成阶段发送完整原图，回贴只保留语义包络内实际变化的像素，输出原图尺寸、原图 EXIF 与 JPG 成片', batch);
    check(batch.fullImageSent && batch.semantic && batch.envelopeRelaxed,
      'Skill 记录语义部位、动机与相对幅度，样图规则可接受覆盖整图的语义包络', { fullImageSent: batch.fullImageSent, semantic: batch.semantic, envelopeRelaxed: batch.envelopeRelaxed });
    check(batch.versions===3 && batch.undo===3 && batch.historicalTask==='saved-provider-task' && batch.nestedSave && batch.savedRules===2,
      '每张保留工作台图层和生图历史，重新打开后保存到原工程', batch);
    check(batch.adjusted, '打开批次工程后可从处理前裁片重调颜色并新增版本', batch);
    check(/^[\w-]+$/.test(batch.originalId) && batch.legacyRepair, '含中文和空格的待修文件名生成合法图层 id，旧版检查点图层 id 自动修复', { originalId: batch.originalId, legacyRepair: batch.legacyRepair });
    check(batch.draft&&batch.versioned,'重新分析先生成草稿，单张重修创建独立工程和成片，重开批次保留旧版及其他图片',batch);
    const review=await cdp.evaluate('('+exerciseBatchReview.toString()+')('+JSON.stringify(batch.folder)+')');
    check(review.linked&&review.separate&&review.relinked,'样图两侧滚轮缩放共用指针锚点，解除同步可独立缩放，重新同步后对齐',review);
    check(review.stacked&&review.switched&&review.backToSample&&review.splitAgain&&review.stackRestored,
      '样图叠加对比可原位切换，返回并排保留双栏位置，退出成片审查恢复样图对比',review);
    check(review.initial&&review.aligned&&review.restored,'批量审查在同一画布切换原图与成片，保留缩放和拖动位置',review);
    check(review.navigation&&review.closed,'审查按成片翻页及缩略图切换，退出后保留样图视图，旧请求不覆盖',review);
    check(review.history&&review.inspect&&review.analysis&&review.revised&&review.retained,
      '三步检查修正及历史切换，规则变更保留旧图和跳过状态',review);
    check(review.single&&review.safeFailure&&review.restarted,
      '单图纠正使用新规则，重修失败保留旧成片和独立工程，重新定位跳过已跳过项',review);
    check(review.legacyResume,'旧区域任务按原编号恢复，不重做主体拆分，不覆盖历史版本',review);
    const transport=await cdp.evaluate('('+exerciseGenerationResume.toString()+')()');
    check(transport.ordered,'Banana 请求体按待修主体、修前、修后排列三张图');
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
