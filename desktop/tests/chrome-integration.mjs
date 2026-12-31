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
  const editPrompt=subject.promptFor(groups[0],'direct',true);
  const rulesApplied=outputFields&&poseAware&&[shoulder.label,shoulder.intent,shoulder.target,shoulder.change,
    shoulder.magnitude,shoulder.expected,shoulder.protect].every(s=>editPrompt.includes(s))&&
    editPrompt.includes('以确认的规则为准')&&editPrompt.includes('禁止复制样张')&&editPrompt.includes('姿势、视角、构图')&&
    editPrompt.includes('完整原始照片')&&editPrompt.includes('不要分离主体')&&
    editPrompt.includes('图2是修前样张，图3是对应的修后样张')&&!editPrompt.includes('已分离的完整主体');
  const compact=lengths[0]<1000&&lengths[1]<1500&&edge===1024&&plan.absent.length===2&&
    !plan.issues.length&&groups.length===1&&groups[0].regions.length===6&&
    subject.promptFor(groups[0],'direct').includes('本次无样张')&&editPrompt.includes('压低帽顶');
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
  const outfitPrompt=subject.promptFor({subject:'模特',box:[0,0,1000,1000],outfit:'换成红色连衣裙'},'direct',false);
  const proportionOk=outfitPrompt.includes(subject.proportionLock)&&
    outfitPrompt.indexOf(subject.proportionLock)<outfitPrompt.indexOf('换成红色连衣裙')&&
    !outfitPrompt.includes('身体比例保持图1原样')&&
    editPrompt.includes(subject.proportionLock)&&
    editPrompt.indexOf(subject.proportionLock)<editPrompt.indexOf('1. ')&&
    !editPrompt.includes('遮挡部分不补画');
  const soft=subject.roundedMask(hard.slice(),w,h,10,0);
  const softness=soft[at(17,40)]<180&&soft[at(15,40)]<130&&soft[at(10,40)]===0;
  const cover=subject.coverMask(source,w,h);
  const coverSoft=subject.coverFeather>=24&&cover[at(19,30)]>200&&cover[at(0,30)]>0;
  return {sealed,outward,ramp,shadow,softness,coverSoft,badAlpha,badBackground,badPosition,lengths,compact,rulesApplied,proportionOk,reusable,distinct,localMerged,global:global.regions.length===1};
}

async function exerciseAspectRegistration(){
  const subject=AIPhotoBatchSubject,core=AIPhotoBatchEdit;
  const w=240,h=320;
  const scene=mk(w,h),s=scene.getContext('2d');
  const g=s.createLinearGradient(0,0,w,h);
  g.addColorStop(0,'#0f3050');g.addColorStop(.45,'#d98b4a');g.addColorStop(1,'#2f7a56');
  s.fillStyle=g;s.fillRect(0,0,w,h);
  for(let y=20;y<h;y+=37)for(let x=10;x<w;x+=29){
    s.fillStyle='hsl('+((x*7+y*3)%360)+' 65% '+(35+(x*3+y)%35)+'%)';
    s.beginPath();s.arc(x,y,6+(x+y)%5,0,7);s.fill()
  }
  s.fillStyle='#f5e6c8';s.fillRect(30,50,70,90);s.fillStyle='#301a2e';s.fillRect(110,120,90,80);
  const base=mk(w,h),b=base.getContext('2d');
  b.save();b.beginPath();b.ellipse(122,172,58,118,0,0,Math.PI*2);b.clip();b.drawImage(scene,0,0);b.restore();
  // 模拟模型把 3:4 原图画成 2:3：主体在候选里被缩小 0.65 并偏移，不能直接拉伸回原画布。
  const cand=mk(160,240);cand.getContext('2d').drawImage(base,2,10,156,208);
  const candImg=await core.loadImage(cand.toDataURL());
  const bounds=can=>{
    const t=mk(200,200),tx=t.getContext('2d');tx.drawImage(can,0,0,200,200);
    const d=tx.getImageData(0,0,200,200).data;let l=200,r=-1,top=200,bottom=-1;
    for(let y=0;y<200;y++)for(let x=0;x<200;x++)if(d[(y*200+x)*4+3]>128){
      if(x<l)l=x;if(x>r)r=x;if(y<top)top=y;if(y>bottom)bottom=y
    }
    return {l:l*w/200,r:(r+1)*w/200,t:top*h/200,b:(bottom+1)*h/200}
  };
  const baseBounds=bounds(base);
  const near=(a,c)=>['l','r','t','b'].every(k=>Math.abs(a[k]-c[k])<=2.5);
  let boxed=null,noBox=null;
  try{
    boxed=subject.normalize({image:candImg},'edit',{box:[280,180,750,1000]},scene,w,h,base);
    noBox=subject.normalize({image:candImg},'edit',{},scene,w,h,base);
  }catch(e){}
  const aligned=!!boxed&&boxed.width===w&&boxed.height===h&&near(bounds(boxed),baseBounds);
  const alignedNoBox=!!noBox&&noBox.width===w&&noBox.height===h&&near(bounds(noBox),baseBounds);
  // 与回贴前主体完全无关的平涂候选不能靠配准蒙混过关（保留透明底以通过前置透明校验，真正进入画幅配准分支）。
  const bad=mk(160,240),bx=bad.getContext('2d');bx.fillStyle='rgb(123,45,200)';bx.fillRect(40,60,80,120);
  const badImg=await core.loadImage(bad.toDataURL());
  let rejected=false,rejectedCandidate=false,rejectedMessage='';
  try{subject.normalize({image:badImg},'edit',{},scene,w,h,base)}
  catch(e){rejectedMessage=e.message;rejected=e.message.includes('画幅与原图不符');rejectedCandidate=!!e.candidate}
  // Grsai 请求体：原图 3:4 时显式写 3:4，已有指定画幅不被覆盖。
  const src=mk(30,40);src.getContext('2d').fillRect(0,0,30,40);
  const source=src.toDataURL('image/png');
  let sent='',explicit='',tier='';
  const originalFetch=window.fetch;
  window.fetch=(url,options)=>{
    if(String(url)==='https://grsaiapi.com/v1/api/generate'){
      const body=JSON.parse(options.body);
      if(body.prompt==='显式画幅测试')sent=body.aspectRatio;
      else if(body.prompt==='覆盖画幅测试')explicit=body.aspectRatio;
      else if(body.prompt==='档位覆盖测试')tier=body.imageSize;
      return Promise.resolve(Response.json({status:'success',results:[{b64_json:source.split(',')[1]}]}))
    }
    return originalFetch(url,options)
  };
  try{
    const config={imageUrl:'https://grsaiapi.com/v1/api/generate',imageKey:'k',imageModel:'nano-banana-3',serviceUrl:'http://127.0.0.1:9'};
    await postImageGeneration(config,{model:config.imageModel,image:[source],prompt:'显式画幅测试'},{model:config.imageModel});
    await postImageGeneration(config,{model:config.imageModel,image:[source],prompt:'覆盖画幅测试',aspectRatio:'4:3'},{model:config.imageModel});
    await postImageGeneration(config,{model:config.imageModel,image:[source],prompt:'档位覆盖测试'},{model:config.imageModel},1,{imageSize:'4K'})
  }finally{window.fetch=originalFetch}
  return {aligned,alignedNoBox,rejected,rejectedCandidate,rejectedMessage,sent,explicit,tier,
    width:boxed?.width,height:boxed?.height,
    ratios:[grsaiAspectRatio(3024,4032),grsaiAspectRatio(2316,3088),grsaiAspectRatio(1600,1200),grsaiAspectRatio(100,300)],
    baseBounds,boxed:bounds(boxed||base)};
}

async function exerciseOutfit(){
  const api=AIPhotoOutfit,core=AIPhotoBatchEdit,results={};
  const dir=(root,name)=>root.getDirectoryHandle(name,{create:true});
  const root=await dir(folderRoot,'换装测试'),one=await dir(root,'01'),two=await dir(root,'02');
  const canvas=mk(100,120),ctx=canvas.getContext('2d');
  ctx.fillStyle='#377';ctx.fillRect(0,0,100,120);
  ctx.fillStyle='#a43';ctx.fillRect(20,10,60,85);
  const png=await core.canvasBlob(canvas);
  for(const d of [one,two]){
    const a=await dir(d,'A'),b=await dir(d,'B');
    for(const name of d===one?['参考上衣.png','参考面部.png','IMG_001.png','IMG_002.png','IMG_003.png']:['IMG_099.png'])
      await putProjectFile(a,name,png);
    await putProjectFile(b,'试拍.png',png);
  }
  const projects=await api.scan(root),[p,q]=projects;
  const scopeCase=(uses,note)=>{
    const s=api.scope({refs:uses.map(use=>({use})),note});
    return {mode:s.mode,full:s.full,cats:[...s.replace].sort().join(','),keep:s.keepLabels.join(',')};
  };
  const scDefault=scopeCase([''],''),scDetail=scopeCase([api.detail],''),scAll=scopeCase(['全身搭配'],''),
    scTop=scopeCase(['替换上衣'],''),scSuit=scopeCase(['替换整套服装'],''),scShoes=scopeCase(['只参考鞋子'],''),
    scFace=scopeCase(['仅参考面部'],''),scKeep=scopeCase(['全身搭配'],'保留底图腰带和包包'),
    scOver=scopeCase(['全身搭配'],'只替换上衣，保留包袋');
  results.scope=scDefault.full&&scDefault.cats==='accessories,bag,bottom,dress,shoes,top'&&
    scDetail.full&&scDetail.mode==='all'&&scAll.full&&scAll.mode==='all'&&
    scTop.cats==='top'&&!scTop.full&&scTop.mode==='all'&&scSuit.full&&scSuit.cats===scAll.cats&&
    scShoes.cats==='shoes'&&!scShoes.full&&scFace.mode==='face'&&scFace.cats===''&&
    scKeep.full&&scKeep.cats==='accessories,bottom,dress,shoes,top'&&scKeep.keep.includes('腰带')&&scKeep.keep.includes('包包')&&
    scOver.cats==='top'&&!scOver.full&&scOver.keep==='包袋';
  results.scan=projects.length===2&&api.ready(p)&&!api.ready(q)&&!p.c&&!q.c&&
    api.purposes(p.data.refs).filter(t=>t===api.detail).length===3&&api.infer('参考面部.jpg')==='仅参考面部'&&
    api.purposes([{use:'仅参考面部'},{use:''}])[1]==='';
  const person={id:'p',label:'人物',type:'subject',bbox:{x:.1,y:0,width:.4,height:.9},occluded_by:['desk','tree'],occludes:['desk']};
  const desk={id:'desk',label:'桌子',type:'occluder',bbox:{x:.2,y:.5,width:.6,height:.4}};
  const tree={...desk,id:'tree',label:'树'};
  const merged=combinedSplitTargets([person,desk,tree],[person,desk,tree]);
  const prompt=buildLayerPrompt(merged[0],[person,desk,tree]);
  results.group=merged.length===2&&merged[0].elementIds.join(',')==='p,desk'&&merged[0].bbox.width>.69&&
    prompt.includes('桌子')&&prompt.includes('投影')&&prompt.includes('遮挡物：树');
  const fg=mk(100,120),ink=fg.getContext('2d');
  ink.fillStyle='#101010';ink.fillRect(20,10,50,50);
  ink.fillStyle='rgba(0,0,0,.4)';ink.fillRect(20,60,78,30);
  const mix=mk(100,120),scene=mix.getContext('2d');
  scene.fillStyle='#aaa';scene.fillRect(0,0,100,120);scene.drawImage(fg,0,0);
  const cut=makeImageLayer('主体',fg.toDataURL());
  Object.assign(cut,{naturalWidth:100,naturalHeight:120,elementId:'one'});
  const rest=await makeRemainingLayer({width:100,height:120,src:mix.toDataURL()},[cut]);
  const old=scene.getImageData(77,70,1,1).data[0];
  scene.clearRect(0,0,100,120);scene.drawImage(await loadImage(rest.src),0,0);scene.drawImage(fg,0,0);
  const check=scene.getImageData(77,70,1,1).data;
  results.shadow=check[3]===255&&Math.abs(check[0]-old)<2&&
    alreadyWithinSelection(await loadImage(cut.src),{x:.2,y:.08,width:.5,height:.42},100,120);
  const keyOf=async blob=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer())),v=>v.toString(16).padStart(2,'0')).join('');
  const pngKey=await keyOf(png),subjectApi=AIPhotoBatchSubject;
  const steps=[],chunks=[];
  let commands=true,scopeRule=true,sourceIsBase=true;
  const provider={
    analyze:async r=>{
      if(r.name==='outfit_review'){
        results.review=r.images.length===4&&r.prompt.includes('图4是人脸参考')&&r.prompt.includes('脸颈色差')&&
          r.prompt.includes('人体比例')&&r.prompt.includes('接触阴影')&&r.prompt.includes('图2生成结果')&&
          r.prompt.includes('换装范围：仅替换上衣')&&r.prompt.includes('范围外元素是否保持原样');
        return {warning:'请复核袖口'};
      }
      if(r.name==='outfit_references'){
        chunks.push(r.images.length);commands&&=r.prompt.includes('全身穿搭')&&r.prompt.includes('袖口');
        return {description:'宽松上衣',proportions:'下摆及胯',insufficient:false};
      }
      return {subject:'人物和桌子',pose:'桌面挡住腿',box:[150,0,850,970],uncertain:false};
    },
    generate:async r=>{
      const {step,taskPrompt}=r.edit;
      steps.push(step);
      commands&&=step==='direct'&&r.references.length===5&&r.references.every(src=>src.startsWith('data:image/jpeg'))&&
        taskPrompt.includes('图2（参考1）')&&taskPrompt.includes('下摆及胯')&&taskPrompt.includes('仅参考面部')&&
        taskPrompt.includes('桌面挡住腿')&&taskPrompt.includes('不要分离主体')&&taskPrompt.includes('完整原始照片')&&
        taskPrompt.includes(subjectApi.shadowKeep)&&taskPrompt.includes(subjectApi.proportionLock)&&
        !taskPrompt.includes('缺少比例依据时沿用底图')&&!taskPrompt.includes('被画面裁切或完全遮挡的脚部')&&
        !taskPrompt.includes('真实 Alpha')&&!taskPrompt.includes('透明 PNG');
      scopeRule&&=taskPrompt.includes('【换装范围】')&&taskPrompt.includes('仅替换：上衣')&&
        taskPrompt.includes('鞋履、包袋、配饰保持图1原样')&&taskPrompt.includes('以换装范围为准')&&
        !taskPrompt.includes('未标注替换的衣物、配饰');
      const sourceImg=await core.loadImage(r.source);
      sourceIsBase&&=r.source.startsWith('data:image/jpeg')&&sourceImg.naturalWidth===100&&sourceImg.naturalHeight===120;
      const out=mk(100,120),paint=out.getContext('2d');
      paint.drawImage(canvas,0,0);
      paint.fillStyle='#347';paint.fillRect(27,18,40,45);
      if(steps.length===1)queue.pause();
      const src=out.toDataURL();
      return {src,image:await core.loadImage(src),info:{model:'模拟'}};
    }
  };
  const queue=api.controller(provider);
  await queue.run(projects);
  results.pause=steps.join()==='direct'&&queue.paused&&!!p.data.jobs[0].resultId&&!q.c;
  const [resumed]=await api.scan(one),j=resumed.data.jobs[0];
  await queue.run([resumed]);
  results.order=commands&&scopeRule&&sourceIsBase&&steps.join()==='direct'&&chunks.length===2;
  if(j.status!=='done'||!j.resultId||!j.output)throw Error('换装自动输出失败 '+JSON.stringify({error:j.error,project:resumed.error,steps,results,status:j.status,resultId:j.resultId,output:j.output}));
  const output=await (await resumed.store.getDirectoryHandle('工程')).getDirectoryHandle(j.resultId);
  const snap=await readProjectFolder(output),layers=snap.project.layers;
  const jpg=await (await projectFileHandle(resumed.store,j.result)).getFile();
  const rgba=async(src,x,y)=>{
    const temp=mk(100,120).getContext('2d');temp.drawImage(await core.loadImage(src),0,0);
    return temp.getImageData(x,y,1,1).data;
  };
  const jpgCorner=await rgba(await readFile(jpg),1,1),jpgChanged=await rgba(await readFile(jpg),40,30);
  const resultLayer=layers[0],originalLayer=layers[1];
  const directPrompt=resultLayer.generationPrompt||'';
  let fullMaskW=0,fullMaskH=0,fullMaskAt=()=>-1,fullPartial=0;
  if(resultLayer.mask){
    const maskImage=await core.loadImage(resultLayer.mask);
    fullMaskW=maskImage.naturalWidth;fullMaskH=maskImage.naturalHeight;
    const maskCanvas=mk(fullMaskW,fullMaskH),maskCtx=maskCanvas.getContext('2d');maskCtx.drawImage(maskImage,0,0);
    const maskData=maskCtx.getImageData(0,0,fullMaskW,fullMaskH).data;
    fullMaskAt=(x,y)=>maskData[(y*fullMaskW+x)*4+3];
    for(let i=3;i<maskData.length;i+=4)if(maskData[i]>0&&maskData[i]<255)fullPartial++;
  }
  results.fullMask=fullMaskW===100&&fullMaskH===120&&fullMaskAt(40,30)===255&&fullMaskAt(30,20)===255&&
    fullMaskAt(1,1)===0&&fullPartial>0&&resultLayer.naturalWidth===100&&resultLayer.naturalHeight===120&&
    resultLayer.x===0&&resultLayer.y===0&&resultLayer.scale===1&&originalLayer===layers[1];
  results.files=j.warnings.includes('请复核袖口')&&layers.length===2&&
    resultLayer.batchRole==='result'&&resultLayer.name==='换装结果'&&resultLayer.visible&&
    resultLayer.mask?.startsWith('data:image/png;base64,')&&
    originalLayer.name==='原图'&&originalLayer.sourceImage===true&&originalLayer.visible===true&&
    layers.every(layer=>!layer.splitBackgroundId)&&!layers.some(layer=>/地面阴影|背景补偿|换装后人物/.test(layer.name))&&
    directPrompt.includes('完整原始照片')&&directPrompt.includes('不要分离主体')&&directPrompt.includes('仅替换：上衣')&&
    directPrompt.includes('【换装范围】')&&!directPrompt.includes('真实 Alpha')&&
    !j.candidate&&!j.edit&&Object.keys(j.assets||{}).length===0&&
    Math.abs(jpgCorner[1]-0x77)<20&&Math.abs(jpgCorner[2]-0x77)<20&&
    jpgChanged[2]>90&&Math.abs(jpgChanged[0]-0x33)<28&&jpgChanged[2]-jpgChanged[1]>25&&results.fullMask;
  const noRestore=typeof api.controller({}).restoreShadow==='undefined'&&!('restoring' in api.controller({}));
  const manifestOf=async dir=>JSON.parse(await (await projectFileHandle(dir,'批次.json')).getFile().then(file=>file.text()));
  const rootNames=async root=>{const names=[];for await(const h of root.values())names.push(h.name);return names.sort()};
  const cleanRoot=(await rootNames(resumed.root)).join()==='A,B,C';
  results.reviewGate=j.status==='done'&&!!j.output&&cleanRoot&&
    resumed.store.name.startsWith('换装-01-')&&!!(await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(resumed.store,'批次.json')));
  const exported=await (await projectFileHandle(resumed.c,j.output)).getFile();
  const exportedBytes=new Uint8Array(await exported.arrayBuffer());
  const reviewedBytes=new Uint8Array(await jpg.arrayBuffer());
  const exportedJpeg=exportedBytes[0]===0xff&&exportedBytes[1]===0xd8&&
    exportedBytes.length===reviewedBytes.length&&exportedBytes.every((value,index)=>value===reviewedBytes[index]);
  results.autoOutput=j.status==='done'&&j.output==='AI-试拍.jpg'&&j.approved&&j.version===1&&(j.history||[]).length===0&&(await readFile(exported)).length>0&&
    exportedJpeg&&
    !!(await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(resumed.c,'AI-试拍.jpg')))&&
    (await rootNames(resumed.root)).join()==='A,B,C';
  const revisionBefore=(await manifestOf(resumed.store)).revision;
  const legacyText=await readFile(jpg.slice(0,jpg.size,'image/jpeg'));
  const cFile=()=>projectFileHandle(resumed.c,j.output).then(handle=>handle.getFile());
  const different=legacyText.replace(/(base64,.{12})(.)/,(_,start,ch)=>start+(ch==='A'?'B':'A'));
  await putProjectFile(resumed.c,j.output,different);
  const [mismatch]=await api.scan(one);
  results.protectedOutput=mismatch.data.jobs[0].status==='review'&&!mismatch.data.jobs[0].approved&&
    different!==legacyText&&await (await cFile()).text()===different;
  await putProjectFile(resumed.c,j.output,legacyText);
  const [repaired]=await api.scan(one);
  const repairedBytes=new Uint8Array(await (await cFile()).arrayBuffer());
  const [reopened]=await api.scan(one);
  results.repairedOutput=repaired.data.jobs[0].status==='done'&&reopened.data.jobs[0].status==='done'&&
    repairedBytes.length===reviewedBytes.length&&repairedBytes.every((v,i)=>v===reviewedBytes[i])&&
    (await manifestOf(resumed.store)).revision===revisionBefore;
  await queue.save(resumed);
  const savedManifest=await manifestOf(resumed.store);
  results.save=savedManifest.revision===revisionBefore+1&&savedManifest.jobs[0].output==='AI-试拍.jpg'&&savedManifest.format==='aiphoto-outfit-v2'&&
    savedManifest.work?.name==='01'&&/^[a-f0-9]{64}$/.test(savedManifest.work?.sig||'');
  const previous=state.layers,generate=generateImageWithTask;
  try{
    state.layers=layers;
    generateImageWithTask=async(_,payload)=>{
      results.single=payload.image[0]===layers[0].src&&payload.image[1]==='示例'&&payload.image.length===2&&
        payload.prompt.includes('调整上衣')&&payload.prompt.includes(AIPhotoBatchSubject.proportionLockLayer);
      return {src:layers[0].src,image:await core.loadImage(layers[0].src)};
    };
    await requestRegenerate(layers[0],'调整上衣',['示例'],{});
  }finally{state.layers=previous;generateImageWithTask=generate}
  await queue.run([resumed],{only:j,redo:true});
  try{await queue.save(p);results.stale=false}
  catch(error){results.stale=error.message.includes('清单已变更')}
  results.version=j.resultId==='试拍--v2'&&j.status==='done'&&j.output==='AI-试拍--v2.jpg'&&j.approved&&j.version===2&&
    j.history?.length===1&&j.history[0].resultId==='试拍'&&j.history[0].output==='AI-试拍.jpg'&&
    await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(resumed.c,'AI-试拍.jpg'))&&
    await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(resumed.c,'AI-试拍--v2.jpg'))&&steps.join()==='direct,direct';
  const [staleResumed]=await api.scan(one),sj=staleResumed.data.jobs[0];
  // 旧版按主体拆分的检查点不再复用，待完成图片直接按底图重新生成。
  sj.status='pending';sj.pipeline='subjects';sj.assets={};sj.edit=null;
  const beforeStale=steps.length;
  await queue.run([staleResumed],{only:sj});
  results.staleSplit=sj.status==='done'&&steps.slice(beforeStale).join()==='direct'&&sj.resultId==='试拍--v3'&&
    sj.output==='AI-试拍--v3.jpg'&&sj.version===3&&sj.history?.length===2;
  const legacyRoot=await dir(folderRoot,'旧工程迁移'),la=await dir(legacyRoot,'A'),lb=await dir(legacyRoot,'B'),lc=await dir(legacyRoot,'C');
  await putProjectFile(la,'参考上衣.png',png);await putProjectFile(la,'全身搭配.txt','');await putProjectFile(lb,'旧底图.png',png);
  await putProjectFile(lc,'批次.json',JSON.stringify({format:'aiphoto-outfit-v1',id:'legacy-outfit',analysis:'旧分析',note:'',groupUse:'全身搭配',warning:'',revision:2,
    refs:[{name:'参考上衣.png',key:pngKey,manual:false,use:'全身搭配'}],
    jobs:[{name:'旧底图.png',key:pngKey,status:'done',created:1,warnings:['旧审查提示'],assets:{},edit:null,candidate:null,output:'旧底图'}]}));
  const legacyJpeg=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.9));
  await putProjectFile(lc,'审查 JPG/旧底图.jpg',legacyJpeg);
  await putProjectFile(lc,'工程/旧底图/项目.aiphoto.json','{}');
  const [legacyProject]=await api.scan(legacyRoot),lj=legacyProject.data.jobs[0];
  results.migrate=legacyProject.migrated&&legacyProject.data.format==='aiphoto-outfit-v2'&&lj.resultId==='旧底图'&&
    lj.result==='审查图/旧底图.jpg'&&lj.status==='done'&&lj.output==='AI-旧底图.jpg'&&lj.approved&&
    legacyProject.store?.name==='换装-旧工程迁移-legac'&&legacyProject.data.work?.name==='旧工程迁移'&&
    !!(await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(legacyProject.store,'批次.json')))&&
    !!(await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(legacyProject.store,'审查图/旧底图.jpg')))&&
    !!(await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(legacyProject.store,'工程/旧底图/项目.aiphoto.json')));
  await AIPhotoOutfitPanel.open();
  const host=$('#outfitWorkspace');
  results.buttons=!!host.querySelector('[data-action="save"]')&&!!host.querySelector('[data-action="load"]');
  const marked=await dir(folderRoot,'整组标注'),a=await dir(marked,'A'),b=await dir(marked,'B');
  await putProjectFile(a,'IMG_011.png',png);
  await putProjectFile(a,'参考面部.png',png);
  await putProjectFile(a,'说明.txt','参考面部');
  await putProjectFile(b,'底图.png',png);
  await putProjectFile(b,'参考上衣.txt','');
  const [unmarked]=await api.scan(marked);
  await putProjectFile(a,'全身搭配.txt','');
  const [tagged]=await api.scan(marked);
  const allUse=(p,t)=>api.ready(p)&&p.data.refs.length===2&&p.data.refs.every(r=>r.use===t);
  results.groupLabel=!api.ready(unmarked)&&allUse(tagged,'全身搭配');
  let labelsSent=false;
  const testQueue=api.controller({analyze:async ({images,prompt})=>{
    labelsSent=images.length===2&&prompt.includes('参考1：全身搭配')&&prompt.includes('参考2：全身搭配');
    return {description:'整套搭配',proportions:'下摆及胯',insufficient:false};
  }});
  await testQueue.run([tagged],{analysisOnly:true});
  const [cached]=await api.scan(marked);
  results.groupAnalyze=labelsSent&&!!cached.data.analysis&&allUse(cached,'全身搭配');
  await host.ondrop({preventDefault(){},stopPropagation(){},dataTransfer:{items:[{getAsFileSystemHandle:async()=>marked}]}});
  const fields=[...host.querySelectorAll('[data-use]')];
  const typeUse=value=>{
    fields[0].value=value;
    for(const name of ['input','change'])fields[0].dispatchEvent(new Event(name,{bubbles:true}));
  };
  typeUse('只参考鞋子');
  const singleOverride=fields[0].value==='只参考鞋子'&&fields[1].value==='全身搭配';
  typeUse('');
  results.groupInput=singleOverride&&fields[0].value==='全身搭配'&&!host.querySelector('[data-action="run"]').disabled;
  window.__mock.files.delete(a.path+'/全身搭配.txt');
  const [removed]=await api.scan(marked);
  await putProjectFile(a,'参考上衣.TXT','忽略正文');
  const [renamed]=await api.scan(marked);
  results.groupReload=!removed.data.analysis&&!api.ready(removed)&&!renamed.data.analysis&&allUse(renamed,'参考上衣');
  await host.ondrop({preventDefault(){},stopPropagation(){},dataTransfer:{items:[{getAsFileSystemHandle:async()=>root}]}});
  host.querySelector('[data-project="1"]').click();
  const input=host.querySelector('[data-use]');
  const run=host.querySelector('[data-action="run"]');
  const gated=run.disabled;
  input.value='只参考上衣版型';input.dispatchEvent(new Event('input',{bubbles:true}));
  await AIPhotoBatchPanel.open();await AIPhotoOutfitPanel.open();
  results.ui=gated&&!run.disabled&&input.value==='只参考上衣版型'&&host.offsetWidth>0&&$('#batchWorkspace').offsetWidth===0&&host.contains($('#appFooter'));
  const find=selector=>host.querySelector(selector);
  const wait=async fn=>{
    for(let n=0;n<200;n++){if(fn())return;await new Promise(resolve=>setTimeout(resolve,10))}
    throw Error('换装对比未准备好 '+[...host.querySelectorAll('.batch-pane-empty')].map(x=>x.textContent).join(' '));
  };
  const ready=()=>!find('#outfitStackBtn').hidden;
  const click=selector=>find(selector).click();
  const select=async mode=>{click('[data-action="'+mode+'"]');await wait(ready)};
  click('[data-project="0"]');
  await wait(ready);
  const before=find('.batch-pane[data-side="before"] img'),after=find('.batch-pane[data-side="after"] img');
  const picture=()=>find('.pair-stack img:not([hidden])');
  const press=side=>click('[data-cmp-zoom="in"][data-cmp-side="'+side+'"]');
  click('#outfitLinkBtn');
  const oldLeft=before.style.transform;
  press('after');
  const independent=oldLeft===before.style.transform&&oldLeft!==after.style.transform;
  click('#outfitLinkBtn');
  const sync=before.style.transform===after.style.transform;
  await select('result');
  await wait(()=>before.naturalWidth>0&&after.naturalWidth>0&&after.src.startsWith('data:image/jpeg')&&before.src!==after.src);
  results.subjectPair=before.closest('.batch-pane').querySelector('strong').textContent==='B 底图'&&
    after.closest('.batch-pane').querySelector('strong').textContent==='审查图'&&before.src!==after.src&&
    !find('[data-action="edit"]')&&!find('[data-action="foreground"]')&&!find('[data-action="background"]');
  click('[data-cmp-side="before"][data-cmp-zoom="actual"]');
  const viewport=before.parentElement;
  for(const [type,x] of [['pointerdown',20],['pointermove',45],['pointerup',45]]){
    viewport.dispatchEvent(new PointerEvent(type,{pointerId:12,clientX:x,clientY:20}));
  }
  const splitTransform=after.style.transform;
  results.linked=sync&&independent&&splitTransform===before.style.transform&&/translate\(25(?:\.0+)?px/.test(splitTransform);
  if(!results.linked)results.pan={sync,independent,splitTransform,left:before.style.transform};
  click('#outfitStackBtn');
  const starts=picture().src===after.src&&picture().style.transform===splitTransform;
  press('stack');
  const stackedTransform=picture().style.transform;
  click('[data-stack="compare"]');
  const flipped=picture().src===before.src&&picture().style.transform===stackedTransform;
  await AIPhotoBatchPanel.open();await AIPhotoOutfitPanel.open();
  results.stack=starts&&flipped&&picture().src===before.src&&stackedTransform!==splitTransform;
  await select('refs');
  const refSrc=after.src;
  await select('result');
  results.saved=picture()?.src===before.src&&after.src!==refSrc&&picture()?.style.transform===stackedTransform;
  document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
  results.saved&&=find('.pair-stack').hidden&&before.style.transform===splitTransform;
  await select('result');
  const loaded=after.src.startsWith('data:image/jpeg')&&before.src!==after.src;
  click('[data-project="0"]');
  const closed=!find('[data-job]');
  click('[data-project="0"]');
  results.tree=closed&&!!find('[data-job]')&&loaded;
  await new Promise(resolve=>setTimeout(resolve,80));
  const stored=await projectStore('readonly',store=>store.get('outfit-workspace'));
  const storedOk=!!stored&&stored.projectId===projects[0].data.id&&stored.workPath===root.path&&/^换装-/.test(stored.label||'');
  await AIPhotoBatchPanel.close();
  if(stored)AIPhotoOutfitPanel.offerRestore(stored);
  const restorePrompt=!!document.querySelector('#restoreOutfit');
  document.querySelector('#restoreOutfit')?.click();
  await wait(()=>generationWorkspace()==='outfit'&&!!host.querySelector('[data-job]'));
  results.restore=storedOk&&restorePrompt&&!!host.querySelector('[data-project="0"].active')&&
    host.querySelector('[data-project="0"] .batch-thumb-name').textContent.includes('01')&&!!host.querySelector('[data-action="open"]')&&
    !host.querySelector('[data-action="approve"]');
  // 审查阶段跳到单图修改：载入生图工程，保存后自动刷新审查图并回到待审查。
  const previewImg=()=>host.querySelector('.batch-pane[data-side="after"] img');
  await wait(()=>generationWorkspace()==='outfit'&&(previewImg()?.src||'').startsWith('data:image/jpeg'));
  const oldPreview=previewImg().src;
  const openButton=host.querySelector('[data-action="open"]');
  const openLabel=openButton?.textContent.trim()==='单图修改';
  openButton.click();
  await wait(()=>generationWorkspace()==='edit'&&state.layers.length===2&&!!state.projectExtensions?.outfit);
  const link=state.projectExtensions.outfit;
  const reviewPath='审查图/'+link.resultId+'.jpg';
  const oldReview=await (await projectFileHandle(resumed.store,reviewPath)).getFile().then(readFile);
  const beforeEditManifest=await manifestOf(resumed.store);
  const beforeEditJob=beforeEditManifest.jobs.find(x=>x.resultId===link.resultId);
  const oldCName=beforeEditJob.output;
  const oldCBefore=await (await projectFileHandle(resumed.c,oldCName)).getFile();
  const oldCBytes=new Uint8Array(await oldCBefore.arrayBuffer());
  const revisionBeforeEdit=beforeEditManifest.revision;
  const visibleLayer=state.layers.find(layer=>layer.visible&&layer.type==='image');
  visibleLayer.opacity=0.5;markDirty();
  await saveProject(true);
  const editedManifest=await manifestOf(resumed.store);
  const editedJob=editedManifest.jobs.find(x=>x.resultId===link.resultId);
  const newReviewFile=await (await projectFileHandle(resumed.store,reviewPath)).getFile();
  const newReview=await readFile(newReviewFile);
  const newReviewBytes=new Uint8Array(await newReviewFile.arrayBuffer());
  const newCFile=await (await projectFileHandle(resumed.c,editedJob.output)).getFile();
  const newCBytes=new Uint8Array(await newCFile.arrayBuffer());
  const oldCAfterBytes=new Uint8Array(await (await (await projectFileHandle(resumed.c,oldCName)).getFile()).arrayBuffer());
  const sameBytesLocal=(a,b)=>a.length===b.length&&a.every((value,index)=>value===b[index]);
  const savedDisk=JSON.parse(await (await projectFileHandle(resumed.store,'工程/'+link.resultId+'/项目.aiphoto.json')).getFile().then(f=>f.text()));
  const editedLayer=savedDisk.project.layers.find(layer=>layer.id===visibleLayer.id);
  await AIPhotoOutfitPanel.open();
  await wait(()=>generationWorkspace()==='outfit'&&(previewImg()?.src||'').startsWith('data:image/jpeg')&&previewImg().src!==oldPreview);
  results.editReview=openLabel&&link.resultId==='试拍--v3'&&link.batchId===projects[0].data.id&&
    link.store===projects[0].store.name&&state.originalName==='试拍.png'&&
    editedManifest.revision===revisionBeforeEdit+1&&editedJob.status==='done'&&editedJob.approved&&
    editedJob.output==='AI-试拍--v4.jpg'&&oldCName==='AI-试拍--v3.jpg'&&editedJob.version===4&&editedJob.resultId===link.resultId&&editedJob.history.length===2&&
    editedJob.warnings.length===0&&newReview!==oldReview&&sameBytesLocal(newCBytes,newReviewBytes);
  results.editReview&&=sameBytesLocal(oldCAfterBytes,oldCBytes)&&
    Math.abs(editedLayer.opacity-0.5)<1e-6&&savedDisk.project.extensions?.outfit?.resultId===link.resultId&&
    previewImg().src!==oldPreview&&
    host.querySelector('[data-job].active .batch-thumb-status')?.textContent==='已完成'&&
    !find('[data-action="approve"]');
  const note=find('[data-text="note"]');
  note.value='换包包';note.dispatchEvent(new Event('input',{bubbles:true}));
  results.approvedUI=find('[data-job].active .batch-thumb-status').textContent==='已完成'&&
    find('[data-action="single"]').textContent==='重新生成此图'&&!!find('[data-action="open"]')&&find('[data-action="run"]').disabled&&
    !find('[data-action="approve"]');
  await AIPhotoBatchPanel.close();
  // 在已通过的工程里追加一张底图并重新分析，批量运行只能生成新增图片。
  await putProjectFile(resumed.b,'新增.png',png);
  const [mixed]=await api.scan(one),beforeBatch=steps.length;
  mixed.data.note='只替换上衣，注意袖口';
  api.invalidate(mixed);
  await queue.run([mixed]);
  const [reloaded]=await api.scan(one);
  const kept=reloaded.data.jobs.find(x=>x.name==='试拍.png');
  const added=reloaded.data.jobs.find(x=>x.name==='新增.png');
  results.skipApproved=kept.status==='done'&&kept.approved&&kept.resultId===link.resultId&&kept.output==='AI-试拍--v4.jpg'&&
    added?.status==='done'&&added.output==='AI-新增.jpg'&&steps.slice(beforeBatch).join()==='direct';
  const faceRule=text=>['图1底图的光线和画质','明暗过渡','自然皮肤质感','多余油光','突兀的高光点','过度锐化','不凭空添加毛孔'].every(s=>text.includes(s));
  const faceIndex=mixed.data.refs.findIndex(r=>r.use==='仅参考面部');
  const mixedJob=mixed.data.jobs.find(x=>x.name==='新增.png');
  const mixedLayer=(await readProjectFolder(await (await mixed.store.getDirectoryHandle('工程')).getDirectoryHandle(mixedJob.resultId))).project.layers.find(layer=>layer.batchRole==='result');
  const mixedPrompt=mixedLayer?.generationPrompt||'';
  results.mixedFace=faceIndex>=0&&mixedPrompt.includes('仅依据图'+(faceIndex+2)+'还原人物身份')&&faceRule(mixedPrompt);
  // 同一张 A 图依次标为人脸、穿搭和两者兼用，核对合成和审查各自的图片编号。
  let reviewRequest;
  const faceQueue=api.controller({...provider,analyze:async r=>{
    if(r.name!=='outfit_review')return provider.analyze(r);
    reviewRequest=r;return {warning:'测试复核'};
  }});
  const runUse=async use=>{
    q.data.refs[0].use=use;api.invalidate(q);reviewRequest=null;
    await faceQueue.run([q],{only:q.data.jobs[0],redo:true});
    if(reviewRequest?.images.length!==3)throw Error('单张参考审查图片数量异常 '+use);
    const layer=(await readProjectFolder(await (await q.store.getDirectoryHandle('工程')).getDirectoryHandle(q.data.jobs[0].resultId))).project.layers.find(item=>item.batchRole==='result');
    return {edit:layer?.generationPrompt||'',review:reviewRequest.prompt};
  };
  const faceTask=await runUse(api.infer('人脸参考.jpg'));
  const clothesTask=await runUse('全身搭配');
  const combinedTask=await runUse('全身搭配和人脸参考');
  results.faceRules=faceRule(faceTask.edit)&&faceTask.edit.includes('不替换任何服装')&&faceTask.review.includes('图3是人脸参考')&&
    !clothesTask.edit.includes('【人脸参考】')&&!clothesTask.review.includes('是人脸参考')&&
    faceRule(combinedTask.edit)&&combinedTask.review.includes('图3是人脸参考');
  // 重新生成后的历史版本可在界面查看并回退：回退只复制旧工程与成片为新的当前版本，不调用生图。
  await AIPhotoOutfitPanel.load(resumed.root);
  await AIPhotoOutfitPanel.open();
  const historyJobButton=[...host.querySelectorAll('[data-job]')].find(button=>button.querySelector('.batch-thumb-name').textContent==='试拍.png');
  if(!historyJobButton)throw Error('历史用例找不到试拍任务');
  historyJobButton.click();
  await new Promise(resolve=>setTimeout(resolve,80));
  await wait(()=>host.querySelector('[data-job].active .batch-thumb-name')?.textContent==='试拍.png'&&
    previewImg()?.naturalWidth>0&&(previewImg().src||'').startsWith('data:image/jpeg'));
  const beforeRollback=await manifestOf(resumed.store);
  const beforeRollbackJob=beforeRollback.jobs.find(item=>item.name==='试拍.png');
  const historyBefore=beforeRollbackJob.history.length;
  const historyUi=!!host.querySelector('.batch-history')&&!!host.querySelector('[data-history-preview="0"]')&&
    [...host.querySelectorAll('[data-action="rollback"]')].some(button=>button.dataset.history==='0')&&
    host.textContent.includes('生成历史（'+(historyBefore+1)+'）')&&!host.querySelector('[data-action="approve"]');
  const previewBeforeHistory=previewImg().src;
  find('[data-history-preview="0"]').click();
  await wait(()=>previewImg()?.src&&previewImg().src!==previewBeforeHistory&&previewImg().naturalWidth>0);
  const historyPreview=previewImg().src!==previewBeforeHistory;
  const stepsBeforeRollback=steps.length;
  // 模拟浏览器屏蔽原生 confirm（静默返回 false），回退仍应通过内置确认弹窗生效。
  const oldConfirm=window.confirm;window.confirm=()=>false;
  try{
    find('[data-action="rollback"][data-history="0"]').click();
    await wait(()=>!!$('#confirmRollbackBtn'));
    $('#confirmRollbackBtn').click();
  }finally{window.confirm=oldConfirm}
  const rollbackEnd=Date.now()+5000;
  let rolledBack=false;
  while(Date.now()<rollbackEnd){
    try{const disk=await manifestOf(resumed.store);if(disk.jobs.find(item=>item.name==='试拍.png')?.version===5){rolledBack=true;break}}catch{}
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  const [afterRollback]=await api.scan(one),rollbackJob=afterRollback.data.jobs.find(item=>item.name==='试拍.png');
  const rolledReview=await (await projectFileHandle(afterRollback.store,rollbackJob.result)).getFile();
  const rolledReviewBytes=new Uint8Array(await rolledReview.arrayBuffer());
  const originalV1=await (await projectFileHandle(afterRollback.store,rollbackJob.history[0].result)).getFile();
  const originalV1Bytes=new Uint8Array(await originalV1.arrayBuffer());
  results.historyRollback=historyUi&&historyPreview&&rolledBack&&steps.length===stepsBeforeRollback&&
    rollbackJob.status==='done'&&rollbackJob.approved&&rollbackJob.version===5&&rollbackJob.output==='AI-试拍--v5.jpg'&&
    rollbackJob.resultId==='试拍--v4'&&rollbackJob.history.length===historyBefore+1&&
    rollbackJob.history.at(-1).version===4&&rollbackJob.history.at(-1).resultId==='试拍--v3'&&rollbackJob.history.at(-1).output==='AI-试拍--v4.jpg'&&
    rolledReviewBytes.length===originalV1Bytes.length&&rolledReviewBytes.every((value,index)=>value===originalV1Bytes[index])&&
    await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(afterRollback.store,'工程/'+rollbackJob.resultId+'/项目.aiphoto.json'))&&
    await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(resumed.c,'AI-试拍--v5.jpg'))&&
    await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(resumed.c,'AI-试拍--v4.jpg'));
  results.noRestore=noRestore&&!find('[data-action="restore-shadow"]')&&!host.textContent.includes('恢复阴影');
  await AIPhotoBatchPanel.close();
  return results;
}

async function exerciseBatchScheduler() {
  const core=AIPhotoBatchEdit;
  let clock=1000000;
  core.configureScheduler({initial:2,maxActive:4,intervalMs:60000,now:()=>clock});
  const started=[],gates=new Map();
  const submit=(name,priority=false)=>core.runTasks([{name}],async item=>{
    started.push(item.name);
    await new Promise(resolve=>gates.set(item.name,resolve));
  },{priority});
  const release=name=>{const fn=gates.get(name);if(fn){gates.delete(name);fn()}};
  const settle=()=>new Promise(resolve=>setTimeout(resolve,0));
  const deadline=Date.now()+12000;
  const guard=step=>{if(Date.now()>deadline)throw new Error('stuck at '+step+' '+JSON.stringify({started,gates:[...gates.keys()],state:core.schedulerState()}));};
  try{
    const batch=Promise.all([submit('t1'),submit('t2'),submit('t3'),submit('t4'),submit('t5'),submit('t6')]);
    await settle();
    const initial=started.join(',');
    const statusText=$('#batchScheduleMeta')?.textContent||'';
    clock+=60000;core.tickScheduler();await settle();
    const afterTick1=started.join(',');
    clock+=60000;core.tickScheduler();await settle();
    const afterTick2=started.join(',');
    clock+=60000;core.tickScheduler();await settle();
    const capped=started.join(',');
    guard('capped');
    const priority=submit('urgent',true);
    await settle();
    const waitingBefore=core.schedulerState().waiting;
    const priorityBlocked=core.schedulerState().active===4&&!started.includes('urgent');
    release('t1');await settle();
    const priorityFirst=started[4]==='urgent';
    // 空位即补：不推进时钟，释放一个名额后立即启动下一个排队任务。
    const beforeRefill=started.length;
    release('t2');await settle();
    const immediateRefill=started.length===beforeRefill+1&&started[5]==='t5'&&core.schedulerState().active===4;
    let settled=false;
    Promise.all([batch,priority]).then(()=>{settled=true});
    for(let i=0;i<30&&!settled;i++){
      guard('flush-'+i);
      for(const name of [...gates.keys()])release(name);
      await settle();
    }
    guard('await-all');
    await Promise.all([batch,priority]);
    const idle=core.schedulerState().active===0&&core.schedulerState().waiting===0;
    openSettings();
    const defaults=$('#cfgBatchInitial').value==='2'&&$('#cfgBatchIntervalMin').value==='1'&&$('#cfgBatchMaxActive').value==='4';
    $('#cfgBatchIntervalMin').value='5';$('#saveCfg').click();
    const savedInterval=core.schedulerState().intervalMs===300000;
    openSettings();$('#cfgBatchIntervalMin').value='1';$('#saveCfg').click();
    return {initial,afterTick1,afterTick2,capped,waitingBefore,priorityBlocked,priorityFirst,immediateRefill,statusText,idle,defaults,savedInterval};
  }finally{
    core.configureScheduler({initial:2,maxActive:4,intervalMs:25,now:()=>Date.now()});
  }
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
  let located=0, learnAttachments=0, firstGroupCalls=0, resumed=false, otherGenerated=0, fullImageSent=true;
  const analysisLog=[];
  const steps=[];
  let orderedSamples=true,pairCount=0,importedOnly=false,directPrompt=true;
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
      const {step,taskPrompt,regions}=request.edit;
      const direct=step==='direct';
      directPrompt&&=direct&&taskPrompt.includes('完整原始照片')&&taskPrompt.includes('不要分离主体')&&
        !taskPrompt.includes('真实 Alpha')&&!taskPrompt.includes('已分离的完整主体');
      if(label.startsWith('无样张')){
        importedOnly=direct&&request.references.length===0&&taskPrompt.includes('本次无样张')&&
          !taskPrompt.includes('图2是修前样张')&&!taskPrompt.includes('干净背景')&&!taskPrompt.includes('补全背景');
      }else if(direct&&!resume){
        pairCount++;
        orderedSamples&&=request.references.length===2&&expectedPair.every((src,i)=>request.references[i]===src)&&
          taskPrompt.includes('图2是修前样张，图3是对应的修后样张')&&taskPrompt.includes('图1是唯一编辑底图');
      }else if(direct&&resume){
        orderedSamples&&=!request.references.length;
      }
      if(!label.startsWith('无样张'))steps.push((label.startsWith('样图 一')?'1':'3')+step);
      if(label.startsWith('样图 一')&&direct)firstGroupCalls++;
      if(label.startsWith('样图 一')&&direct){
        if(!resume){
          await onTask({id:'saved-provider-task',model:'example',origin:'https://image.example'});
          throw new Error('模拟取回连接暂时失败');
        }
        resumed=resume.id==='saved-provider-task'&&request.edit.taskPrompt===resume.taskPrompt&&request.references.length===0;
      }
      if(label.startsWith('样图三')&&direct)otherGenerated++;
      const generated=mk(source.naturalWidth,source.naturalHeight);
      const ctx=generated.getContext('2d');ctx.drawImage(source,0,0);
      if(direct){
        ctx.fillStyle='#f03542';
        for(const region of regions||[]){
          ctx.beginPath();
          region.polygon.forEach((p,i)=>ctx[i?'lineTo':'moveTo'](p.x*generated.width,p.y*generated.height));
          ctx.closePath();ctx.fill();
        }
        ctx.fillRect(20,1,12,22);
        ctx.fillRect(2,108,6,8);
      }
      const src=generated.toDataURL('image/png');
      return {src,image:await AIPhotoBatchEdit.loadImage(src),prompt:request.edit.taskPrompt,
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
  let outside=near(pixel(actual,0,0),pixel(original,0,0))&&near(pixel(actual,0,119),pixel(original,0,119))&&
    near(pixel(actual,4,112),pixel(original,4,112));
  const inside=pixel(actual,22,38);
  const bytes=await (await fetch(output)).arrayBuffer();
  const metadata=new TextDecoder().decode(bytes).includes('2024:06:07 11:22:33');
  const project=await controller.projectHandle(batch.jobs[0]);
  const completeProject=await readProjectFolder(project);
  const resumedLayer=completeProject.project.layers.find(layer=>layer.batchRole==='result');
  const originalLayer=completeProject.project.layers.find(layer=>layer.sourceImage);
  const colorLayer=completeProject.project.layers.find(layer=>layer.batchRegion?.method==='adjust-color');
  let maskSolid=0,maskClear=0,maskPartial=0,maskW=0,maskH=0,maskAt=()=>-1;
  if(resumedLayer?.mask){
    const maskImage=await AIPhotoBatchEdit.loadImage(resumedLayer.mask);
    const mc=mk(maskImage.naturalWidth,maskImage.naturalHeight),mx=mc.getContext('2d');mx.drawImage(maskImage,0,0);
    const md=mx.getImageData(0,0,mc.width,mc.height).data;
    maskW=mc.width;maskH=mc.height;maskAt=(x,y)=>md[(y*mc.width+x)*4+3];
    for(let i=3;i<md.length;i+=4){if(md[i]===255)maskSolid++;else if(md[i]===0)maskClear++;else if(md[i]>0)maskPartial++}
  }
  const masked=originalLayer?.visible===true&&resumedLayer?.mask?.startsWith('data:image/png;base64,')&&
    maskSolid>0&&maskClear>0&&resumedLayer.batchCrop?.width>0&&resumedLayer.batchCrop?.height>0;
  outside&&=masked;
  const directMask=resumedLayer?.batchRole==='result'&&completeProject.project.layers[0]===resumedLayer&&
    completeProject.project.layers.at(-1)===originalLayer&&
    resumedLayer.naturalWidth===80&&resumedLayer.naturalHeight===120&&resumedLayer.x===0&&resumedLayer.y===0&&resumedLayer.scale===1&&
    maskW===80&&maskH===120&&maskAt(22,38)===255&&maskAt(0,0)===0&&maskPartial>0;
  const versions=resumedLayer?.versions?.length||0;
  const undo=completeProject.undo.entries.length;
  const historicalTask=resumedLayer?.generationInfo?.taskId;
  const originalId=originalLayer?.id||'';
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
    final,firstGroupCalls,resumed,otherGenerated,outside,inside,metadata,versions,undo,historicalTask,nestedSave,savedRules,adjusted,directMask,
    originalId,legacyRepair,
    adaptive:pixel(actual,25,2)[0]>185&&near(pixel(actual,4,112),pixel(original,4,112)),
    merged:resumedLayer?.batchRegion?.regions?.length===2&&completeProject.project.layers.filter(layer=>layer.batchRole==='result').length===1&&
      !completeProject.project.layers.some(layer=>layer.batchRole==='background'||layer.batchRole==='subject')&&
      colorLayer?.batchRegion?.method==='adjust-color'&&!completeProject.project.layers.some(layer=>/背景补偿|修后完整主体/.test(layer.name)),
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
  results.references=orderedSamples&&pairCount===3&&directPrompt;
  results.directOrder=steps.join()==='1direct,3direct,1direct,3direct'&&firstGroupCalls===2;
  results.versioned=otherGenerated===2&&newer.review!==third.review&&prior.review===third.review&&/\.jpg$/.test(newer.review)&&
    await controller.previewJob(prior)===oldPng&&JSON.stringify(batch.jobs[0])===first&&
    (await controller.projectHandle(newer,0)).path===oldFolder.path&&
    (await readProjectFolder(await controller.projectHandle(newer))).projectId!==(await readProjectFolder(oldFolder)).projectId;
  const stepsBeforeRollback=steps.length,currentReviewBeforeRollback=newer.review;
  const rolledName=await controller.rollback(newer.id,0),expectedRolled=newer.id+'--v3.jpg';
  const rollbackPreview=await controller.previewJob(newer),archivedCurrentPreview=await controller.previewJob(newer.history[1]);
  results.historyRollback=rolledName===expectedRolled&&newer.review===expectedRolled&&newer.status==='done'&&newer.checkpoint===true&&
    newer.history.length===2&&newer.history[0].review===prior.review&&newer.history[1].review===currentReviewBeforeRollback&&
    steps.length===stepsBeforeRollback&&rollbackPreview===oldPng&&archivedCurrentPreview.startsWith('data:image/jpeg')&&
    (await controller.projectHandle(newer)).path.endsWith('--v3')&&(await controller.projectHandle(newer,1)).path.endsWith('--v2')&&
    await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(folder,'工程/'+newer.id+'--v3/项目.aiphoto.json'))&&
    await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(folder,'工程/'+newer.id+'--v2/项目.aiphoto.json'));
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
    const layout=$('[data-review="layout"]'),splitHost=$('#reviewSplit');
    const imageAt=side=>splitHost.querySelector('[data-side="'+side+'"] img');
    const pairReady=()=>imageAt('before')?.naturalWidth&&imageAt('after')?.naturalWidth;
    const last=result.style.transform;
    layout.click();
    await wait(pairReady);
    const splitOutput=!splitHost.hidden&&view.hidden&&imageAt('before').src===original.src&&imageAt('after').src===result.src;
    const moved=wheel(imageAt('after'),-115)&&imageAt('before').style.transform===imageAt('after').style.transform;
    const dualTransform=imageAt('after').style.transform;
    layout.click();
    const singleAgain=!view.hidden&&splitHost.hidden&&result.style.transform===last;
    layout.click();
    const reviewPair=splitOutput&&moved&&singleAgain&&imageAt('after').style.transform===dualTransform;
    layout.click();

    $('[data-review="next"]').click();
    await wait(()=>visible()&&!toggle.disabled);
    const navigation=$('#batchReviewCount').textContent==='2 / 2'&&$('[data-review="next"]').disabled&&
      $('.batch-thumb.active')===$$('.batch-thumb')[2]&&$('#batchReviewName').textContent==='样图三.jpg';
    const selector=$('#batchReviewVersion');
    $('#batchPreview [data-cmp-zoom="actual"]').click();
    const current=visible(),hasVersions=!selector.hidden&&selector.value==='2'&&selector.options.length===3;
    const historyUi=!!$('.batch-history')&&$$('[data-batch-action="rollback"]').some(button=>button.dataset.version==='0');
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
    // 旧版按区域任务的 ID 不再复用；待完成图片按新的直接生成流程以完整底图重新生成。
    const pending=batch.jobs[2];
    pending.phase='render';pending.status='error';
    pending.remoteTasks={'edit-1-1':{id:'legacy-remote'}};
    await putProjectFile(directory,'批次.json',JSON.stringify(batch));
    let directFromBase=false;
    const legacy=AIPhotoBatchWorkbench.createController({generate:async(request,label,onTask,resume)=>{
      directFromBase=!resume&&request.edit.step==='direct'&&request.edit.key==='subject-1'&&
        request.edit.taskPrompt.includes('完整原始照片')&&request.edit.taskPrompt.includes('不要分离主体')&&
        request.source.startsWith('data:image/jpeg')&&!request.crop;
      const image=await AIPhotoBatchEdit.loadImage(request.source),copy=mk(image.naturalWidth,image.naturalHeight);
      const ctx=copy.getContext('2d');ctx.drawImage(image,0,0);ctx.fillStyle='red';ctx.fillRect(14,16,16,20);
      const src=copy.toDataURL();
      return {src,image:await AIPhotoBatchEdit.loadImage(src),prompt:request.edit.taskPrompt,info:{taskId:'legacy-direct'}};
    }});
    const priorBatch=await legacy.open(directory);
    await legacy.renderAllJobs(pending.id);
    const legacyResume=directFromBase&&priorBatch.jobs[2].status==='done'&&priorBatch.jobs[2].history.length>=2&&
      !Object.keys(priorBatch.jobs[2].remoteTasks||{}).length;
    return {reviewPair,linked,separate,relinked,stacked,switched,backToSample,splitAgain,stackRestored,
      initial,aligned,restored,navigation,closed,history,historyUi,inspect,analysis,revised,retained,single,safeFailure,restarted,legacyResume};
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
  const config={imageUrl:api,imageKey:'test-key',imageModel:'test-model',serviceUrl:'http://127.0.0.1:9'};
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

async function exerciseGenerationPending() {
  const originalFetch=window.fetch, originalTimer=window.setTimeout;
  const canvas=mk(20,20), ctx=canvas.getContext('2d');
  ctx.fillStyle='#586';ctx.fillRect(0,0,20,20);
  const src=canvas.toDataURL('image/png'), origin='https://grsaiapi.com';
  const api=origin+'/v1/api/generate', resultUrl=origin+'/v1/api/result?id=pending-task';
  const config={imageUrl:api,imageKey:'test-key',imageModel:'test-model',serviceUrl:'http://127.0.0.1:9'};
  const payload={model:config.imageModel,image:[src],prompt:'轮询超时待确认测试'};
  let polls=0, taskInfo=null;
  window.setTimeout=(callback,delay,...args)=>originalTimer(callback,delay===ASYNC_GENERATION_POLL_INTERVAL_MS?0:delay,...args);
  window.fetch=(url,options)=>{
    if(String(url)===api)return Promise.resolve(Response.json({id:'pending-task',status:'running'}));
    if(String(url)===resultUrl){
      polls++;
      return Promise.resolve(Response.json({id:'pending-task',status:'running'}));
    }
    return originalFetch(url,options);
  };
  try{
    let timeoutError=null;
    try{await postImageGeneration(config,payload,{model:config.imageModel},1,{onTask:task=>{taskInfo=task}})}
    catch(error){timeoutError=error}
    const timedOut=timeoutError?.resultPending===true&&timeoutError?.code==='GENERATION_PENDING'&&
      timeoutError?.taskId==='pending-task'&&timeoutError?.name==='GenerationPendingError';
    const configured=ASYNC_GENERATION_POLL_TIMEOUT_MS===15*60*1000&&ASYNC_GENERATION_POLL_ATTEMPTS===450&&
      polls===ASYNC_GENERATION_POLL_ATTEMPTS;
    window.fetch=(url,options)=>{
      if(String(url)===api)throw new Error('继续查询不应重新提交任务');
      if(String(url)===resultUrl){
        polls++;
        return Promise.resolve(Response.json({status:'succeeded',results:[{b64_json:src.split(',')[1]}]}));
      }
      return originalFetch(url,options);
    };
    const resumed=await postImageGeneration(config,payload,{model:config.imageModel},1,{resumeTaskId:taskInfo});
    const resumedSame=resumed.info.taskId==='pending-task'&&resumed.info.model===config.imageModel&&
      generationImageValues(resumed.data).length===1&&polls===ASYNC_GENERATION_POLL_ATTEMPTS+1;
    try{await withGenerationTask('结果待确认测试',()=>Promise.reject(timeoutError))}catch(error){}
    const task=generationTasks.findLast(item=>item.label==='结果待确认测试');
    const badge=task?.status==='unconfirmed'?document.querySelector('#generationStatus').textContent:'';
    if(task){task.expired=true;renderGenerationStatus()}
    return {configured,timedOut,taskId:taskInfo?.id,origin:taskInfo?.origin,resumedSame,badge};
  }finally{
    window.fetch=originalFetch;
    window.setTimeout=originalTimer;
  }
}

async function exerciseBackgroundGeneration() {
  const originalFetch=window.fetch,originalTimer=window.setTimeout,originalConfig=loadConfig;
  const canvas=mk(40,50),ctx=canvas.getContext('2d');
  ctx.fillStyle='#4a7';ctx.fillRect(0,0,40,50);
  const src=canvas.toDataURL('image/png'),origin='https://grsaiapi.com';
  const service='http://background-worker.test',api=origin+'/v1/api/generate';
  const config={imageUrl:api,imageKey:'background-test-key',imageModel:'nano-banana-3',serviceUrl:service,backgroundGeneration:true};
  const payload={model:config.imageModel,image:[src],prompt:'后台队列适配测试',aspectRatio:'4:3'};
  const calls=[];let submitted=null,taskInfo=null,taskIdAtSubmit='',workerState='running',submitCount=0;
  loadConfig=()=>config;
  window.setTimeout=(callback,delay,...args)=>originalTimer(callback,delay===ASYNC_GENERATION_POLL_INTERVAL_MS?0:delay,...args);
  window.fetch=(url,options={})=>{
    const text=String(url),body=options.body?JSON.parse(options.body):{};
    calls.push(text);
    if(text===service+'/api/generation/capabilities')return Promise.resolve(Response.json({ok:true,background:true}));
    if(text===service+'/api/generation/submit'){
      submitCount++;submitted=body;taskIdAtSubmit=taskInfo?.id||'';
      return Promise.resolve(Response.json({ok:true,task:{id:body.id,status:'running'}}));
    }
    if(text===service+'/api/generation/status'){
      if(workerState==='failed')return Promise.resolve(Response.json({ok:true,task:{id:body.id,status:'failed',error:'后台返回失败'}}));
      if(taskInfo&&body.id===taskInfo.id&&workerState==='running'){
        workerState='succeeded';
        return Promise.resolve(Response.json({ok:true,task:{id:body.id,status:'running'}}));
      }
      return Promise.resolve(Response.json({ok:true,task:{id:body.id,status:'succeeded',providerTaskId:'upstream-42',
        results:[{url:'data:image/png;base64,'+src.split(',')[1]}]}}));
    }
    return originalFetch(url,options);
  };
  try{
    const request={model:config.imageModel};
    const result=await postImageGeneration(config,payload,request,1,{onTask:task=>{taskInfo=task}});
    const submittedOnce=submitCount===1&&submitted?.id===taskInfo?.id&&taskIdAtSubmit===taskInfo?.id&&
      submitted?.imageKey===config.imageKey&&submitted?.images?.[0]===src&&submitted?.replyType===undefined&&
      submitted?.imageSize==='1K'&&submitted?.aspectRatio==='4:3';
    const backgroundUsed=taskInfo?.background===true&&taskInfo?.id?.startsWith('bg-')&&taskInfo?.origin===origin&&
      request.id===taskInfo.id&&result.info.taskId==='upstream-42'&&result.info.model===config.imageModel&&
      generationImageValues(result.data)[0]===src&&calls.every(url=>!url.includes('/v1/api/result'));
    workerState='succeeded';const beforeResume=calls.length;
    const resumed=await postImageGeneration(config,payload,{model:config.imageModel},1,{resumeTaskId:taskInfo});
    const resumedSame=submitCount===1&&calls.slice(beforeResume).every(url=>url===service+'/api/generation/status')&&
      resumed.info.taskId==='upstream-42'&&generationImageValues(resumed.data)[0]===src;
    return {submittedOnce,backgroundUsed,resumedSame,submitCount,taskId:taskInfo?.id,calls};
  }finally{
    loadConfig=originalConfig;window.fetch=originalFetch;window.setTimeout=originalTimer;
  }
}

async function exerciseOutfitPendingStatus() {
  const api=AIPhotoOutfit,core=AIPhotoBatchEdit;
  const dir=(root,name)=>root.getDirectoryHandle(name,{create:true});
  const root=await dir(folderRoot,'待确认换装'),a=await dir(root,'A'),b=await dir(root,'B');
  const canvas=mk(100,120),ctx=canvas.getContext('2d');
  ctx.fillStyle='#477';ctx.fillRect(0,0,100,120);
  const png=await core.canvasBlob(canvas);
  await putProjectFile(a,'参考上衣.png',png);
  await putProjectFile(b,'待确认.png',png);
  const [project]=await api.scan(root);
  project.data.analysis='参考分析';
  const attempts=[];
  const provider={
    analyze:async request=>{
      if(request.name==='outfit_references')return {description:'参考',proportions:'比例',insufficient:false};
      return {subject:'人物',pose:'正面',box:[100,0,900,1000],uncertain:false};
    },
    generate:async(request,label,onTask,resume)=>{
      attempts.push({step:request.edit.step,resume:resume?.id||null,resumeStep:resume?.step||null});
      if(!resume){
        await onTask({id:'pending-resume-id',model:'mock',origin:'https://image.example'});
        throw generationPendingError('pending-resume-id');
      }
      throw new Error('模拟恢复请求失败');
    }
  };
  const queue=api.controller(provider);
  await queue.run([project]);
  const job=project.data.jobs[0];
  const disk=JSON.parse(await (await projectFileHandle(project.store,'批次.json')).getFile().then(file=>file.text()));
  const persisted=job.status==='unconfirmed'&&job.error===''&&job.remote?.id==='pending-resume-id'&&
    job.remote?.step==='direct'&&!!job.remote?.taskPrompt&&!job.result&&
    disk.jobs[0].status==='unconfirmed'&&disk.jobs[0].remote?.id==='pending-resume-id';
  // 旧版已经落盘的“失败”记录，只要任务 ID 还在，加载后直接归为可继续查询的待确认状态。
  const legacy={...disk,revision:disk.revision+1,jobs:disk.jobs.map(item=>({...item,status:'error',error:'signal timed out'}))};
  await putProjectFile(project.store,'批次.json',JSON.stringify(legacy,null,2));
  const [migrated]=await api.scan(root),migratedJob=migrated.data.jobs[0];
  const normalized=migratedJob.status==='unconfirmed'&&migratedJob.error===''&&migratedJob.remote?.id==='pending-resume-id';
  const host=$('#outfitWorkspace');
  await host.ondrop({preventDefault(){},stopPropagation(){},dataTransfer:{items:[{getAsFileSystemHandle:async()=>root}]}});
  const card=host.querySelector('[data-job].active');
  const label=card?.querySelector('.batch-thumb-status')?.textContent||'';
  const action=host.querySelector('[data-action="single"]')?.textContent.trim()||'';
  const ui=card?.dataset.status==='unconfirmed'&&label==='结果待确认'&&action==='继续查询此图'&&
    host.textContent.includes('沿用保存的任务 ID');
  await queue.run([migrated],{only:migratedJob});
  const after=JSON.parse(await (await projectFileHandle(migrated.store,'批次.json')).getFile().then(file=>file.text()));
  const resumed=attempts.length===2&&attempts[0].step==='direct'&&attempts[1].step==='direct'&&
    attempts[1].resume==='pending-resume-id'&&attempts[1].resumeStep==='direct';
  const stillSaved=after.jobs[0].remote?.id==='pending-resume-id'&&after.jobs[0].status==='error';
  return {persisted,normalized,ui,resumed,stillSaved,label,action,attempts};
}

async function exerciseOutfitParallel() {
  const api=AIPhotoOutfit,core=AIPhotoBatchEdit;
  const dir=(root,name)=>root.getDirectoryHandle(name,{create:true});
  const root=await dir(folderRoot,'并行换装'),a=await dir(root,'A'),b=await dir(root,'B');
  const make=async(color)=>{
    const canvas=mk(100,120),ctx=canvas.getContext('2d');
    ctx.fillStyle=color;ctx.fillRect(0,0,100,120);ctx.fillStyle='#fff';ctx.fillRect(20,10,60,85);
    return core.canvasBlob(canvas);
  };
  await putProjectFile(a,'参考上衣.png',await make('#345'));
  const names=['等待中.png','待重试.png','待取回.png','可审查.png'];
  for(const [i,name] of names.entries())await putProjectFile(b,name,await make(['#456','#567','#678','#789'][i]));
  const [p]=await api.scan(root);
  p.data.analysis='并行参考分析';
  const target={subject:'人物',pose:'正面',box:[100,0,900,1000],uncertain:false,v:2};
  for(const item of p.data.jobs)item.target={...target};
  const named=Object.fromEntries(p.data.jobs.map(item=>[item.name,item]));
  const waiting=named['等待中.png'],retry=named['待重试.png'],recover=named['待取回.png'],review=named['可审查.png'];
  p.data.jobs=[waiting,retry,recover,review];
  retry.status='error';retry.error='generate failed';
  let releaseWait,markStarted;
  const gate=new Promise(resolve=>{releaseWait=resolve});
  const started=new Promise(resolve=>{markStarted=resolve});
  const events=[];let recoverResume='',recoveryPending=false,sequence=0;
  const provider={
    analyze:async()=>({warning:'请复核'}),
    generate:async(request,label,onTask,resume)=>{
      const name=label.split(' · ')[0],step=request.edit.step;
      events.push({name,step,resume:resume?.id||null});
      if(name==='待取回.png'&&!resume&&!recoveryPending){
        recoveryPending=true;
        await onTask({id:'recover-parallel',model:'并行模拟',origin:'https://image.example'});
        throw generationPendingError('recover-parallel');
      }
      if(name==='待取回.png'&&resume)recoverResume=resume.id;
      if(name==='等待中.png'&&step==='direct'){markStarted();await gate}
      const out=mk(request.width,request.height),paint=out.getContext('2d');
      paint.drawImage(await core.loadImage(request.source),0,0);
      paint.fillStyle='#347';paint.fillRect(27,18,40,45);
      const src=out.toDataURL('image/png');
      return {src,image:await core.loadImage(src),info:{model:'并行模拟',taskId:'parallel-'+(++sequence)}};
    }
  };
  const queue=api.controller(provider);
  const progress=[];
  const awaited=(label,promise)=>Promise.race([
    promise,
    new Promise((_,reject)=>setTimeout(()=>reject(new Error('并行场景等待超时：'+label+'；已完成 '+progress.join(' > '))),10000))
  ]).then(value=>{progress.push(label);return value});
  await awaited('恢复任务预备',queue.run([p],{only:recover}));
  await awaited('审查任务预备',queue.run([p],{only:review}));
  const recoveredBefore=recover.status==='unconfirmed'&&recover.remote?.id==='recover-parallel';
  const reviewedBefore=review.status==='done'&&!!review.resultId&&!!review.output;
  const main=queue.run([p]);
  await awaited('主任务进入生图',started);
  const waitUntil=async(label,fn)=>{
    const end=Date.now()+10000;
    while(Date.now()<end){if(fn())return;await new Promise(resolve=>setTimeout(resolve,20))}
    throw new Error('并行场景等待超时：'+label+'；已完成 '+progress.join(' > '));
  };
  const activeDuring=queue.busy&&queue.isWorking(p,waiting)&&queue.isWorking(p,retry)&&!queue.isWorking(p,recover);
  await waitUntil('并行重试',()=>retry.status==='done'&&!queue.isWorking(p,retry));
  const retryDone=retry.status==='done'&&retry.output==='AI-待重试.jpg'&&!queue.isWorking(p,retry)&&queue.isWorking(p,waiting);
  await waitUntil('并行取回',()=>recover.status==='done'&&!queue.isWorking(p,recover));
  const recovered=recoverResume==='recover-parallel'&&recover.status==='done'&&recover.output==='AI-待取回.jpg'&&queue.busy;
  const approved=retry.status==='done'&&retry.output==='AI-待重试.jpg'&&retry.approved&&queue.busy&&queue.isWorking(p,waiting);
  const beforeEditRevision=p.data.revision;
  const editedCanvas=mk(100,120),editedCtx=editedCanvas.getContext('2d');
  editedCtx.fillStyle='#abcdef';editedCtx.fillRect(0,0,100,120);
  const editedBlob=await new Promise(resolve=>editedCanvas.toBlob(resolve,'image/jpeg',.9));
  const info=await awaited('并行单图回写',api.syncReview({batchId:p.data.id,store:p.store.name,resultId:review.resultId,jobKey:review.key,jobName:review.name},editedBlob));
  const synced=info.revision===beforeEditRevision+1&&p.data.revision===info.revision&&review.status==='done'&&
    review.warnings.length===0&&review.version===2&&info.output==='AI-可审查--v2.jpg'&&queue.busy;
  releaseWait();
  await awaited('主任务结束',main);
  const disk=JSON.parse(await (await projectFileHandle(p.store,'批次.json')).getFile().then(file=>file.text()));
  const saved=Object.fromEntries(disk.jobs.map(item=>[item.name,item]));
  const persisted=disk.revision===p.data.revision&&!queue.busy&&saved['等待中.png'].status==='done'&&
    saved['待重试.png'].status==='done'&&saved['待取回.png'].status==='done'&&saved['可审查.png'].status==='done'&&
    saved['可审查.png'].warnings.length===0&&saved['可审查.png'].output==='AI-可审查--v2.jpg';
  const editedFile=await (await projectFileHandle(p.store,saved['可审查.png'].result)).getFile();
  const editedExpected=new Uint8Array(await editedBlob.arrayBuffer()),editedBytes=new Uint8Array(await editedFile.arrayBuffer());
  const editedSaved=editedBytes.length===editedExpected.length&&editedBytes.every((value,index)=>value===editedExpected[index]);
  const trail=name=>events.filter(event=>event.name===name).map(event=>event.step+':'+(event.resume||'-')).join(',');
  const once=trail('等待中.png')==='direct:-'&&
    trail('待重试.png')==='direct:-'&&
    trail('待取回.png')==='direct:-,direct:recover-parallel'&&
    trail('可审查.png')==='direct:-';
  return {recoveredBefore,reviewedBefore,activeDuring,retryDone,recovered,approved,synced,persisted,editedSaved,once,
    status:disk.jobs.map(item=>[item.name,item.status]),revision:disk.revision,events,
    projectError:p.error,recoverStatus:recover.status,recoverError:recover.error,recoverResume,
    recoverRemote:recover.remote?.id||null};
}

async function exerciseOutfitSizeAndRegroup(){
  const api=AIPhotoOutfit,core=AIPhotoBatchEdit,host=$('#outfitWorkspace');
  const dir=(root,name)=>root.getDirectoryHandle(name,{create:true});
  const root=await dir(folderRoot,'档位与整组重生成'),a=await dir(root,'A'),b=await dir(root,'B');
  const canvas=mk(100,120),ctx=canvas.getContext('2d');
  ctx.fillStyle='#377';ctx.fillRect(0,0,100,120);
  ctx.fillStyle='#a43';ctx.fillRect(20,10,60,85);
  const png=await core.canvasBlob(canvas);
  await putProjectFile(a,'参考上衣.png',png);
  await putProjectFile(b,'底图一.png',png);
  await putProjectFile(b,'底图二.png',png);
  const until=async(test,timeout=12000)=>{
    const end=Date.now()+timeout;
    while(Date.now()<end){if(await test())return true;await new Promise(resolve=>setTimeout(resolve,25))}
    return false;
  };
  const manifestOf=async store=>JSON.parse(await (await projectFileHandle(store,'批次.json')).getFile().then(file=>file.text()));
  const jpegSize=async blob=>{
    const img=await core.loadImage(await readFile(blob));
    return [img.naturalWidth,img.naturalHeight].join('x');
  };
  const s1=api.outputSize(100,120,'1K'),s2=api.outputSize(100,120,'2K'),s4=api.outputSize(100,120,'4K');
  const helperOk=api.imageSizes.join()==='1K,2K,4K'&&api.cleanSize('auto')===''&&
    [s1.w,s1.h].join('x')==='853x1024'&&[s2.w,s2.h].join('x')==='1707x2048'&&
    [s4.w,s4.h].join('x')==='3413x4096';
  const requests=[],bodies=[],originalFetch=window.fetch,originalConfig=loadConfig;
  const originalAnalyze=window.AIPhotoDesktop?.analyzeWithChatGpt,originalDifference=AIPhotoBatchSubject.subjectDifference;
  let diffCalls=0;
  AIPhotoBatchSubject.subjectDifference=(...args)=>{diffCalls++;return originalDifference(...args)};
  if(window.AIPhotoDesktop)window.AIPhotoDesktop.analyzeWithChatGpt=async(kind,payload)=>({
    result:payload.stage==='locate'?
      (payload.prompt.includes('只审查，图1原底图')?{warning:''}:{subject:'人物',pose:'正面',box:[100,0,900,1000],uncertain:false}):
      {description:'红色上衣',proportions:'',insufficient:false}
  });
  const apiUrl='https://grsai.dakka.com.cn/v1/api/generate';
  const resultUrl='https://grsai.dakka.com.cn/v1/api/result?';
  const out=mk(100,120),paint=out.getContext('2d');
  paint.drawImage(canvas,0,0);
  paint.fillStyle='#347';paint.fillRect(27,18,40,45);
  const generatedBase64=out.toDataURL('image/png').split(',')[1];
  loadConfig=()=>({analysisMode:'local',imageUrl:apiUrl,imageKey:'test-key',imageModel:'nano-banana-3',
    serviceUrl:'http://127.0.0.1:9',backgroundGeneration:false});
  window.fetch=(url,options)=>{
    const text=String(url);
    if(text.endsWith('/api/batch-analyze')){
      const body=JSON.parse(options.body);
      const result=body.stage==='locate'?
        (body.prompt.includes('只审查，图1原底图')?{warning:''}:{subject:'人物',pose:'正面',box:[100,0,900,1000],uncertain:false}):
        {description:'红色上衣',proportions:'',insufficient:false};
      return Promise.resolve(Response.json({result}));
    }
    if(text===apiUrl){
      const body=JSON.parse(options.body);
      requests.push(body.imageSize);bodies.push(body);
      return Promise.resolve(Response.json({id:'size-task',status:'queued'}));
    }
    if(text.startsWith(resultUrl))return Promise.resolve(Response.json({id:'size-task',status:'succeeded',results:[{b64_json:generatedBase64}]}));
    return originalFetch(url,options);
  };
  try{
  await host.ondrop({preventDefault(){},stopPropagation(){},dataTransfer:{items:[{getAsFileSystemHandle:async()=>root}]}});
  const uiSizes=[...host.querySelectorAll('[data-action="size"]')].map(b=>b.textContent.trim());
  const sizeUi=uiSizes.join()==='1K,2K,4K'&&!host.querySelector('[data-action="size"].selected')&&
    host.textContent.includes('生成档位 · 回贴原图')&&!!host.querySelector('[data-action="regroup"]');
  const pick=size=>host.querySelector('[data-action="size"][data-size="'+size+'"]').click();
  pick('1K');
  const [selected]=await api.scan(root);
  const stored1k=selected.data.imageSize==='1K'&&!!host.querySelector('[data-action="size"][data-size="1K"].selected')&&
    (await manifestOf(selected.store)).imageSize==='1K';
  pick('1K');
  const [cleared]=await api.scan(root);
  const toggleOff=cleared.data.imageSize===''&&!host.querySelector('[data-action="size"].selected')&&
    (await manifestOf(cleared.store)).imageSize===''&&host.textContent.includes('生成档位 · 回贴原图');
  pick('1K');
  const [p]=await api.scan(root);
  // 整图生成必须保留模型返回的原始高分辨率成片，不再先缩回底图尺寸
  let nativeOk=false;
  try{
    const big=mk(400,480),bctx=big.getContext('2d');
    bctx.fillStyle='#357';bctx.fillRect(0,0,400,480);
    bctx.fillStyle='#d94';bctx.fillRect(52,68,36,44);
    const bigSrc=big.toDataURL('image/png'),bigImage=await core.loadImage(bigSrc);
    const nativePatch=await core.makePatch(canvas,{key:'outfit',method:'generate',prompt:'',
      polygon:[{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}]},{
      fullFrame:true,imageSize:'2K',
      generate:async()=>({src:bigSrc,image:bigImage,info:{model:'模拟'},prompt:'高清重建测试'})
    });
    nativeOk=nativePatch.mask===null&&nativePatch.output.width===400&&nativePatch.output.height===480&&
      nativePatch.nativeSize?.width===400&&nativePatch.nativeSize?.height===480&&
      !!nativePatch.fullFrame&&nativePatch.rawSize.width===400&&nativePatch.rawSize.height===480;
  }catch(error){nativeOk=String(error)}
  await api.controller({}).run([p]);
  if(p.data.jobs.some(j=>j.status!=='done'))return {helperOk,sizeUi,toggleOff,stored1k,nativeOk,firstOk:false,regroupOk:false,
    requests:requests.join(),debug:{error:p.error,analysis:p.data.analysis,jobs:p.data.jobs.map(j=>({name:j.name,status:j.status,error:j.error}))}};
  const firstJob=p.data.jobs[0],secondJob=p.data.jobs[1];
  const c1=await (await projectFileHandle(p.c,firstJob.output)).getFile();
  const c2=await (await projectFileHandle(p.c,secondJob.output)).getFile();
  const snap1=await readProjectFolder(await (await p.store.getDirectoryHandle('工程')).getDirectoryHandle(firstJob.resultId));
  const outLayer=snap1.project.layers.find(layer=>layer.batchRole==='result');
  const noMask1k=!outLayer.mask&&outLayer.versions.at(-1)?.label==='整图版本'&&diffCalls===0;
  const firstOk=requests.join()==='1K,1K'&&p.data.jobs.every(j=>j.status==='done'&&j.imageSize==='1K'&&j.version===1)&&
    bodies.slice(0,2).length===2&&bodies.slice(0,2).every(b=>b.prompt.includes('高清重建')&&b.prompt.includes('1K'))&&
    await jpegSize(c1)==='853x1024'&&await jpegSize(c2)==='853x1024'&&
    snap1.project.width===853&&snap1.project.height===1024&&
    outLayer.naturalWidth===853&&outLayer.naturalHeight===1024&&noMask1k;
  await AIPhotoOutfitPanel.load(root);
  pick('2K');
  const beforeRegroup=requests.length;
  host.querySelector('[data-action="regroup"]').click();
  await until(()=>!!$('#confirmRegroupBtn'));
  const confirmText=$('#modal').textContent.includes('该组全部 2 张底图')&&$('#modal').textContent.includes('2K');
  $('#confirmRegroupBtn').click();
  const done=await until(async()=>{
    try{
      const [scan]=await api.scan(root);
      return scan.data.jobs.every(j=>j.status==='done'&&j.version===2);
    }catch{return false}
  });
  const [reloaded]=await api.scan(root);
  const r1=reloaded.data.jobs[0],r2=reloaded.data.jobs[1];
  const c1v2=await (await projectFileHandle(reloaded.c,r1.output)).getFile();
  const c2v2=await (await projectFileHandle(reloaded.c,r2.output)).getFile();
  const oldC=await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(reloaded.c,firstJob.output))&&
    await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(reloaded.c,secondJob.output));
  const snap2=await readProjectFolder(await (await reloaded.store.getDirectoryHandle('工程')).getDirectoryHandle(r1.resultId));
  const snap2Result=snap2.project.layers.find(layer=>layer.batchRole==='result');
  const noMask2k=!snap2Result.mask&&snap2Result.versions.at(-1)?.label==='整图版本'&&diffCalls===0;
  const regroupOk=done&&confirmText&&requests.slice(beforeRegroup).join()==='2K,2K'&&noMask2k&&
    reloaded.data.imageSize==='2K'&&!!host.querySelector('[data-action="size"][data-size="2K"].selected')&&
    r1.version===2&&r2.version===2&&r1.imageSize==='2K'&&r2.imageSize==='2K'&&
    r1.history.length===1&&r1.history[0].imageSize==='1K'&&r1.history[0].output===firstJob.output&&
    r1.output==='AI-'+r1.name.replace(/\.png$/,'')+'--v2.jpg'&&
    r2.output==='AI-'+r2.name.replace(/\.png$/,'')+'--v2.jpg'&&
    await jpegSize(c1v2)==='1707x2048'&&await jpegSize(c2v2)==='1707x2048'&&
    snap2.project.width===1707&&snap2.project.height===2048&&oldC&&
    (await manifestOf(reloaded.store)).imageSize==='2K';
  const beforeRedraw=requests.length,bodiesBefore=bodies.length;
  host.querySelector('[data-action="regroup"]').click();
  await until(()=>!!$('#regroupPrompt'));
  $('#regroupPrompt').value='把整张图改成黑白电影风格';
  $('#confirmRegroupBtn').click();
  const redrawDone=await until(async()=>{
    try{
      const [scan]=await api.scan(root);
      return scan.data.jobs.every(j=>j.status==='done'&&j.version===3);
    }catch{return false}
  });
  const redrawBodies=bodies.slice(bodiesBefore);
  const [afterRedraw]=await api.scan(root);
  const v3=await (await projectFileHandle(afterRedraw.c,afterRedraw.data.jobs[0].output)).getFile();
  const redrawSnap=await readProjectFolder(await (await afterRedraw.store.getDirectoryHandle('工程')).getDirectoryHandle(afterRedraw.data.jobs[0].resultId));
  const redrawResult=redrawSnap.project.layers.find(layer=>layer.batchRole==='result');
  const noMaskRedraw=!redrawResult.mask&&redrawResult.versions.at(-1)?.label==='整图版本'&&diffCalls===0;
  const redrawOk=redrawDone&&requests.slice(beforeRedraw).join()==='2K,2K'&&noMaskRedraw&&redrawBodies.length===2&&
    redrawBodies.every(b=>b.prompt.includes('把整张图改成黑白电影风格')&&
      !b.prompt.includes('图1是唯一编辑底图')&&b.prompt.includes('高清重建')&&
      b.images.length===1&&b.imageSize==='2K')&&
    await jpegSize(v3)==='1707x2048'&&afterRedraw.data.jobs.every(j=>j.imageSize==='2K');
  // 取消档位后默认回贴原图：不弹档位选择窗，保持原图尺寸，不显示整图重绘提示词
  pick('2K');
  const [noSize]=await api.scan(root);
  const toggledOff2=noSize.data.imageSize===''&&(await manifestOf(noSize.store)).imageSize===''&&
    host.textContent.includes('生成档位 · 回贴原图');
  const beforePaste=requests.length;
  host.querySelector('[data-action="regroup"]').click();
  await until(()=>!!$('#confirmRegroupBtn'));
  const pasteUi=$('#modal h2').textContent==='批量重新生成该组图片'&&
    $('#modal').textContent.includes('回贴到原图')&&!$('#regroupPrompt');
  $('#confirmRegroupBtn').click();
  const pasteDone=await until(async()=>{
    try{
      const [scan]=await api.scan(root);
      return scan.data.jobs.every(j=>j.status==='done'&&j.version===4);
    }catch{return false}
  });
  const [pasted]=await api.scan(root);
  const pasteC=await (await projectFileHandle(pasted.c,pasted.data.jobs[0].output)).getFile();
  const pasteSnap=await readProjectFolder(await (await pasted.store.getDirectoryHandle('工程')).getDirectoryHandle(pasted.data.jobs[0].resultId));
  const pasteResult=pasteSnap.project.layers.find(layer=>layer.batchRole==='result');
  const pasteMaskOk=pasteResult.mask?.startsWith('data:image/png;base64,')&&
    pasteResult.versions.at(-1)?.label==='回贴版本'&&diffCalls===2;
  const pasteBackOk=pasteUi&&pasteDone&&requests.slice(beforePaste).join()==='1K,1K'&&pasteMaskOk&&
    pasted.data.jobs.every(j=>j.imageSize===''&&j.version===4&&j.history.length===3&&j.history[2].imageSize==='2K')&&
    await jpegSize(pasteC)==='100x120'&&pasteSnap.project.width===100&&pasteSnap.project.height===120;
  return {helperOk,nativeOk,sizeUi,toggleOff,stored1k,firstOk,noMask1k,noMask2k,noMaskRedraw,pasteMaskOk,
    regroupOk,redrawOk,toggledOff2,pasteBackOk,diffCalls,requests:requests.join()};
  }finally{
    window.fetch=originalFetch;loadConfig=originalConfig;
    AIPhotoBatchSubject.subjectDifference=originalDifference;
    if(window.AIPhotoDesktop&&originalAnalyze)window.AIPhotoDesktop.analyzeWithChatGpt=originalAnalyze;
  }
}

async function exerciseOutfitBusyUi() {
  const api=AIPhotoOutfit,core=AIPhotoBatchEdit,host=$('#outfitWorkspace');
  const dir=(root,name)=>root.getDirectoryHandle(name,{create:true});
  const root=await dir(folderRoot,'并行界面测试'),a=await dir(root,'A'),b=await dir(root,'B');
  const make=async color=>{
    const canvas=mk(100,120),ctx=canvas.getContext('2d');
    ctx.fillStyle=color;ctx.fillRect(0,0,100,120);ctx.fillStyle='#fff';ctx.fillRect(20,10,60,85);
    return core.canvasBlob(canvas);
  };
  await putProjectFile(a,'参考上衣.png',await make('#345'));
  const names=['界面阻塞.png','界面重试.png','界面取回.png','界面审查.png'];
  for(const [i,name] of names.entries())await putProjectFile(b,name,await make(['#456','#567','#678','#789'][i]));
  const [source]=await api.scan(root);
  source.data.analysis='并行界面分析';
  source.data.imageSize='1K';
  const target={subject:'人物',pose:'正面',box:[100,0,900,1000],uncertain:false,v:2};
  for(const item of source.data.jobs)item.target={...target};
  const named=Object.fromEntries(source.data.jobs.map(item=>[item.name,item]));
  const blocking=named['界面阻塞.png'],retry=named['界面重试.png'],recover=named['界面取回.png'],review=named['界面审查.png'];
  source.data.jobs=[blocking,retry,recover,review];
  retry.status='error';retry.error='generate failed';
  recover.status='unconfirmed';recover.error='';
  recover.remote={id:'ui-recover-id',model:'nano-banana-3',origin:'https://grsai.dakka.com.cn',step:'direct',taskPrompt:'待恢复'};
  review.status='review';review.resultId='界面审查';review.result='审查图/界面审查.jpg';review.approved=false;review.output=null;review.warnings=[];
  await api.controller({}).save(source);
  const makeJpeg=color=>{
    const canvas=mk(100,120),ctx=canvas.getContext('2d');
    ctx.fillStyle=color;ctx.fillRect(0,0,100,120);
    return new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(new Error('无法编码 JPG')),'image/jpeg',.9));
  };
  await putProjectFile(await dir(source.store,'审查图'),'界面审查.jpg',await makeJpeg('#ace'));
  await putProjectFile(await dir(await dir(source.store,'工程'),'界面审查'),'项目.aiphoto.json','{}');
  await api.controller({}).save(source);
  const originalFetch=window.fetch,originalConfig=loadConfig;
  const apiUrl='https://grsai.dakka.com.cn/v1/api/generate';
  let releasePoll;
  const pollGate=new Promise(resolve=>{releasePoll=resolve});
  let posts=0,polls=0;
  loadConfig=()=>({analysisMode:'local',imageUrl:apiUrl,imageKey:'test-key',imageModel:'nano-banana-3',serviceUrl:'http://127.0.0.1:9'});
  window.fetch=(url,options)=>{
    if(String(url)===apiUrl){posts++;return Promise.resolve(Response.json({id:'ui-block-task',status:'queued'}))}
    if(String(url).startsWith('https://grsai.dakka.com.cn/v1/api/result?')){
      polls++;
      return pollGate.then(()=>Response.json({id:'ui-block-task',status:'failed',error:'模拟终止'}));
    }
    return originalFetch(url,options);
  };
  const until=async(test,timeout=8000)=>{
    const end=Date.now()+timeout;
    while(Date.now()<end){if(test())return true;await new Promise(resolve=>setTimeout(resolve,20))}
    return false;
  };
  const card=name=>[...host.querySelectorAll('[data-job]')].find(button=>button.querySelector('.batch-thumb-name').textContent===name);
  const clickJob=name=>{const button=card(name);if(!button)throw Error('找不到界面任务 '+name);button.click()};
  try{
    await host.ondrop({preventDefault(){},stopPropagation(){},dataTransfer:{items:[{getAsFileSystemHandle:async()=>root}]}});
    clickJob('界面阻塞.png');
    const initialLabel=host.querySelector('[data-action="single"]')?.textContent.trim();
    host.querySelector('[data-action="single"]').click();
    const started=await until(()=>!!host.querySelector('.workspace-task-actions [data-action="pause"]')&&
      host.querySelector('[data-job].active')?.dataset.status==='整图生成');
    const activeButtonDisabled=host.querySelector('[data-action="single"]').disabled;
    clickJob('界面审查.png');
    const regroupButton=host.querySelector('[data-action="regroup"]');
    regroupButton.click();
    await until(()=>$('#modalBackdrop').classList.contains('open')&&!!$('#confirmRegroupBtn'));
    const busyRegroupOpens=!regroupButton.disabled&&
      $('#modal').textContent.includes('立即插队加入生图队列');
    $('#cancelRegroupBtn').click();
    const sizeButton=host.querySelector('[data-action="size"][data-size="2K"]');
    const sizeSelectedBefore=sizeButton.classList.contains('selected');
    sizeButton.click();
    await until(()=>$('#toast').textContent.includes('再修改生成档位'));
    const busySizeBlocked=!sizeButton.disabled&&
      $('#toast').textContent.includes('再修改生成档位')&&
      sizeButton.classList.contains('selected')===sizeSelectedBefore;
    const reviewLabel=host.querySelector('[data-job].active .batch-thumb-status').textContent;
    const approveButton=host.querySelector('[data-action="approve"]'),openButton=host.querySelector('[data-action="open"]');
    const reviewEnabled=!approveButton&&!!openButton&&!openButton.disabled;
    const approved=card('界面审查.png')?.querySelector('.batch-thumb-status').textContent==='已完成'&&
      !!(await AIPhotoBatchWorkbench.exists(async()=>projectFileHandle(await root.getDirectoryHandle('C'),'AI-界面审查.jpg')));
    const stillBusyAfterApprove=approved&&!!host.querySelector('.workspace-task-actions [data-action="pause"]');
    clickJob('界面重试.png');
    const retryButton=host.querySelector('[data-action="single"]');
    const retryEnabled=retryButton.textContent.trim()==='重试此图'&&!retryButton.disabled;
    clickJob('界面取回.png');
    const recoverButton=host.querySelector('[data-action="single"]');
    const recoverEnabled=recoverButton.textContent.trim()==='继续查询此图'&&!recoverButton.disabled&&
      host.querySelector('[data-job].active .batch-thumb-status').textContent==='结果待确认';
    return {initialLabel,started,activeButtonDisabled,busyRegroupOpens,busySizeBlocked,
      reviewLabel,reviewEnabled,approved,
      stillBusyAfterApprove,retryEnabled,recoverEnabled,posts,polls};
  }finally{
    releasePoll();
    await until(()=>!host.querySelector('.workspace-task-actions [data-action="pause"]'),5000);
    window.fetch=originalFetch;
    loadConfig=originalConfig;
  }
}

async function exerciseOutfitRegroupWhileBusy() {
  const api=AIPhotoOutfit,core=AIPhotoBatchEdit,host=$('#outfitWorkspace');
  const dir=(root,name)=>root.getDirectoryHandle(name,{create:true});
  const root=await dir(folderRoot,'排队整组重生成-'+Date.now()),a=await dir(root,'A'),b=await dir(root,'B');
  const canvas=mk(100,120),ctx=canvas.getContext('2d');
  ctx.fillStyle='#295';ctx.fillRect(0,0,100,120);
  ctx.fillStyle='#c56';ctx.fillRect(20,10,60,85);
  const png=await core.canvasBlob(canvas);
  await putProjectFile(a,'参考裙装.png',png);
  await putProjectFile(b,'底图甲.png',png);
  await putProjectFile(b,'底图乙.png',png);
  const until=async(test,timeout=12000)=>{
    const end=Date.now()+timeout;
    while(Date.now()<end){if(await test())return true;await new Promise(resolve=>setTimeout(resolve,25))}
    return false;
  };
  const requests=[],originalFetch=window.fetch,originalConfig=loadConfig;
  const originalAnalyze=window.AIPhotoDesktop?.analyzeWithChatGpt,originalDifference=AIPhotoBatchSubject.subjectDifference;
  AIPhotoBatchSubject.subjectDifference=originalDifference;
  if(window.AIPhotoDesktop)window.AIPhotoDesktop.analyzeWithChatGpt=async(kind,payload)=>({
    result:payload.stage==='locate'?
      (payload.prompt.includes('只审查，图1原底图')?{warning:''}:{subject:'人物',pose:'正面',box:[100,0,900,1000],uncertain:false}):
      {description:'红色上衣',proportions:'',insufficient:false}
  });
  const apiUrl='https://grsai.dakka.com.cn/v1/api/generate';
  const resultUrl='https://grsai.dakka.com.cn/v1/api/result?';
  const out=mk(100,120),paint=out.getContext('2d');
  paint.drawImage(canvas,0,0);
  paint.fillStyle='#347';paint.fillRect(27,18,40,45);
  const generatedBase64=out.toDataURL('image/png').split(',')[1];
  let phase=1,seq=0,releasePoll;
  const pollGate=new Promise(resolve=>{releasePoll=resolve});
  loadConfig=()=>({analysisMode:'local',imageUrl:apiUrl,imageKey:'test-key',imageModel:'nano-banana-3',
    serviceUrl:'http://127.0.0.1:9',backgroundGeneration:false});
  window.fetch=(url,options)=>{
    const text=String(url);
    if(text.endsWith('/api/batch-analyze')){
      const body=JSON.parse(options.body);
      const result=body.stage==='locate'?
        (body.prompt.includes('只审查，图1原底图')?{warning:''}:{subject:'人物',pose:'正面',box:[100,0,900,1000],uncertain:false}):
        {description:'红色上衣',proportions:'',insufficient:false};
      return Promise.resolve(Response.json({result}));
    }
    if(text===apiUrl){
      const body=JSON.parse(options.body);
      requests.push({phase,size:body.imageSize});
      return Promise.resolve(Response.json({id:'queue-task-'+(++seq),status:'queued'}));
    }
    if(text.startsWith(resultUrl)){
      const ok=()=>Response.json({id:'queue-task',status:'succeeded',results:[{b64_json:generatedBase64}]});
      return phase===2?pollGate.then(ok):Promise.resolve(ok());
    }
    return originalFetch(url,options);
  };
  const card=name=>[...host.querySelectorAll('[data-job]')].find(button=>button.querySelector('.batch-thumb-name').textContent===name);
  try{
    const [initial]=await api.scan(root);
    await api.controller({}).run([initial]);
    const first=await until(async()=>{
      const [scan]=await api.scan(root);
      return scan.data.jobs.every(j=>j.status==='done'&&j.version===1);
    },4000);
    phase=2;
    await host.ondrop({preventDefault(){},stopPropagation(){},dataTransfer:{items:[{getAsFileSystemHandle:async()=>root}]}});
    card('底图甲.png').click();
    host.querySelector('[data-action="single"]').click();
    const started=await until(()=>requests.length===3&&card('底图甲.png').dataset.status==='替换穿搭',5000);
    host.querySelector('[data-action="regroup"]').click();
    await until(()=>$('#modalBackdrop').classList.contains('open')&&!!$('#confirmRegroupBtn'));
    const confirmText=$('#modal').textContent.includes('立即插队加入生图队列')&&
      $('#modal').textContent.includes('正在生成的底图完成本轮后自动重生成');
    $('#confirmRegroupBtn').click();
    const queued=await until(()=>$('#toast').textContent.includes('已将 2 张底图加入生图队列')&&requests.length===4);
    const [during]=await api.scan(root);
    const duringFirst=during.data.jobs.find(j=>j.name==='底图甲.png');
    const duringSecond=during.data.jobs.find(j=>j.name==='底图乙.png');
    const enqueuedWhileBusy=queued&&duringFirst.status==='pending'&&duringFirst.version===2&&
      duringSecond.status==='pending'&&duringSecond.version===2;
    phase=3;releasePoll();
    const finished=await until(async()=>{
      const [scan]=await api.scan(root);
      return scan.data.jobs.find(j=>j.name==='底图甲.png')?.status==='done'&&
        scan.data.jobs.find(j=>j.name==='底图乙.png')?.status==='done'&&
        scan.data.jobs.find(j=>j.name==='底图甲.png')?.version===3;
    });
    const [final]=await api.scan(root);
    const f1=final.data.jobs.find(j=>j.name==='底图甲.png'),f2=final.data.jobs.find(j=>j.name==='底图乙.png');
    const allRegenerated=finished&&requests.length===5&&f1.version===3&&f2.version===2&&
      f1.history.length===2&&f2.history.length===1&&
      !!(await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(final.c,f1.output)))&&
      !!(await AIPhotoBatchWorkbench.exists(()=>projectFileHandle(final.c,f2.output)));
    return {first,started,confirmText,enqueuedWhileBusy,allRegenerated,
      requests:requests.map(r=>r.phase+':'+r.size).join()};
  }finally{
    releasePoll();
    window.fetch=originalFetch;loadConfig=originalConfig;
    AIPhotoBatchSubject.subjectDifference=originalDifference;
    if(window.AIPhotoDesktop&&originalAnalyze)window.AIPhotoDesktop.analyzeWithChatGpt=originalAnalyze;
  }
}

async function exerciseOutfitQueueManager() {
  const api=AIPhotoOutfit,core=AIPhotoBatchEdit,host=$('#outfitWorkspace');
  const dir=(root,name)=>root.getDirectoryHandle(name,{create:true});
  const root=await dir(folderRoot,'队列管理-'+Date.now()),a=await dir(root,'A'),b=await dir(root,'B');
  const canvas=mk(100,120),ctx=canvas.getContext('2d');
  ctx.fillStyle='#295';ctx.fillRect(0,0,100,120);
  ctx.fillStyle='#c56';ctx.fillRect(20,10,60,85);
  const png=await core.canvasBlob(canvas);
  await putProjectFile(a,'参考裙装.png',png);
  for(const name of ['队列甲.png','队列乙.png','队列丙.png'])await putProjectFile(b,name,png);
  const until=async(test,timeout=12000)=>{
    const end=Date.now()+timeout;
    while(Date.now()<end){if(await test())return true;await new Promise(resolve=>setTimeout(resolve,25))}
    return false;
  };
  const requests=[],originalFetch=window.fetch,originalConfig=loadConfig;
  const originalAnalyze=window.AIPhotoDesktop?.analyzeWithChatGpt,originalDifference=AIPhotoBatchSubject.subjectDifference;
  AIPhotoBatchSubject.subjectDifference=originalDifference;
  if(window.AIPhotoDesktop)window.AIPhotoDesktop.analyzeWithChatGpt=async(kind,payload)=>({
    result:payload.stage==='locate'?
      (payload.prompt.includes('只审查，图1原底图')?{warning:''}:{subject:'人物',pose:'正面',box:[100,0,900,1000],uncertain:false}):
      {description:'红色上衣',proportions:'',insufficient:false}
  });
  const apiUrl='https://grsai.dakka.com.cn/v1/api/generate';
  const resultUrl='https://grsai.dakka.com.cn/v1/api/result?';
  const out=mk(100,120),paint=out.getContext('2d');
  paint.drawImage(canvas,0,0);
  paint.fillStyle='#347';paint.fillRect(27,18,40,45);
  const generatedBase64=out.toDataURL('image/png').split(',')[1];
  let phase=1,seq=0,releasePoll;
  const pollGate=new Promise(resolve=>{releasePoll=resolve});
  loadConfig=()=>({analysisMode:'local',imageUrl:apiUrl,imageKey:'test-key',imageModel:'nano-banana-3',
    serviceUrl:'http://127.0.0.1:9',backgroundGeneration:false});
  window.fetch=(url,options)=>{
    const text=String(url);
    if(text.endsWith('/api/batch-analyze')){
      const body=JSON.parse(options.body);
      const result=body.stage==='locate'?
        (body.prompt.includes('只审查，图1原底图')?{warning:''}:{subject:'人物',pose:'正面',box:[100,0,900,1000],uncertain:false}):
        {description:'红色上衣',proportions:'',insufficient:false};
      return Promise.resolve(Response.json({result}));
    }
    if(text===apiUrl){
      requests.push({phase});
      return Promise.resolve(Response.json({id:'queue-mgr-'+(++seq),status:'queued'}));
    }
    if(text.startsWith(resultUrl)){
      const ok=()=>Response.json({id:'queue-mgr',status:'succeeded',results:[{b64_json:generatedBase64}]});
      return phase===2?pollGate.then(ok):Promise.resolve(ok());
    }
    return originalFetch(url,options);
  };
  core.configureScheduler({initial:2,maxActive:4,intervalMs:25});
  try{
    const [initial]=await api.scan(root);
    await api.controller({}).run([initial]);
    const first=await until(async()=>{
      const [scan]=await api.scan(root);
      return scan.data.jobs.every(j=>j.status==='done'&&j.version===1);
    },6000);
    phase=2;
    await host.ondrop({preventDefault(){},stopPropagation(){},dataTransfer:{items:[{getAsFileSystemHandle:async()=>root}]}});
    host.querySelector('[data-action="regroup"]').click();
    await until(()=>!!$('#confirmRegroupBtn'));
    $('#confirmRegroupBtn').click();
    const queued=await until(()=>core.schedulerState().queue.length===3&&core.schedulerState().waiting===1,6000);
    host.querySelector('[data-action="queue"]').click();
    await until(()=>!!$('#queueManagerBody'));
    const bodyText=$('#queueManagerBody').textContent;
    const shown=bodyText.includes('生图队列')||$('#modal').textContent.includes('生图队列');
    const progress=bodyText.includes('进行中 2/4')&&bodyText.includes('排队 1')&&
      bodyText.includes('当前队列（3）')&&bodyText.includes('最近记录');
    const removeButtons=[...$('#queueManagerBody').querySelectorAll('[data-queue-remove]')];
    const removeId=Number(removeButtons[0]?.dataset.queueRemove);
    const removeRowText=removeButtons[0]?.closest('.queue-row')?.textContent||'';
    const removeTargetName=removeRowText.match(/队列[甲乙丙]\.png/)?.[0]||'';
    const removeTarget=removeButtons.length===1&&removeId>0&&!!removeTargetName;
    $('#queueManagerBody [data-action="queueToggle"]').click();
    const paused=core.schedulerState().paused&&core.schedulerState().waiting===1&&
      $('#queueManagerBody').textContent.includes('已暂停')&&
      !!host.querySelector('.workspace-task-actions [data-action="pause"]');
    $('#queueManagerBody [data-queue-remove]').click();
    const removed=await until(()=>core.schedulerState().waiting===0&&
      core.schedulerState().queue.length===2&&
      core.schedulerState().history.some(item=>item.id===removeId&&item.status==='removed'),4000);
    const removedToast=$('#toast').textContent.includes('已从队列移除');
    const [during]=await api.scan(root);
    const removedJob=during.data.jobs.find(j=>j.name===removeTargetName);
    const removedState=!!removedJob&&removedJob.status==='pending'&&removedJob.version===2&&!removedJob.output;
    $('#queueManagerBody [data-action="queueToggle"]').click();
    const resumed=!core.schedulerState().paused&&!core.schedulerState().queue.some(item=>item.id===removeId);
    phase=3;releasePoll();
    const finished=await until(async()=>{
      const [scan]=await api.scan(root);
      return scan.data.jobs.filter(j=>j.status==='done'&&j.version===2).length===2;
    },8000);
    const [final]=await api.scan(root);
    const c=final.data.jobs.find(j=>j.name===removeTargetName);
    const noRegenerate=requests.length===5&&c.status==='pending'&&c.version===2&&
      $('#queueManagerBody').textContent.includes('已移除');
    closeModal();
    return {first,queued,shown,progress,removeTarget,paused,removed,removedToast,removedState,
      resumed,finished,noRegenerate,requests:requests.length};
  }finally{
    releasePoll();
    window.fetch=originalFetch;loadConfig=originalConfig;
    AIPhotoBatchSubject.subjectDifference=originalDifference;
    if(window.AIPhotoDesktop&&originalAnalyze)window.AIPhotoDesktop.analyzeWithChatGpt=originalAnalyze;
    core.resumeScheduler();
    closeModal();
  }
}

async function exerciseOutfitResumeAfterReload() {
  const api=AIPhotoOutfit,core=AIPhotoBatchEdit,subjectApi=AIPhotoBatchSubject,host=$('#outfitWorkspace');
  const dir=(root,name)=>root.getDirectoryHandle(name,{create:true});
  const root=await dir(folderRoot,'刷新恢复测试'),a=await dir(root,'A'),b=await dir(root,'B');
  const make=async color=>{
    const canvas=mk(100,120),ctx=canvas.getContext('2d');
    ctx.fillStyle=color;ctx.fillRect(0,0,100,120);ctx.fillStyle='#fff';ctx.fillRect(20,10,60,85);
    return core.canvasBlob(canvas);
  };
  await putProjectFile(a,'参考上衣.png',await make('#345'));
  await putProjectFile(b,'待刷新.png',await make('#456'));
  await putProjectFile(b,'待刷新空档.png',await make('#789'));
  const [source]=await api.scan(root);
  source.data.analysis='刷新恢复分析';
  const job=source.data.jobs.find(item=>item.name==='待刷新.png'),gap=source.data.jobs.find(item=>item.name==='待刷新空档.png');
  job.target={subject:'人物',pose:'正面',box:[100,0,900,1000],uncertain:false,v:2};
  gap.target={...job.target};
  // 模拟页面卸载时已持久化的中间状态：上游任务已经交给本机后台，当前阶段是直接换装生成。
  job.status='替换穿搭';
  job.remote={id:'bg-existing-refresh',model:'nano-banana-3',origin:'https://grsaiapi.com',background:true,
    step:'direct',taskPrompt:'直接换装生成'};
  // 另一任务恰好在上一步已存盘、下一步尚未提交的“空档”刷新，只留下运行意图标记。
  gap.status='替换穿搭';gap.autoResume=true;
  await api.controller({}).save(source);
  const generated=mk(100,120),paint=generated.getContext('2d');
  paint.fillStyle='#456';paint.fillRect(0,0,100,120);
  paint.fillStyle='#fff';paint.fillRect(20,10,60,85);
  paint.fillStyle='#347';paint.fillRect(22,12,30,40);
  const generatedUrl=generated.toDataURL('image/png');
  const originalFetch=window.fetch,originalConfig=loadConfig,service='http://background-worker.test';
  const statusIds=[],submitted=[];
  loadConfig=()=>({analysisMode:'local',imageUrl:'https://grsaiapi.com/v1/api/generate',imageKey:'background-test-key',
    imageModel:'nano-banana-3',serviceUrl:service,backgroundGeneration:true});
  window.fetch=(url,options={})=>{
    const text=String(url),body=options.body?JSON.parse(options.body):{};
    if(text===service+'/api/generation/capabilities')return Promise.resolve(Response.json({ok:true,background:true}));
    if(text===service+'/api/generation/submit'){
      submitted.push(body);
      return Promise.resolve(Response.json({ok:true,task:{id:body.id,status:'running'}}));
    }
    if(text===service+'/api/generation/status'){
      statusIds.push(body.id);
      if(body.id==='bg-existing-refresh')return Promise.resolve(Response.json({ok:true,task:{id:body.id,status:'succeeded',
        providerTaskId:'upstream-resumed',results:[{url:generatedUrl}]}}));
      return Promise.resolve(Response.json({ok:true,task:{id:body.id,status:'failed',error:'模拟第二幕终止'}}));
    }
    return originalFetch(url,options);
  };
  try{
    const record={projectId:source.data.id,jobKey:job.key,jobName:job.name,workHandle:root,path:'刷新恢复测试'};
    const resumed=await AIPhotoOutfitPanel.resumePending(record);
    let finished=false;
    const end=Date.now()+8000;
    while(Date.now()<end){
      const card=host.querySelector('[data-job].active')||host.querySelector('[data-job]');
      const statuses=[...host.querySelectorAll('[data-job] .batch-thumb-status')].map(item=>item.textContent);
      if(submitted.length>=1&&statuses.length===2&&statuses.some(text=>text==='失败')&&
        statuses.some(text=>['需复核','待审查','已完成'].includes(text))){finished=true;break}
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    const resumedExisting=resumed&&statusIds[0]==='bg-existing-refresh'&&!submitted.some(item=>item.id==='bg-existing-refresh');
    const continuedNextStage=submitted.length===1&&new Set(submitted.map(item=>item.id)).size===1&&
      submitted.every(item=>item.id.startsWith('bg-')&&item.imageKey==='background-test-key'&&item.images.length>=1);
    const uiRestored=!!host.querySelector('[data-job]')&&host.textContent.includes('刷新恢复测试')&&$('#app').dataset.workspace==='outfit';
    const disk=JSON.parse(await (await projectFileHandle(source.store,'批次.json')).getFile().then(file=>file.text()));
    const flagsCleared=disk.jobs.every(item=>item.status!=='error'||item.autoResume===undefined);
    return {resumed,finished,resumedExisting,continuedNextStage,uiRestored,flagsCleared,statusIds,submitIds:submitted.map(item=>item.id)};
  }finally{
    window.fetch=originalFetch;loadConfig=originalConfig;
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
  layer.versions[0].mask=mask;layer.versions[0].maskFeather=0;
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
    restored.project.layers[0].mask===mask&&
    restored.project.layers[0].versions[0].mask===mask&&restored.project.layers[0].versions[0].maskFeather===0;

  // Exercise the layout written by builds that used no asset index.
  const legacy=structuredClone(manifest);
  delete legacy.assetRefs;
  const reopenedLegacy=await decodeDiskProject(legacy,lookup);
  const legacyOk=reopenedLegacy.project.originalSrc===original&&reopenedLegacy.project.layers[0].mask===mask&&
    reopenedLegacy.project.layers[0].versions[0].mask===mask;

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

async function exerciseSingleUpscale(){
  if(generationWorkspace()!=='edit')await AIPhotoBatchPanel.close();
  await newProject();
  localStorage.removeItem('aiphoto_upscale_size');
  const base=mk(80,60),ctx=base.getContext('2d');
  ctx.fillStyle='#446688';ctx.fillRect(0,0,80,60);ctx.fillStyle='#cc8844';ctx.fillRect(10,10,26,30);
  await handleFiles([new File([await AIPhotoBatchEdit.canvasBlob(base)],'单图超分.png',{type:'image/png'})]);
  const beforeSrc=state.originalSrc;
  const overlay=mk(80,60),octx=overlay.getContext('2d');
  octx.fillStyle='#22aa44';octx.fillRect(0,0,80,60);
  const top=makeImageLayer('顶层绿色',overlay.toDataURL('image/png'));
  Object.assign(top,{naturalWidth:80,naturalHeight:60});
  state.layers.unshift(top);state.selectedLayers=new Set([top.id]);renderAll();
  const buttonExists=!!$('#upscaleBtn')&&$('#upscaleBtn').textContent.trim()==='整图超分';
  const calls=[],originalGenerate=generateImageWithTask,originalConfig=loadConfig;
  loadConfig=()=>({imageUrl:'https://grsaiapi.com/v1/api/generate',imageKey:'upscale-test-key',imageModel:'nano-banana-3',serviceUrl:'http://127.0.0.1:9'});
  try{
    generateImageWithTask=async(config,payload,task,target,options)=>{
      calls.push({size:options?.imageSize,model:payload.model,prompt:payload.prompt,images:payload.image,target});
      task.requests?.push({target,model:payload.model,prompt:payload.prompt,references:[]});
      const out=mk(160,120),oc=out.getContext('2d');oc.fillStyle='#88aacc';oc.fillRect(0,0,160,120);
      const src=out.toDataURL('image/png');
      return {src,info:{model:payload.model,prompt:payload.prompt,time:new Date().toISOString()},image:await loadImage(src)};
    };
    $('#upscaleBtn').click();
    const modalTitle=$('#modal h2')?.textContent;
    const sizeButtons=$$('[data-upscale-size]').map(b=>b.dataset.upscaleSize).join(',');
    const noDefault=!$$('[data-upscale-size]').some(b=>b.classList.contains('selected'))&&
      $('#upscaleMode').textContent==='回贴原图';
    // 未选档位直接提交：默认回贴到原图，画布尺寸与原图不变，新增带蒙版的回贴图层
    $('#runUpscale').click();
    for(let i=0;i<120&&state.layers.length<3;i++)await new Promise(resolve=>setTimeout(resolve,25));
    const pasteSent=calls[0];
    const pasteBackOk=pasteSent&&pasteSent.size===undefined&&
      state.width===80&&state.height===60&&state.originalSrc===beforeSrc&&state.layers.length===3&&
      state.layers[0].name==='回贴原图'&&state.layers[0].mask?.startsWith('data:image/png;base64,')&&
      state.layers[0].naturalWidth===80&&state.layers[0].naturalHeight===60;
    undoHistory();
    const pasteUndoOk=state.width===80&&state.height===60&&state.layers.length===2&&state.originalSrc===beforeSrc;
    $('#upscaleBtn').click();
    $('[data-upscale-size="2K"]').click();
    const remembered2k=localStorage.getItem('aiphoto_upscale_size')==='2K'&&
      $('#upscaleMode').textContent==='整图生成';
    $('#runUpscale').click();
    for(let i=0;i<120&&state.width!==2048;i++)await new Promise(resolve=>setTimeout(resolve,25));
    const sent=calls[1];
    const sourcePixel=sent?await loadImage(sent.images[0]).then(img=>{
      const c=mk(img.naturalWidth,img.naturalHeight),x=c.getContext('2d');x.drawImage(img,0,0);
      return [...x.getImageData(40,30,1,1).data]
    }):[];
    const sourceOk=sourcePixel[0]===0x22&&sourcePixel[1]===0xaa&&sourcePixel[2]===0x44;
    const applied=state.width===2048&&state.height===1536&&state.layers.length===1&&
      state.layers[0].type==='image'&&state.layers[0].naturalWidth===2048&&state.layers[0].naturalHeight===1536&&
      !state.layers[0].mask&&state.layers[0].versions[0].label==='整图生成 2K'&&!state.analyzed&&state.elements.length===0&&
      $('#documentInfo').textContent==='2048 × 1536 px';
    const sizeOk=sent?.size==='2K'&&sent.prompt.includes('2K')&&sent.prompt.includes('Upscale')&&
      sent.model==='nano-banana-3'&&sent.images.length===1&&calls.length===2;
    undoHistory();
    const undoOk=state.width===80&&state.height===60&&state.layers.length===2&&state.originalSrc===beforeSrc;
    $('#upscaleBtn').click();
    const rememberedUi=!!$('[data-upscale-size="2K"].selected');
    $('[data-upscale-size="1K"]').click();
    $('#upscalePrompt').value='把整张图改成夜晚城市';
    $('#runUpscale').click();
    for(let i=0;i<120&&state.width!==1024;i++)await new Promise(resolve=>setTimeout(resolve,25));
    const redrawSent=calls[2];
    const redrawOk=redrawSent?.size==='1K'&&redrawSent.prompt.includes('把整张图改成夜晚城市')&&
      redrawSent.prompt.includes('保持图1的宽高比')&&!redrawSent.prompt.includes('Upscale this image')&&
      state.width===1024&&state.height===768&&state.layers.length===1&&!state.layers[0].mask&&
      state.layers[0].versions[0].label==='整图重绘 1K';
    undoHistory();
    // 再次点击已选档位可取消选择并恢复回贴原图模式
    $('#upscaleBtn').click();
    $('[data-upscale-size="1K"]').click();
    const toggleOff=localStorage.getItem('aiphoto_upscale_size')===null&&
      !$$('[data-upscale-size]').some(b=>b.classList.contains('selected'))&&
      $('#upscaleMode').textContent==='回贴原图'&&$('#runUpscale').textContent==='开始回贴原图';
    $('[data-upscale-size="4K"]').click();
    $('[data-upscale-size="4K"]').click();
    const toggleOff4k=localStorage.getItem('aiphoto_upscale_size')===null&&
      !$$('[data-upscale-size]').some(b=>b.classList.contains('selected'));
    closeModal();
    return {buttonExists,modalTitle,sizeButtons,noDefault,pasteBackOk,pasteUndoOk,remembered2k,sourceOk,applied,
      sizeOk,undoOk,rememberedUi,redrawOk,toggleOff,toggleOff4k,calls:calls.length};
  }finally{
    generateImageWithTask=originalGenerate;loadConfig=originalConfig;closeModal();
    localStorage.removeItem('aiphoto_upscale_size');
  }
}

async function exerciseSingleGenerationRetry(){
  if(generationWorkspace()!=='edit')await AIPhotoBatchPanel.close();
  await newProject();
  const base=mk(80,60),ctx=base.getContext('2d');
  ctx.fillStyle='#446688';ctx.fillRect(0,0,80,60);ctx.fillStyle='#cc8844';ctx.fillRect(10,10,26,30);
  await handleFiles([new File([await AIPhotoBatchEdit.canvasBlob(base)],'单图重试.png',{type:'image/png'})]);
  const layer=makeImageLayer('换装后人物',base.toDataURL());
  Object.assign(layer,{naturalWidth:80,naturalHeight:60});
  state.layers.unshift(layer);state.selectedLayers=new Set([layer.id]);state.view='result';state.compareOriginal=false;renderAll();
  const ref1=mk(30,30),r1=ref1.getContext('2d');r1.fillStyle='#aa3355';r1.fillRect(0,0,30,30);
  const ref2=mk(24,28),r2=ref2.getContext('2d');r2.fillStyle='#33aa55';r2.fillRect(0,0,24,28);
  const references=[ref1.toDataURL('image/png'),ref2.toDataURL('image/png')];
  const prompt='修改杯子的配色，只修改配色，不要添加标签和贴纸';
  const originalGenerate=generateImageWithTask,originalConfig=loadConfig;
  const calls=[];
  loadConfig=()=>({imageUrl:'https://grsaiapi.com/v1/api/generate',imageKey:'retry-test-key',imageModel:'nano-banana-3',serviceUrl:'http://127.0.0.1:9'});
  try{
    generateImageWithTask=async(config,payload,task,target,options)=>{
      calls.push({prompt:payload.prompt,references:[...(payload.image||[]).slice(1)],image0:payload.image?.[0],model:payload.model,target});
      task.requests?.push({target,model:payload.model,prompt:payload.prompt,references:[...(payload.image||[]).slice(1)]});
      if(calls.length===1)throw new Error('generate failed');
      const out=mk(80,60),o=out.getContext('2d');o.fillStyle='#557799';o.fillRect(0,0,80,60);o.fillStyle='#ffaa33';o.fillRect(12,12,26,30);
      const src=out.toDataURL('image/png');
      return {src,info:{model:payload.model,prompt:payload.prompt,time:new Date().toISOString()},image:await loadImage(src)};
    };
    const versionsBefore=layer.versions.length;
    await regenerateLayer(layer,true,prompt,references,['ref-a','ref-b']);
    const failed=generationTasks.findLast(item=>item.owner==='edit'&&item.status==='failed');
    openGenerationTasks();
    const modal=$('#modalBackdrop').classList.contains('open')&&($('#generationTaskDetails')?.textContent.includes('generate failed')||false);
    const retryButton=$('[data-retry-generation]');
    const promptShown=($('#generationTaskDetails pre')?.textContent||'').includes(prompt)&&
      ($('#generationTaskDetails pre')?.textContent||'').includes(AIPhotoBatchSubject.proportionLockLayer);
    const refsShown=$$('#generationTaskDetails .generation-references img').length===2;
    const label=failed?.label;
    const afterFailCalls=calls.length;
    retryButton?.click();
    for(let i=0;i<120&&calls.length<2;i++)await new Promise(resolve=>setTimeout(resolve,20));
    for(let i=0;i<80&&layer.versions.length<=versionsBefore;i++)await new Promise(resolve=>setTimeout(resolve,20));
    const modalClosed=!$('#modalBackdrop').classList.contains('open');
    const same=afterFailCalls===1&&calls.length===2&&calls[0].prompt===calls[1].prompt&&
      calls[0].prompt.includes(prompt)&&calls[0].prompt.includes(AIPhotoBatchSubject.proportionLockLayer)&&
      calls[0].model===calls[1].model&&calls[0].image0===calls[1].image0&&calls[0].target===calls[1].target&&
      calls[0].references.length===2&&calls[1].references.length===2&&
      calls[0].references.every((src,i)=>src===references[i])&&calls[1].references.every((src,i)=>src===references[i]);
    const succeeded=generationTasks.some(item=>item.owner==='edit'&&item.status==='succeeded'&&item.label==='局部生成')&&
      !generationTasks.some(item=>item.owner==='edit'&&item.status==='failed')&&
      layer.versions.length===versionsBefore+1&&layer.versions.at(-1).label==='重新生成'&&
      layer.versions.at(-1).referenceIds?.join(',')==='ref-a,ref-b'&&layer.src!==base.toDataURL();
    openGenerationTasks();
    const retryGone=!$('[data-retry-generation]');
    closeModal();
    return {failed:!!failed,label,modal,promptShown,refsShown,afterFailCalls,retryButton:!!retryButton,same,modalClosed,succeeded,retryGone,calls:calls.length};
  }finally{
    generateImageWithTask=originalGenerate;loadConfig=originalConfig;closeModal();
  }
}

async function exerciseSingleLayerReferenceChoice(){
  if(generationWorkspace()!=='edit')await AIPhotoBatchPanel.close();
  await newProject();
  const original=mk(80,60),oc=original.getContext('2d');
  oc.fillStyle='#203040';oc.fillRect(0,0,80,60);oc.fillStyle='#8899aa';oc.fillRect(5,5,20,20);
  await handleFiles([new File([await AIPhotoBatchEdit.canvasBlob(original)],'图层参考测试.png',{type:'image/png'})]);
  const originalSrc=state.originalSrc;
  const bgCanvas=mk(80,60),bc=bgCanvas.getContext('2d');bc.fillStyle='#405060';bc.fillRect(0,0,80,60);bc.fillStyle='#aabbcc';bc.fillRect(0,0,30,60);
  const subject=mk(80,60),sc=subject.getContext('2d');sc.fillStyle='#cc8844';sc.fillRect(20,10,30,40);
  const bgLayer=makeImageLayer('背景',bgCanvas.toDataURL());
  Object.assign(bgLayer,{isBackground:true,splitSourceLayerId:'source-x'});
  const splitLayer=makeImageLayer('人物',subject.toDataURL());
  Object.assign(splitLayer,{elementId:'el-person',splitBackgroundId:bgLayer.id,splitSourceLayerId:'source-x'});
  const maskedCanvas=mk(80,60),mc=maskedCanvas.getContext('2d');mc.fillStyle='#446688';mc.fillRect(0,0,80,60);mc.fillStyle='#cc8844';mc.fillRect(15,10,30,35);
  const maskedLayer=makeImageLayer('加蒙版的不透明图层',maskedCanvas.toDataURL());
  const maskCanvas=mk(80,60),mctx=maskCanvas.getContext('2d');mctx.fillStyle='#fff';mctx.fillRect(20,10,30,40);
  maskedLayer.mask=maskCanvas.toDataURL('image/png');
  state.layers.unshift(splitLayer,bgLayer,maskedLayer);
  state.selectedLayers=new Set([splitLayer.id]);state.view='result';state.compareOriginal=false;renderAll();
  const originalGenerate=generateImageWithTask,originalConfig=loadConfig;
  const payloads=[];
  let failNext=false;
  loadConfig=()=>({imageUrl:'https://grsaiapi.com/v1/api/generate',imageKey:'ref-test-key',imageModel:'nano-banana-3',serviceUrl:'http://127.0.0.1:9'});
  try{
    generateImageWithTask=async(config,payload,task,target,options)=>{
      payloads.push({image:[...(payload.image||[])],prompt:payload.prompt,background:payload.background,output_format:payload.output_format});
      if(failNext){failNext=false;throw new Error('split retry fail')}
      const out=mk(80,60),o=out.getContext('2d');
      if(payload.background==='transparent'){o.fillStyle='#cc8844';o.fillRect(20,10,30,40)}
      else{o.fillStyle='#557799';o.fillRect(0,0,80,60)}
      const src=out.toDataURL('image/png');
      return {src,info:{model:payload.model,prompt:payload.prompt},image:await loadImage(src)};
    };
    const userPrompt='把外套变成蓝色';
    const userRef=mk(12,12).toDataURL('image/png');
    const trans=await layerHasIntrinsicTransparency(splitLayer),maskedTrans=await layerHasIntrinsicTransparency(maskedLayer);
    await openPromptModal(splitLayer,true);
    const select=$('#backgroundRefChoice');
    const options=select?[...select.options].map(option=>option.value):[];
    const defaultChoice=select?.value||'';
    closeModal();
    await openPromptModal(maskedLayer,true);
    const maskedHasSelect=!!$('#backgroundRefChoice');
    closeModal();
    await requestRegenerate(maskedLayer,userPrompt,[userRef],{requests:[]},undefined,'background');
    const opaque=payloads.at(-1);
    const opaqueOk=opaque.image.length===2&&opaque.image[0]===maskedLayer.src&&opaque.image[1]===userRef&&
      opaque.prompt.startsWith(userPrompt+'\n'+AIPhotoBatchSubject.proportionLockLayer)&&
      opaque.background===undefined&&opaque.output_format===undefined;
    const plainLayer=makeImageLayer('普通图层',maskedCanvas.toDataURL());
    await requestRegenerate(plainLayer,userPrompt,[userRef],{requests:[]},undefined);
    const plain=payloads.at(-1);
    const plainOk=plain.image.length===2&&plain.image[0]===plainLayer.src&&plain.image[1]===userRef&&
      plain.prompt.startsWith(userPrompt+'\n'+AIPhotoBatchSubject.proportionLockLayer)&&
      plain.background===undefined&&plain.output_format===undefined;
    await requestRegenerate(splitLayer,userPrompt,[userRef],{requests:[]},undefined);
    const def=payloads.at(-1);
    const defaultOk=def.image.length===3&&def.image[0]===splitLayer.src&&def.image[1]===bgLayer.src&&def.image[2]===userRef&&
      def.prompt.includes('用户附图从图3开始')&&def.prompt.includes('图2是干净背景')&&def.prompt.includes('真实 Alpha')&&
      def.background==='transparent'&&def.output_format==='png';
    await requestRegenerate(splitLayer,userPrompt,[userRef],{requests:[]},undefined,'original');
    const orig=payloads.at(-1);
    const originalOk=orig.image.length===3&&orig.image[0]===splitLayer.src&&orig.image[1]===originalSrc&&orig.image[2]===userRef&&
      orig.prompt.includes('图2是原始底图')&&!orig.prompt.includes('图2是干净背景')&&orig.prompt.includes('真实 Alpha')&&
      orig.background==='transparent'&&orig.output_format==='png';
    await requestRegenerate(splitLayer,userPrompt,[userRef],{requests:[]},undefined,'none');
    const none=payloads.at(-1);
    const noneOk=none.image.length===2&&none.image[0]===splitLayer.src&&none.image[1]===userRef&&
      none.prompt.includes('用户附图从图2开始')&&!none.prompt.includes('图2是干净背景')&&!none.prompt.includes('图2是原始底图')&&
      none.prompt.includes('真实 Alpha')&&none.background==='transparent'&&none.output_format==='png';
    const callsBefore=payloads.length;
    failNext=true;
    await regenerateLayer(splitLayer,true,'重建拆分人物',[userRef],['rid-split'],null,'original');
    const splitFailed=generationTasks.findLast(item=>item.owner==='edit'&&item.status==='failed');
    openGenerationTasks();
    const splitRetryButton=$('[data-retry-generation]');
    const failedPayload=payloads.at(-1);
    splitRetryButton?.click();
    for(let i=0;i<120&&payloads.length<callsBefore+2;i++)await new Promise(resolve=>setTimeout(resolve,20));
    for(let i=0;i<80&&!generationTasks.some(item=>item.owner==='edit'&&item.status==='succeeded');i++)await new Promise(resolve=>setTimeout(resolve,20));
    const retryPayload=payloads.at(-1);
    const retrySame=!!splitFailed&&!!splitRetryButton&&payloads.length===callsBefore+2&&
      failedPayload.image[1]===originalSrc&&retryPayload.image[1]===originalSrc&&
      failedPayload.prompt===retryPayload.prompt&&failedPayload.references===undefined&&
      retryPayload.prompt.includes('图2是原始底图')&&retryPayload.prompt.includes('真实 Alpha');
    return {trans,maskedTrans,options,defaultChoice,maskedHasSelect,opaqueOk,plainOk,defaultOk,originalOk,noneOk,retrySame};
  }finally{
    generateImageWithTask=originalGenerate;loadConfig=originalConfig;closeModal();
  }
}

async function exerciseRegeneratedLayerMaskAndRollback(){
  if(generationWorkspace()!=='edit')await AIPhotoBatchPanel.close();
  await newProject();
  const bg=mk(80,60),bgc=bg.getContext('2d');
  bgc.fillStyle='#112233';bgc.fillRect(0,0,80,60);
  await handleFiles([new File([await AIPhotoBatchEdit.canvasBlob(bg)],'整层蒙版测试.png',{type:'image/png'})]);
  const deco=mk(80,60),dc=deco.getContext('2d');
  dc.fillStyle='#778899';dc.fillRect(60,40,10,10);
  const below=makeImageLayer('下方装饰层',deco.toDataURL());
  Object.assign(below,{naturalWidth:80,naturalHeight:60});
  const editCanvas=mk(80,60),ec=editCanvas.getContext('2d');
  ec.fillStyle='#112233';ec.fillRect(0,0,80,60);ec.fillStyle='#cc8844';ec.fillRect(10,10,20,20);
  const editLayer=makeImageLayer('编辑层',editCanvas.toDataURL());
  Object.assign(editLayer,{naturalWidth:80,naturalHeight:60});
  const initMask=mk(80,60),im=initMask.getContext('2d');
  im.fillStyle='#fff';im.fillRect(10,10,20,20);
  editLayer.mask=initMask.toDataURL('image/png');editLayer.maskFeather=0;
  state.layers.unshift(editLayer,below);
  state.selectedLayers=new Set([editLayer.id]);state.view='result';state.compareOriginal=false;renderAll();
  const originalGenerate=generateImageWithTask,originalConfig=loadConfig;
  let generation=0;
  const makeResult=(subjectColor,decoPreserve)=>{
    const out=mk(80,60),o=out.getContext('2d');
    o.fillStyle='#112233';o.fillRect(0,0,80,60);
    o.fillStyle=subjectColor;o.fillRect(10,10,20,20);
    o.fillStyle=decoPreserve?'#778899':'#112233';o.fillRect(60,40,10,10);
    return out.toDataURL('image/png');
  };
  loadConfig=()=>({imageUrl:'https://grsaiapi.com/v1/api/generate',imageKey:'mask-test-key',imageModel:'nano-banana-3',serviceUrl:'http://127.0.0.1:9'});
  try{
    generateImageWithTask=async(config,payload,task,target,options)=>{
      generation++;
      const src=generation===1?makeResult('#ff0000',true):makeResult('#00ff00',false);
      return {src,info:{model:payload.model,prompt:payload.prompt},image:await loadImage(src)};
    };
    await regenerateLayer(editLayer,true,'把主体改成红色');
    const v1=editLayer.versions[1];
    const maskPixels=async src=>{
      const cv=mk(80,60),ctx=cv.getContext('2d');
      ctx.drawImage(await loadImage(src),0,0,80,60);
      return ctx.getImageData(0,0,80,60).data;
    };
    const p1=await maskPixels(editLayer.mask);
    const alpha=(d,x,y)=>d[(y*80+x)*4+3];
    const rgb=(d,x,y)=>[...d.slice((y*80+x)*4,(y*80+x)*4+4)];
    const mask1Subject=alpha(p1,20,20),mask1Bg=alpha(p1,5,5),mask1Deco=alpha(p1,65,45);
    const v1Ok=!!v1?.mask&&v1.mask===editLayer.mask&&v1.maskFeather===0&&
      mask1Subject>250&&mask1Bg<5&&mask1Deco<5;
    const rendered1=await layerCanvas(editLayer);
    const r1=rendered1.getContext('2d').getImageData(0,0,80,60).data;
    const show1Subject=rgb(r1,20,20),show1Bg=rgb(r1,5,5),show1Deco=rgb(r1,65,45);
    const composite1Ok=show1Subject[0]>240&&show1Subject[1]<20&&show1Subject[3]===255&&
      show1Bg[3]===0&&show1Deco[3]===0;
    await regenerateLayer(editLayer,true,'把主体改成绿色并覆盖装饰');
    const v2=editLayer.versions[2];
    const p2=await maskPixels(v2.mask);
    const mask2Subject=alpha(p2,20,20)>250,mask2Deco=alpha(p2,65,45)>250;
    const mask2Changed=v2.mask!==v1.mask&&v2.mask===editLayer.mask&&mask2Subject&&mask2Deco;
    rollbackLayer(editLayer,v1);
    const rbV1Src=editLayer.src===v1.src,rbV1Mask=editLayer.mask===v1.mask;
    const rbV1Feather=!(Number(editLayer.maskFeather)||0);
    const rbV1Pixel=rgb((await layerCanvas(editLayer)).getContext('2d').getImageData(0,0,80,60).data,20,20);
    const rollbackV1=rbV1Src&&rbV1Mask&&rbV1Feather&&rbV1Pixel[0]>240&&rbV1Pixel[3]===255;
    rollbackLayer(editLayer,editLayer.versions[0]);
    const rollbackOrigin=editLayer.src===editLayer.versions[0].src&&!editLayer.mask&&!editLayer._maskCanvas;
    rollbackLayer(editLayer,v1);
    clearLayerMask(editLayer);
    const clearSynced=editLayer.versions[1].mask===null&&!editLayer.mask;
    return {generation,v1Ok,mask1Subject,mask1Bg,mask1Deco,composite1Ok,show1Subject,show1Bg,show1Deco,
      mask2Changed,mask2Subject,mask2Deco,rbV1Src,rbV1Mask,rbV1Feather,rbV1Pixel,rollbackV1,rollbackOrigin,clearSynced};
  }finally{
    generateImageWithTask=originalGenerate;loadConfig=originalConfig;closeModal();
  }
}

async function exerciseLocalCropGeneration(){
  if(generationWorkspace()!=='edit')await AIPhotoBatchPanel.close();
  await newProject();
  const base=mk(120,80),ctx=base.getContext('2d');
  ctx.fillStyle='#aabbcc';ctx.fillRect(0,0,120,80);ctx.fillStyle='#667788';ctx.fillRect(0,0,20,80);ctx.fillStyle='#ddccaa';ctx.fillRect(100,0,20,80);
  ctx.fillStyle='#cc8844';ctx.fillRect(50,24,10,6);
  await handleFiles([new File([await AIPhotoBatchEdit.canvasBlob(base)],'局部裁切测试.png',{type:'image/png'})]);
  const opaqueLayer=makeImageLayer('不透明局部图层',base.toDataURL());
  Object.assign(opaqueLayer,{naturalWidth:120,naturalHeight:80});
  const subject=mk(120,80),subjectCtx=subject.getContext('2d');
  subjectCtx.fillStyle='#dd3344';subjectCtx.fillRect(5,5,10,10);
  subjectCtx.fillStyle='#cc8844';subjectCtx.fillRect(45,25,20,30);
  const splitLayer=makeImageLayer('透明局部主体',subject.toDataURL());
  Object.assign(splitLayer,{elementId:'local-alpha',naturalWidth:120,naturalHeight:80});
  state.layers.unshift(opaqueLayer,splitLayer);
  state.selectedLayers=new Set([opaqueLayer.id]);state.view='result';state.compareOriginal=false;renderAll();
  const box={x:40/120,y:20/80,width:30/120,height:15/80};
  const splitBox={x:40/120,y:20/80,width:30/120,height:40/80};
  const squarePlan=planLocalCrop({x:30,y:20,width:40,height:40},120,80);
  const widePlan=planLocalCrop({x:40,y:20,width:30,height:15},120,80);
  const clippedPlan=planLocalCrop({x:118,y:78,width:2,height:2},120,80);
  const originalGenerate=generateImageWithTask,originalConfig=loadConfig;
  const payloads=[];
  loadConfig=()=>({imageUrl:'https://grsaiapi.com/v1/api/generate',imageKey:'local-crop-key',imageModel:'nano-banana-3',serviceUrl:'http://127.0.0.1:9'});
  try{
    generateImageWithTask=async(config,payload,task,target,options)=>{
      const input=await loadImage(payload.image[0]);
      const payloadRecord={prompt:payload.prompt,background:payload.background,output_format:payload.output_format,
        aspectRatio:payload.aspectRatio,imageLength:payload.image.length,width:input.naturalWidth,height:input.naturalHeight};
      payloads.push(payloadRecord);
      let out;
      if(payload.background==='transparent'){
        out=mk(30,40);const o=out.getContext('2d');o.fillStyle='#2255cc';o.fillRect(5,5,20,30);
      }else{
        out=mk(60,34);const o=out.getContext('2d');o.fillStyle='#aabbcc';o.fillRect(0,0,60,34);
        o.fillStyle='#2255cc';o.fillRect(20,10,20,12);
      }
      const src=out.toDataURL('image/png');
      return {src,image:await loadImage(src),info:{model:payload.model,prompt:payload.prompt}};
    };
    const opaqueOriginalSrc=opaqueLayer.src,splitOriginalSrc=splitLayer.src;
    await regenerateLayer(opaqueLayer,box,'把框选区域改成蓝色',[],[]);
    const opaquePayload=payloads.at(-1);
    const selectedOpaque=[...state.selectedLayers].map(id=>flattenLayers().find(layer=>layer.id===id)).find(layer=>layer&&layer.id!==opaqueLayer.id);
    const opaqueResult=selectedOpaque;
    const opaqueImage=await loadImage(opaqueResult.src);
    const opaqueCanvas=mk(120,80),opCtx=opaqueCanvas.getContext('2d');opCtx.drawImage(opaqueImage,0,0);
    const baseData=base.getContext('2d').getImageData(0,0,120,80).data,opaqueData=opCtx.getImageData(0,0,120,80).data;
    const pixelAt=(data,w,x,y)=>Array.from(data.slice((y*w+x)*4,(y*w+x)*4+4));
    const opaqueSourceImage=await loadImage(opaqueLayer.src),opaqueSourceCanvas=mk(120,80),opaqueSourceCtx=opaqueSourceCanvas.getContext('2d');
    opaqueSourceCtx.drawImage(opaqueSourceImage,0,0);
    const opaqueSourceData=opaqueSourceCtx.getImageData(0,0,120,80).data;
    const opaqueMaskImage=await loadImage(opaqueResult.mask),opaqueMaskCanvas=mk(120,80),opaqueMaskCtx=opaqueMaskCanvas.getContext('2d');
    opaqueMaskCtx.drawImage(opaqueMaskImage,0,0);
    const opaqueMaskData=opaqueMaskCtx.getImageData(0,0,120,80).data;
    const opaqueRendered=await layerCanvas(opaqueResult),opaqueRenderedData=opaqueRendered.getContext('2d').getImageData(0,0,120,80).data;
    const opaqueOutside=pixelAt(opaqueData,120,50,18).join()===pixelAt(baseData,120,50,18).join()&&
      pixelAt(opaqueData,120,50,36).join()===pixelAt(baseData,120,50,36).join()&&
      pixelAt(opaqueData,120,39,27).join()===pixelAt(baseData,120,39,27).join()&&
      pixelAt(opaqueData,120,70,27).join()===pixelAt(baseData,120,70,27).join();
    const opaqueInside=pixelAt(opaqueData,120,55,27).join()==='34,85,204,255';
    const opaqueMaskedBackground=pixelAt(opaqueData,120,42,21).join()===pixelAt(baseData,120,42,21).join()&&
      pixelAt(opaqueData,120,67,33).join()===pixelAt(baseData,120,67,33).join();
    const opaqueMaskOk=opaqueResult&&opaqueResult.mask&&opaqueMaskImage.naturalWidth===120&&opaqueMaskImage.naturalHeight===80&&
      pixelAt(opaqueMaskData,120,55,27)[3]>250&&pixelAt(opaqueMaskData,120,42,21)[3]===0&&pixelAt(opaqueMaskData,120,10,10)[3]===0&&
      pixelAt(opaqueRenderedData,120,55,27).join()==='34,85,204,255'&&pixelAt(opaqueRenderedData,120,42,21)[3]===0&&
      opaqueResult.naturalWidth===120&&opaqueResult.naturalHeight===80&&opaqueResult.maskFeather===0&&
      opaqueResult.sourceLayerId===opaqueLayer.id&&opaqueResult.name.includes('局部生成')&&opaqueResult.versions.length===1&&
      opaqueResult.versions[0].label==='局部生成'&&state.layers.indexOf(opaqueResult)===state.layers.indexOf(opaqueLayer)-1&&
      state.selectedLayers.has(opaqueResult.id);
    const opaqueLayerUntouched=opaqueLayer.src===opaqueOriginalSrc&&opaqueLayer.versions.length===1&&
      pixelAt(opaqueSourceData,120,55,27).join()==='204,136,68,255'&&
      pixelAt(opaqueSourceData,120,10,10).join()===pixelAt(baseData,120,10,10).join();
    const opaqueOk=opaquePayload.background===undefined&&opaquePayload.output_format===undefined&&
      opaquePayload.imageLength===1&&opaquePayload.aspectRatio==='16:9'&&opaquePayload.width===30&&opaquePayload.height===17&&
      opaquePayload.prompt.includes('局部裁切图')&&opaquePayload.prompt.includes('只修改该框选区域内的目标内容')&&
      opaquePayload.prompt.includes('水平 0%–100%')&&opaquePayload.prompt.includes('垂直 5.9%–94.1%')&&
      opaquePayload.prompt.includes('把框选区域改成蓝色')&&
      opaquePayload.prompt.includes(AIPhotoBatchSubject.proportionLockLocal)&&!opaquePayload.prompt.includes('头身比例')&&
      opaqueOutside&&opaqueInside&&opaqueMaskedBackground&&opaqueImage.naturalWidth===120&&opaqueImage.naturalHeight===80&&
      opaqueMaskOk&&opaqueLayerUntouched;
    await regenerateLayer(splitLayer,splitBox,'把主体颜色改成蓝色',[],['col'],null,'none');
    const splitPayload=payloads.at(-1);
    const splitResult=[...state.selectedLayers].map(id=>flattenLayers().find(layer=>layer.id===id)).find(layer=>layer&&layer.id!==splitLayer.id);
    const splitImage=await loadImage(splitResult.src);
    const splitCanvas=mk(120,80),splitCtx=splitCanvas.getContext('2d');splitCtx.drawImage(splitImage,0,0);
    const splitData=splitCtx.getImageData(0,0,120,80).data;
    const splitSourceImage=await loadImage(splitLayer.src),splitSourceCanvas=mk(120,80),splitSourceCtx=splitSourceCanvas.getContext('2d');
    splitSourceCtx.drawImage(splitSourceImage,0,0);
    const splitSourceData=splitSourceCtx.getImageData(0,0,120,80).data;
    const splitMaskImage=await loadImage(splitResult.mask),splitMaskCanvas=mk(120,80),splitMaskCtx=splitMaskCanvas.getContext('2d');
    splitMaskCtx.drawImage(splitMaskImage,0,0);
    const splitMaskData=splitMaskCtx.getImageData(0,0,120,80).data;
    const splitRendered=await layerCanvas(splitResult),splitRenderedData=splitRendered.getContext('2d').getImageData(0,0,120,80).data;
    const splitMaskOk=splitResult.mask&&splitMaskImage.naturalWidth===120&&splitMaskImage.naturalHeight===80&&
      pixelAt(splitMaskData,120,10,10)[3]===0&&pixelAt(splitMaskData,120,55,40)[3]>250&&
      pixelAt(splitRenderedData,120,10,10)[3]===0&&pixelAt(splitRenderedData,120,55,40).join()==='34,85,204,255'&&
      splitResult.naturalWidth===120&&splitResult.naturalHeight===80&&splitResult.sourceLayerId===splitLayer.id&&
      splitResult.versions.length===1&&splitResult.versions[0].label==='局部生成'&&
      state.layers.indexOf(splitResult)===state.layers.indexOf(splitLayer)-1&&state.selectedLayers.has(splitResult.id);
    const splitOk=splitPayload.background==='transparent'&&splitPayload.output_format==='png'&&
      splitPayload.aspectRatio==='3:4'&&splitPayload.imageLength===1&&splitPayload.width===30&&splitPayload.height===40&&
      splitPayload.prompt.includes('局部裁切图')&&splitPayload.prompt.includes('真实 Alpha')&&
      splitPayload.prompt.includes(AIPhotoBatchSubject.proportionLockLocal)&&!splitPayload.prompt.includes('头身比例')&&
      pixelAt(splitSourceData,120,10,10).join()==='221,51,68,255'&&
      pixelAt(splitSourceData,120,55,40).join()==='204,136,68,255'&&splitLayer.src===splitOriginalSrc&&splitLayer.versions.length===1&&
      pixelAt(splitData,120,10,10).join()==='221,51,68,255'&&
      pixelAt(splitData,120,55,40).join()==='34,85,204,255'&&
      pixelAt(splitData,120,40,20)[3]===0&&splitImage.naturalWidth===120&&splitImage.naturalHeight===80&&
      splitMaskOk;
    return {squarePlan,widePlan,clippedPlan,opaquePayload,splitPayload,opaqueOk,splitOk,
      planOk:squarePlan.width===40&&squarePlan.height===40&&squarePlan.ratioLabel==='1:1'&&
        widePlan.ratioLabel==='16:9'&&grsaiAspectRatio(widePlan.width,widePlan.height)==='16:9'&&
        widePlan.x<=40&&widePlan.y<=20&&widePlan.x+widePlan.width>=70&&widePlan.y+widePlan.height>=35&&
        clippedPlan.ratioLabel&&grsaiAspectRatio(clippedPlan.width,clippedPlan.height)===clippedPlan.ratioLabel};
  }finally{
    generateImageWithTask=originalGenerate;loadConfig=originalConfig;closeModal();
  }
}

async function exerciseMergeSelectedLayers(){
  if(generationWorkspace()!=='edit')await AIPhotoBatchPanel.close();
  await newProject();
  const base=mk(60,40),baseCtx=base.getContext('2d');
  baseCtx.fillStyle='#203040';baseCtx.fillRect(0,0,60,40);
  await handleFiles([new File([await AIPhotoBatchEdit.canvasBlob(base)],'合并测试底图.png',{type:'image/png'})]);
  const sourceLayer=flattenLayers().find(isSourceLayer);
  const sourceSrc=sourceLayer.src;
  const layerA=makeImageLayer('合并A',(function(){
    const c=mk(60,40),ctx=c.getContext('2d');ctx.fillStyle='#0000ff';ctx.fillRect(5,5,20,15);
    return c.toDataURL('image/png')
  })());
  Object.assign(layerA,{naturalWidth:60,naturalHeight:40});
  const maskA=mk(60,40),maskCtx=maskA.getContext('2d');maskCtx.fillStyle='#fff';maskCtx.fillRect(0,0,20,40);
  layerA.mask=maskA.toDataURL('image/png');
  const layerB=makeImageLayer('合并B',(function(){
    const c=mk(60,40),ctx=c.getContext('2d');ctx.fillStyle='#00cc66';ctx.fillRect(15,10,25,15);
    return c.toDataURL('image/png')
  })());
  Object.assign(layerB,{naturalWidth:60,naturalHeight:40,opacity:.5});
  state.layers.unshift(layerB,layerA);
  state.selectedLayers=new Set([layerA.id]);state.mode=null;state.view='result';state.compareOriginal=false;renderAll();
  const oneInvalid=mergeableLayerSelection().ok===false;
  state.selectedLayers=new Set([layerB.id,sourceLayer.id]);
  const gapInvalid=mergeableLayerSelection().ok===false;
  state.selectedLayers=new Set([layerA.id,layerB.id]);syncLayerSelectionUi();
  const valid=mergeableLayerSelection().ok&&!document.querySelector('#mergeLayersBtn').disabled&&
    typeof document.querySelector('#mergeLayersBtn').onclick==='function';
  const beforeCount=state.layers.length,beforeIds=state.layers.map(layer=>layer.id);
  await mergeSelectedLayers();
  const merged=[...state.selectedLayers].map(id=>flattenLayers().find(layer=>layer.id===id)).find(Boolean);
  const mergedImage=await loadImage(merged.src),mergedCanvas=mk(60,40),mergedCtx=mergedCanvas.getContext('2d');
  mergedCtx.drawImage(mergedImage,0,0);
  const data=mergedCtx.getImageData(0,0,60,40).data;
  const pixel=(x,y)=>Array.from(data.slice((y*60+x)*4,(y*60+x)*4+4));
  const blueOnly=pixel(8,8),maskedOut=pixel(21,8),greenOnly=pixel(30,20),overlap=pixel(18,15);
  const pixelsOk=blueOnly.join()==='0,0,255,255'&&maskedOut[3]===0&&
    greenOnly[0]===0&&Math.abs(greenOnly[1]-204)<=3&&Math.abs(greenOnly[2]-102)<=3&&greenOnly[3]>=120&&greenOnly[3]<=140&&
    overlap[0]===0&&overlap[1]>=90&&overlap[1]<=115&&overlap[2]>=165&&overlap[2]<=190&&overlap[3]===255;
  const mergedOk=merged&&merged.name==='合并图层'&&merged.visible&&merged.naturalWidth===60&&merged.naturalHeight===40&&
    merged.x===0&&merged.y===0&&merged.scale===1&&merged.opacity===1&&!merged.mask&&merged.versions.length===1&&
    merged.versions[0].label==='合并选中图层'&&merged.mergedFrom?.length===2&&
    state.layers.length===beforeCount+1&&state.layers.indexOf(merged)===0&&state.selectedLayers.size===1&&state.selectedLayers.has(merged.id)&&
    !layerA.visible&&!layerB.visible&&sourceLayer.visible&&sourceLayer.src===sourceSrc&&sourceLayer.versions.length===1&&
    document.querySelector('#mergeLayersBtn').disabled;
  const mergedId=merged.id;
  undoHistory();
  const undone=flattenLayers(),undoneA=undone.find(layer=>layer.id===layerA.id),undoneB=undone.find(layer=>layer.id===layerB.id);
  const undoOk=state.layers.length===beforeCount&&state.layers.map(layer=>layer.id).join()===beforeIds.join()&&
    undoneA?.visible===true&&undoneB?.visible===true&&!!undoneA?.mask&&!undone.some(layer=>layer.id===mergedId);
  redoHistory();
  const redone=flattenLayers(),redoneA=redone.find(layer=>layer.id===layerA.id),redoneB=redone.find(layer=>layer.id===layerB.id);
  const redoOk=state.layers.length===beforeCount+1&&!!redone.find(layer=>layer.id===mergedId)&&
    redoneA?.visible===false&&redoneB?.visible===false;
  return {oneInvalid,gapInvalid,valid,pixelsOk,mergedOk,undoOk,redoOk,blueOnly,maskedOut,greenOnly,overlap};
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
        platform: 'windows', pythonReady: true, codexDetected: m.codexReady,
        codexProxy:{status:m.proxyReady?'tunnel':'unreachable',source:'system',endpoint:'127.0.0.1:8899'},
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
    // 回归测试不等待真实的 3 分钟补位节拍；调度策略本身由独立用例验证。
    await cdp.evaluate("AIPhotoBatchEdit.configureScheduler({intervalMs:25}); 1");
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
    check(topbar.headerButtons.join(',')==='batchRetouchBtn,editWorkspaceBtn,outfitBtn,settingsBtn'&&topbar.optionButtons.join(',')==='新建,打开,导入,导出,保存'&&topbar.nameCentered&&topbar.footer,
      '顶部第一行仅保留标题/单图编辑/批量修图/批量换装/设置，第二行左侧为新建打开导入导出保存，底部状态栏回到左侧栏底部', topbar);

    // 初始空项目也必须保持原来的整行工具条，避免保存状态掉到下一行。
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:1319,height:894,deviceScaleFactor:1,mobile:false});
    const initialLayout=await cdp.evaluate(`(()=>{
      const rect=selector=>document.querySelector(selector).getBoundingClientRect();
      const bar=rect('.app > .workbench-options'),save=rect('#saveProjectTop'),status=rect('#saveStatus');
      return bar.left===0&&bar.width===innerWidth&&bar.top===50&&bar.height===47.5
        &&save.left<300&&status.left>=save.right&&status.top>=save.top&&status.bottom<=save.bottom
        &&['.sidebar','.main','.right'].every(s=>rect(s).top===bar.bottom);
    })()`);
    check(initialLayout,'1319px 单图空项目工具条横跨整窗，保存状态与按钮同行，三栏在其下方');
    fs.mkdirSync(SCREENSHOT_DIR,{recursive:true});
    const initialShot=await cdp.send('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(path.join(SCREENSHOT_DIR,'layout-edit-empty.png'),Buffer.from(initialShot.data,'base64'));
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});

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
      state.maskBrush=18;state.maskBrushFeather=0;state.maskBrushOpacity=1;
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

    const adjustmentMask = await cdp.evaluate(`(async () => {
      const adjustTypes=[...document.querySelectorAll('[data-adjust]')].map(button=>button.dataset.adjust);
      const reset=async()=>{
        await newProject();
        const base=mk(80,60),ctx=base.getContext('2d');
        ctx.fillStyle='rgb(200,100,50)';ctx.fillRect(0,0,80,60);
        await handleFiles([new File([await new Promise(resolve=>base.toBlob(resolve,'image/png'))],'base.png',{type:'image/png'})]);
        return state.layers.find(layer=>layer.type==='image');
      };
      const sample=async(layer,x,y)=>Array.from((await layerCanvas(layer)).getContext('2d').getImageData(x,y,1,1).data);
      const addMask=async(adjustment)=>{
        const addButton=document.getElementById('editMask');
        const addLabel=addButton&&addButton.textContent;
        addButton.click();
        for(let i=0;i<60&&state.mode!=='mask-paint';i++)await new Promise(resolve=>setTimeout(resolve,20));
        const canvas=adjustment._maskCanvas;
        const created=state.mode==='mask-paint'&&!!adjustment.mask&&adjustment.mask.indexOf('data:image/png')===0&&
          canvas instanceof HTMLCanvasElement&&canvas.getContext('2d').getImageData(5,5,1,1).data[3]===255;
        const editingPanel=!!document.getElementById('maskBrushSize')&&!!document.getElementById('maskBrushOpacity')&&
          !!document.getElementById('maskBrushFeather')&&!document.getElementById('adjMaskFeather')&&
          !!document.getElementById('clearMask')&&!!document.getElementById('finishMask');
        state.maskTool='erase';state.maskBrush=30;state.maskBrushFeather=0;state.maskBrushOpacity=1;
        maskStroke(adjustment,null,null,68,30);
        finishMaskStroke(adjustment);
        document.getElementById('finishMask').click();
        await renderLayerStack();
        const stored=!!adjustment.mask&&!document.getElementById('maskBrushSize')&&!!document.getElementById('removeImageMask')&&
          document.getElementById('editMask').textContent==='编辑蒙版';
        return {addLabel,created,editingPanel,stored};
      };
      const image=await reset();
      const original=await sample(image,10,30);
      addAdjustment('adjust');
      const adjust=state.layers.find(layer=>layer.type==='adjustment');
      adjust.params.brightness=50;renderAll();
      const overall=await addMask(adjust);
      const adjustLeft=await sample(image,10,30),adjustRight=await sample(image,70,30);
      adjust.params.feather=6;renderAll();
      const featherMask=await maskCanvasFor(adjust,80,60);
      const featherRow=Array.from(featherMask.getContext('2d').getImageData(0,30,80,1).data).filter((value,index)=>index%4===3);
      const feathered=featherRow.some(alpha=>alpha>0&&alpha<255);
      const featherPixels=featherMask.getContext('2d').getImageData(0,0,80,60).data;
      const alphaAt=(x,y)=>featherPixels[(y*80+x)*4+3];
      const featherEdges=[alphaAt(0,30),alphaAt(79,2),alphaAt(40,0),alphaAt(40,59),alphaAt(0,0),alphaAt(79,59)];
      adjust.params.feather=0;renderAll();
      document.getElementById('removeImageMask').click();
      await renderLayerStack();
      const removed=await sample(image,10,30),removedApplied=!adjust.mask&&document.getElementById('editMask').textContent==='添加蒙版';

      const curveImage=await reset();
      const curveOriginal=await sample(curveImage,10,30);
      addAdjustment('curves');
      const curve=state.layers.find(layer=>layer.type==='adjustment');
      curve.params.curvePoints=[[0,0],[0.5,0.25],[1,0.5]];renderAll();
      const curveUi=await addMask(curve);
      const curveLeft=await sample(curveImage,10,30),curveRight=await sample(curveImage,70,30);

      const filterImage=await reset();
      const filterOriginal=await sample(filterImage,10,30);
      addAdjustment('filter');
      const filter=state.layers.find(layer=>layer.type==='adjustment');
      applyFilterPreset(filter,1);renderAll();
      const filterUi=await addMask(filter);
      const filterLeft=await sample(filterImage,10,30),filterRight=await sample(filterImage,70,30);

      const psdImage=await reset();
      addAdjustment('adjust');
      const psdAdjust=state.layers.find(layer=>layer.type==='adjustment');
      psdAdjust.params.brightness=50;renderAll();
      await addMask(psdAdjust);
      psdAdjust.params.feather=6;renderAll();
      window.__mock.saveResult='/mock/exports/masked-adjust.psd';
      await exportPsd();
      for(let i=0;i<60&&!window.__mock.files.has('/mock/exports/masked-adjust.psd');i++)await new Promise(resolve=>setTimeout(resolve,40));
      const psdFile=window.__mock.files.get('/mock/exports/masked-adjust.psd');
      let psdSummary=null;
      if(psdFile){
        const psd=agPsd.readPsd(psdFile.bytes,{useImageData:true});
        const adjustmentLayers=(psd.children||[]).filter(layer=>layer.adjustment);
        const layer=adjustmentLayers.find(item=>item.name==='调节')||adjustmentLayers[0];
        const mask=layer&&layer.mask;
        const readPixel=(imageData,x,y)=>{const w=imageData.width,data=imageData.data,offset=(y*w+x)*4;return Array.from(data.slice(offset,offset+4))};
        psdSummary={
          adjustmentCount:adjustmentLayers.length,
          adjustmentType:layer&&layer.adjustment&&layer.adjustment.type,
          hasMask:!!mask,
          maskFeather:mask&&mask.userMaskFeather,
          maskLeft:mask&&mask.imageData?readPixel(mask.imageData,10,30):null,
          maskRight:mask&&mask.imageData?readPixel(mask.imageData,70,30):null,
          compositeLeft:psd.imageData?readPixel(psd.imageData,10,30):null,
          compositeRight:psd.imageData?readPixel(psd.imageData,70,30):null
        };
      }
      const savedMask=psdAdjust.mask,featherBeforeSave=psdAdjust.params.feather;
      const folder=(await saveProject(true))&&projectSession.folder.path;
      await newProject();
      await openProjectDirectory(window.AIPhotoDesktop.dirHandle(folder));
      const reopenedImage=state.layers.find(layer=>layer.type==='image');
      const reopenedAdjust=state.layers.find(layer=>layer.type==='adjustment');
      const reopened={mask:reopenedAdjust&&reopenedAdjust.mask===savedMask,feather:reopenedAdjust&&reopenedAdjust.params&&reopenedAdjust.params.feather,
        left:await sample(reopenedImage,10,30),right:await sample(reopenedImage,70,30)};
      await newProject();
      await handleFiles([new File([await new Promise(resolve=>{const c=mk(80,60),x=c.getContext('2d');x.fillStyle='rgb(200,100,50)';x.fillRect(0,0,80,60);c.toBlob(resolve,'image/png')})],'base.png',{type:'image/png'})]);
      addAdjustment('curves');
      const psdCurve=flattenLayers().find(layer=>state.selectedLayers.has(layer.id));
      psdCurve.params.curvePoints=[[0,0],[0.5,0.25],[1,0.5]];renderAll();
      await addMask(psdCurve);
      addAdjustment('filter');
      const psdFilter=flattenLayers().find(layer=>state.selectedLayers.has(layer.id));
      applyFilterPreset(psdFilter,2);
      await addMask(psdFilter);
      window.__mock.saveResult='/mock/exports/masked-curve-filter.psd';
      await exportPsd();
      for(let i=0;i<60&&!window.__mock.files.has('/mock/exports/masked-curve-filter.psd');i++)await new Promise(resolve=>setTimeout(resolve,40));
      const comboFile=window.__mock.files.get('/mock/exports/masked-curve-filter.psd');
      let comboSummary=null;
      if(comboFile){
        const psd=agPsd.readPsd(comboFile.bytes,{useImageData:true,skipCompositeImageData:true});
        const adjustments=(psd.children||[]).filter(layer=>layer.adjustment);
        comboSummary={
          names:adjustments.map(layer=>layer.name),
          types:adjustments.map(layer=>layer.adjustment.type),
          masks:adjustments.map(layer=>!!layer.mask),
          maskCoverage:adjustments.map(layer=>{
            const mask=layer.mask&&layer.mask.imageData;
            if(!mask)return null;
            const at=(x,y)=>mask.data[(y*mask.width+x)*4];
            return [at(10,30),at(70,30)];
          })
        };
      }
      const legacyImage=await reset();
      state.layers.unshift({id:'legacy-local',name:'局部调整',type:'adjustment',adjustment:'local',visible:true,opacity:1,clip:false,clipTarget:null,params:{brightness:50,contrast:100,saturation:100,hue:0,maskOpacity:1,feather:0}});
      const legacy=state.layers[0];state.selectedLayers=new Set([legacy.id]);renderAll();
      const legacyLabel=document.getElementById('editMask').textContent;
      document.getElementById('editMask').click();
      for(let i=0;i<60&&state.mode!=='mask-paint';i++)await new Promise(resolve=>setTimeout(resolve,20));
      const legacyEmpty=legacy._maskCanvas instanceof HTMLCanvasElement&&legacy._maskCanvas.getContext('2d').getImageData(5,5,1,1).data[3]===0&&state.maskTool==='paint';
      state.maskBrush=40;state.maskBrushFeather=0;state.maskBrushOpacity=1;maskStroke(legacy,null,null,20,30);finishMaskStroke(legacy);
      document.getElementById('finishMask').click();await renderLayerStack();
      const legacyLeft=await sample(legacyImage,10,30),legacyRight=await sample(legacyImage,70,30);
      await saveProject(true);
      return {adjustTypes,original,overall,adjustLeft,adjustRight,feathered,featherEdges,removed,removedApplied,
        curveOriginal,curveUi,curveLeft,curveRight,
        filterOriginal,filterUi,filterLeft,filterRight,psdSummary,reopened,comboSummary,
        legacyLabel,legacyEmpty,legacyLeft,legacyRight};
    })()`);
    check(adjustmentMask.adjustTypes.join(',')==='adjust,curves,filter',
      '底部调整工具只保留调节、曲线、滤镜，移除局部工具', adjustmentMask.adjustTypes);
    check(adjustmentMask.overall.addLabel==='添加蒙版'&&adjustmentMask.overall.created&&adjustmentMask.overall.editingPanel&&adjustmentMask.overall.stored,
      '调节图层可以添加图层蒙版并进入蒙版编辑', adjustmentMask.overall);
    check(adjustmentMask.adjustLeft[0]<130&&adjustmentMask.adjustLeft[0]>70&&adjustmentMask.adjustRight[0]>=195&&adjustmentMask.adjustRight[2]<=55,
      '调节图层蒙版擦除区域隐藏调整，其余区域保留调整效果', {left:adjustmentMask.adjustLeft,right:adjustmentMask.adjustRight,original:adjustmentMask.original});
    check(adjustmentMask.feathered,'调整图层蒙版羽化产生渐变过渡', adjustmentMask.feathered);
    check(Array.isArray(adjustmentMask.featherEdges)&&adjustmentMask.featherEdges.every(alpha=>alpha>=250),
      '整张蒙版羽化时画布四边保持原有覆盖，不被一起羽化', adjustmentMask.featherEdges);
    check(adjustmentMask.removed[0]<130&&adjustmentMask.removedApplied,
      '移除调整图层蒙版后恢复全局调整', {removed:adjustmentMask.removed,applied:adjustmentMask.removedApplied});
    check(adjustmentMask.curveUi.created&&adjustmentMask.curveUi.stored&&adjustmentMask.curveLeft[0]<adjustmentMask.curveOriginal[0]-40&&adjustmentMask.curveRight[0]===adjustmentMask.curveOriginal[0],
      '曲线图层支持图层蒙版，擦除区域保留原图', {ui:adjustmentMask.curveUi,left:adjustmentMask.curveLeft,right:adjustmentMask.curveRight,original:adjustmentMask.curveOriginal});
    check(adjustmentMask.filterUi.created&&adjustmentMask.filterUi.stored&&Math.abs(adjustmentMask.filterLeft[0]-adjustmentMask.filterLeft[2])<=2&&adjustmentMask.filterRight[0]===adjustmentMask.filterOriginal[0],
      '滤镜图层支持图层蒙版，擦除区域保留原色', {ui:adjustmentMask.filterUi,left:adjustmentMask.filterLeft,right:adjustmentMask.filterRight,original:adjustmentMask.filterOriginal});
    check(adjustmentMask.psdSummary&&adjustmentMask.psdSummary.adjustmentCount>=1&&adjustmentMask.psdSummary.hasMask&&
      adjustmentMask.psdSummary.maskFeather===6&&adjustmentMask.psdSummary.maskLeft&&adjustmentMask.psdSummary.maskLeft[0]>200&&
      adjustmentMask.psdSummary.maskRight&&adjustmentMask.psdSummary.maskRight[0]<10&&
      adjustmentMask.psdSummary.compositeLeft&&adjustmentMask.psdSummary.compositeLeft[0]<130&&
      adjustmentMask.psdSummary.compositeRight&&adjustmentMask.psdSummary.compositeRight[0]>=195,
      'PSD 导出保留带蒙版与羽化的调整图层，合成图遵循蒙版范围', adjustmentMask.psdSummary);
    check(adjustmentMask.reopened.mask&&adjustmentMask.reopened.feather===6&&adjustmentMask.reopened.left[0]<130&&adjustmentMask.reopened.right[0]>=195,
      '调整图层蒙版与羽化随工程保存并在重开后恢复', adjustmentMask.reopened);
    check(adjustmentMask.comboSummary&&adjustmentMask.comboSummary.types.includes('curves')&&adjustmentMask.comboSummary.types.includes('channel mixer')&&
      adjustmentMask.comboSummary.masks.length>=4&&adjustmentMask.comboSummary.masks.every(Boolean)&&
      adjustmentMask.comboSummary.maskCoverage.every(pair=>pair&&pair[0]>200&&pair[1]<10),
      '曲线与滤镜（多子调整）图层蒙版均可导出为 PSD 蒙版', adjustmentMask.comboSummary);
    check(adjustmentMask.legacyLabel==='创建选区'&&adjustmentMask.legacyEmpty&&
      adjustmentMask.legacyLeft[0]<130&&adjustmentMask.legacyRight[0]>=195,
      '旧工程局部调整图层继续兼容透明选区蒙版', {label:adjustmentMask.legacyLabel,empty:adjustmentMask.legacyEmpty,left:adjustmentMask.legacyLeft,right:adjustmentMask.legacyRight});

    const brushMask = await cdp.evaluate(`(async () => {
      await newProject();
      const base=mk(120,80),ctx=base.getContext('2d');
      ctx.fillStyle='rgb(200,100,50)';ctx.fillRect(0,0,120,80);
      await handleFiles([new File([await new Promise(r=>base.toBlob(r,'image/png'))],'brush-base.png',{type:'image/png'})]);
      addAdjustment('adjust');
      const adjust=state.layers.find(l=>l.type==='adjustment');
      adjust.params.brightness=50;renderAll();
      document.getElementById('editMask').click();
      for(let i=0;i<60&&state.mode!=='mask-paint';i++)await new Promise(r=>setTimeout(r,20));
      const maskPx=(x,y)=>Array.from(adjust._maskCanvas.getContext('2d').getImageData(x,y,1,1).data);
      const controls=!!document.getElementById('maskBrushSize')&&!!document.getElementById('maskBrushOpacity')&&
        !!document.getElementById('maskBrushFeather')&&!document.getElementById('adjMaskFeather');
      const sizeInput=document.getElementById('maskBrushSize');
      sizeInput.value='40';sizeInput.dispatchEvent(new Event('input',{bubbles:true}));
      const opInput=document.getElementById('maskBrushOpacity');
      opInput.value='50';opInput.dispatchEvent(new Event('input',{bubbles:true}));
      const feInput=document.getElementById('maskBrushFeather');
      feInput.value='0';feInput.dispatchEvent(new Event('input',{bubbles:true}));
      const sliderState={size:state.maskBrush,opacity:state.maskBrushOpacity,feather:state.maskBrushFeather,
        label:sizeInput.previousElementSibling.lastElementChild.textContent,sizeMax:sizeInput.max,featherMax:feInput.max};
      updateBrushCursor({x:0.5,y:0.5});
      const cursor=document.getElementById('brushCursor'),stageScale=$('#stage').clientWidth/state.width;
      const expected=Math.max(6,state.maskBrush*stageScale),cursorSize=parseFloat(cursor.style.width);
      const cursorShown=getComputedStyle(cursor).display==='block'&&Math.abs(cursorSize-expected)<0.6&&
        Math.abs(parseFloat(cursor.style.left)-50)<0.01&&$('#stage').style.cursor==='none';
      state.maskBrush=40;state.maskBrushOpacity=0.5;state.maskBrushFeather=12;
      updateBrushCursor({x:0.5,y:0.5});
      const inner=cursor.firstElementChild,innerInset=parseFloat(inner.style.inset);
      const innerShown=getComputedStyle(inner).display==='block'&&Math.abs(innerInset-12*stageScale)<0.6;
      // 同一笔内多次移动只合成一次，透明度不随移动次数叠加
      state.maskTool='erase';state.maskBrush=40;state.maskBrushOpacity=0.5;state.maskBrushFeather=0;
      const versionAtStart=adjust._maskVersion,dataAtStart=adjust.mask;
      maskStroke(adjust,null,null,40,40);
      maskStroke(adjust,40,40,60,40);
      maskStroke(adjust,60,40,40,40);
      const batched=adjust.mask===dataAtStart&&adjust._maskVersion===versionAtStart;
      finishMaskStroke(adjust);
      const flushedOnce=adjust._maskVersion===versionAtStart+1&&adjust.mask!==dataAtStart;
      const firstCenter=maskPx(40,40),firstMid=maskPx(50,40),firstEdge=maskPx(85,40);
      const singleOpacity=Math.abs(firstCenter[3]-128)<=6&&Math.abs(firstMid[3]-128)<=6&&firstEdge[3]===255;
      // 第二笔再次以 50% 擦除，累积为 25%
      maskStroke(adjust,null,null,40,40);
      finishMaskStroke(adjust);
      const secondCenter=maskPx(40,40),secondOpacity=Math.abs(secondCenter[3]-64)<=8;
      // 羽化写入蒙版本身，成为软边笔刷而不是整张蒙版模糊
      state.maskTool='erase';state.maskBrush=40;state.maskBrushOpacity=1;state.maskBrushFeather=12;
      maskStroke(adjust,null,null,90,40);
      finishMaskStroke(adjust);
      const core=maskPx(90,40),ramp=maskPx(104,40),outer=maskPx(112,40),far=maskPx(118,40);
      const featherBaked=core[3]<20&&ramp[3]>30&&ramp[3]<225&&outer[3]>245&&far[3]===255&&
        Number(adjust.params?.feather||0)===0;
      // 羽化为 0 时保持硬边
      state.maskBrush=8;state.maskBrushFeather=0;
      maskStroke(adjust,null,null,30,70);
      finishMaskStroke(adjust);
      const hardIn=maskPx(30,70),hardOut=maskPx(37,70);
      const hardEdge=hardIn[3]<15&&hardOut[3]>=250;
      // 羽化笔刷贴近画布边缘时，边缘不应因模糊采样画布外透明而变淡
      document.getElementById('clearMask').click();
      state.maskTool='paint';state.maskBrush=80;state.maskBrushOpacity=1;state.maskBrushFeather=30;
      maskStroke(adjust,null,null,8,40);
      finishMaskStroke(adjust);
      const edgePainted=maskPx(0,40)[3],edgeFar=maskPx(119,0)[3];
      const historyLabel=historyUndo.at(-1)?.label||'',historyLabels=historyUndo.slice(-6).map(entry=>entry.label);
      document.getElementById('finishMask').click();
      await saveProject(true);
      return {controls,sliderState,cursorShown,cursorSize,expected,innerShown,innerInset,batched,flushedOnce,
        singleOpacity,firstCenter,firstMid,firstEdge,secondOpacity,secondCenter,
        featherBaked,core,ramp,outer,far,hardEdge,hardIn,hardOut,edgePainted,edgeFar,historyLabel,historyLabels};
    })()`);
    check(brushMask.controls&&brushMask.sliderState.size===40&&brushMask.sliderState.opacity===0.5&&
      brushMask.sliderState.feather===0&&brushMask.sliderState.label==='40'&&
      brushMask.sliderState.sizeMax==='500'&&brushMask.sliderState.featherMax==='500',
      '蒙版编辑面板使用每笔笔刷设置（大小、不透明度、羽化），不再控制整张蒙版羽化', brushMask.sliderState);
    check(brushMask.cursorShown&&brushMask.innerShown,
      '进入蒙版绘制时画布显示笔刷大小与羽化核心预览', {shown:brushMask.cursorShown,inner:brushMask.innerShown,size:brushMask.cursorSize,expected:brushMask.expected,inset:brushMask.innerInset});
    check(brushMask.batched&&brushMask.flushedOnce&&brushMask.singleOpacity&&brushMask.secondOpacity,
      '同一笔多次移动批量合成且透明度按笔生效，新一笔继续叠加', brushMask);
    check(brushMask.featherBaked&&brushMask.hardEdge,
      '笔刷羽化直接写入蒙版软边，羽化为 0 时保持硬边', brushMask);
    check(brushMask.edgePainted>=245&&brushMask.edgeFar<1,
      '羽化笔刷贴边绘制时画布边缘不被羽化', {edge:brushMask.edgePainted,far:brushMask.edgeFar});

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
    const masks=await cdp.evaluate('('+exerciseSubjectMasks.toString()+')()');
    check(masks.outward&&masks.sealed&&masks.shadow&&masks.badAlpha,
      '蒙版核心不减弱、近邻封闭远处分离、向外衰减，半透明投影补偿并拒绝伪透明底',masks);
    check(masks.softness&&masks.coverSoft,
      '自动蒙版羽化从轮廓即柔和衰减且默认半径加宽',masks);
    check(masks.badBackground&&masks.badPosition,'拒绝未移除主体的原样背景和明显错位的主体结果',masks);
    check(masks.compact&&masks.reusable&&masks.distinct&&masks.global&&masks.localMerged,
      '精简分析按主体共用轮廓，复用定位、隔离多人，全图调色跳过定位',masks);
    check(masks.rulesApplied,'审美规则独立保留动机、定位、手法、幅度、效果和保护项，明确禁止复制构图与姿态',masks);
    check(masks.proportionOk,'比例锁置于换装需求与用户规则之前并去除重复旧句',masks);
    const aspect=await cdp.evaluate('('+exerciseAspectRegistration.toString()+')()');
    check(aspect.aligned&&aspect.alignedNoBox&&aspect.width===240&&aspect.height===320,
      '生成画幅与原图不符时，按原主体内容缩放定位回原画布（有/无定位框），而不是直接拉伸',aspect);
    check(aspect.rejected&&aspect.rejectedCandidate,
      '画幅配准无可靠匹配时仍拒绝并保留候选',aspect);
    check(aspect.ratios.join(',')==='3:4,3:4,4:3,'&&aspect.sent==='3:4'&&aspect.explicit==='4:3'&&aspect.tier==='4K',
      'Grsai 生图按原图显式携带 3:4 等画幅参数，已有显式画幅与主动指定的 4K 档位不被覆盖',aspect);
    const schedule = await cdp.evaluate('('+exerciseBatchScheduler.toString()+')()');
    check(schedule.initial==='t1,t2'&&schedule.afterTick1==='t1,t2,t3'&&schedule.afterTick2==='t1,t2,t3,t4'&&
      schedule.capped==='t1,t2,t3,t4'&&schedule.waitingBefore===3&&schedule.priorityBlocked&&
      schedule.priorityFirst&&schedule.immediateRefill&&schedule.idle&&
      schedule.defaults&&schedule.savedInterval&&schedule.statusText.includes('进行中')&&schedule.statusText.includes('下个扩容'),
      '批量调度初始 2 个、每 1 分钟增 1 个至上限 4 个，空位立即补启，插队优先且受 4 个限额约束，设置页参数生效',
      schedule);
    const batch = await cdp.evaluate('('+exerciseBatchRetouch.toString()+')('+JSON.stringify(jpegMetadataFixture().toString('base64'))+')');
    check(batch.staged && batch.learnAttachments>=2 && batch.initial.join(',')==='uncertain,uncertain,ready' && batch.stillUncertain && batch.blocked,
      '批量分析分阶段执行（先样图对比、再逐张单图定位），重复纠正先于生图', { staged: batch.staged, analysisLog: batch.analysisLog });
    check(batch.beforeResume.join(',')==='error,skipped,done' && batch.partialLayers===2 &&
      batch.final.join(',')==='done,skipped,done' && batch.firstGroupCalls===2 && batch.otherGenerated===1 && batch.resumed,
      '失败后打开批次续跑，保留已完成调色图层并续查保存的生图任务，跳过图不生图', batch);
    check(batch.merged&&batch.directOrder,'同一主体多点合并为一次完整底图生成，只保存一个结果图层，不再分离主体或补全背景',batch);
    check(batch.adaptive,'直接生图时超出定位边界的连续修改保留，远处无关修改不回贴');
    check(batch.references,'新提交的完整底图生成按序附上修前、修后样张，续查不重传',{references:batch.references});
    check(batch.importedOnly,'仅导入 Skill 时按规则执行，不带入上一批次的样张');
    check(batch.outside && batch.inside[0]>185 && batch.metadata && batch.files===2 && batch.reviewJpeg && batch.width===80 && batch.height===120,
      '生成阶段发送完整底图，差异蒙版回贴实际变化，输出原图尺寸、原图 EXIF 与 JPG 成片', batch);
    check(batch.fullImageSent && batch.semantic && batch.envelopeRelaxed,
      'Skill 记录语义部位、动机与相对幅度，样图规则可接受覆盖整图的语义包络', { fullImageSent: batch.fullImageSent, semantic: batch.semantic, envelopeRelaxed: batch.envelopeRelaxed });
    check(batch.versions===2 && batch.undo===2 && batch.historicalTask==='saved-provider-task' && batch.nestedSave && batch.savedRules===2 &&
      batch.directMask,
      '新生成成片位于底图之上并带完整画布羽化蒙版：蒙版核心只显示新内容盖住底图旧内容，边缘渐变，蒙版由本地生成，工程可重开保存', batch);
    check(batch.adjusted, '打开批次工程后可从处理前裁片重调颜色并新增版本', batch);
    check(/^[\w-]+$/.test(batch.originalId) && batch.legacyRepair, '含中文和空格的待修文件名生成合法图层 id，旧版检查点图层 id 自动修复', { originalId: batch.originalId, legacyRepair: batch.legacyRepair });
    check(batch.draft&&batch.versioned,'重新分析先生成草稿，单张重修创建独立工程和成片，重开批次保留旧版及其他图片',batch);
    check(batch.historyRollback,'批量修图重新生成后保留历史版本，可回退到旧成片（复制旧工程与成片为新的当前版本，不调用生图）',batch);
    const review=await cdp.evaluate('('+exerciseBatchReview.toString()+')('+JSON.stringify(batch.folder)+')');
    check(review.linked&&review.separate&&review.relinked,'样图两侧滚轮缩放共用指针锚点，解除同步可独立缩放，重新同步后对齐',review);
    check(review.stacked&&review.switched&&review.backToSample&&review.splitAgain&&review.stackRestored,
      '样图叠加对比可原位切换，返回并排保留双栏位置，退出成片审查恢复样图对比',review);
    check(review.initial&&review.aligned&&review.restored,'批量审查在同一画布切换原图与成片，保留缩放和拖动位置',review);
    check(review.navigation&&review.closed,'审查按成片翻页及缩略图切换，退出后保留样图视图，旧请求不覆盖',review);
    check(review.history&&review.historyUi&&review.inspect&&review.analysis&&review.revised&&review.retained,
      '三步检查修正及历史切换、旧版本回退按钮，规则变更保留旧图和跳过状态',review);
    check(review.single&&review.safeFailure&&review.restarted,
      '单图纠正使用新规则，重修失败保留旧成片和独立工程，重新定位跳过已跳过项',review);
    check(review.legacyResume,'旧版拆分/区域任务 ID 不复用，待完成图片直接以完整底图重新生成并保留历史版本',review);
    const outfit=await cdp.evaluate('('+exerciseOutfit.toString()+')()');
    check(review.reviewPair,'成片审查并排联动、叠合切换和独立视图位置恢复');
    check(outfit.linked&&outfit.subjectPair&&outfit.stack,'换装参考独立缩放、底图与审查图联动和叠合切换，不提供主体/背景拆分视图',outfit);
    check(outfit.saved&&outfit.tree,'换装按对象保留视图、Esc 还原并排、目录折叠和审查图加载',outfit);
    check(outfit.groupLabel&&outfit.groupAnalyze,'空白 TXT 按文件名标注 A 全组，仅图片传入分析，忽略 B 和说明文件',outfit);
    check(outfit.groupInput&&outfit.groupReload,'整组标注支持单图修改与清空恢复，改名或删除后重新识别',outfit);
    check(outfit.scan&&outfit.ui,'换装目录拖入、手动标注门禁和跨工作区保留',outfit);
    check(outfit.group&&outfit.single,'单图双向遮挡合并、单向隔离及背景参考顺序保持不变，结果层可正常重新生成',outfit);
    check(outfit.scope,'未声明范围默认整套替换（含包袋鞋履配饰），明确单品/整套/保留项按用户声明解析',outfit);
    check(outfit.pause&&outfit.order,'换装直接以完整底图和参考图一次生成，不再提交拆分或补全背景步骤，暂停后不处理下一项目',outfit);
    check(outfit.shadow&&outfit.stale,'框外投影不缩放、剩余层不重复投影、旧窗口不能覆盖新清单',outfit);
    check(outfit.review&&outfit.files&&outfit.version,'换装直接生成后只保存原图和带蒙版的换装结果层，回读工程、JPG 和重做版本',outfit);
    check(outfit.reviewGate&&outfit.autoOutput&&outfit.save&&outfit.staleSplit&&outfit.migrate&&outfit.buttons&&outfit.restore,
      '换装跑完自动输出 AI-底图名.jpg 到 C 并标记已完成（无需手动通过审查），旧拆分检查点按直接生成重做，旧 C 工程自动迁移并自动补输出，刷新后可恢复上次工程',outfit);
    check(outfit.repairedOutput&&outfit.protectedOutput,'重新载入时恢复与审查图一致的旧版文本 JPG，保留不一致的文件并退回待审查',outfit);
    check(outfit.editReview&&outfit.approvedUI,'单图修改保存时自动另存一份新版本 C 成片，不覆盖旧 C 文件，批量任务保持已完成',outfit);
    check(outfit.skipApproved,'换装追加新底图后批量运行仅生成新增图片，已完成成片及历史保留',outfit);
    check(outfit.mixedFace&&outfit.faceRules,'换装按人脸参考匹配身份，底图控制光影和肤质，审查正确区分人脸与穿搭参考',outfit);
    check(outfit.historyRollback,'换装重新生成保留历史版本，界面可查看旧成片并回退；回退复制旧工程与成片为新的当前版本并另存 C，不调用生图',outfit);
    check(outfit.noRestore,'恢复阴影入口与控制器已移除，不再生成或修改地面阴影图层',outfit);
    const sizeAndRegroup=await cdp.evaluate('('+exerciseOutfitSizeAndRegroup.toString()+')()');
    check(sizeAndRegroup.helperOk&&sizeAndRegroup.sizeUi&&sizeAndRegroup.stored1k&&sizeAndRegroup.toggleOff&&
      sizeAndRegroup.firstOk&&sizeAndRegroup.regroupOk,
      '批量换装主动选择并记住 1K/2K/4K 档位，再次点击可取消；请求档位与审查图/工程/C 输出像素同步生效；批量重新生成该组保留历史并另存新版本',
      sizeAndRegroup);
    check(sizeAndRegroup.redrawOk,
      '批量换装选择档位后可填写整图重绘提示词，按提示词整图重绘该组并保留档位像素输出',sizeAndRegroup);
    check(sizeAndRegroup.toggledOff2&&sizeAndRegroup.pasteBackOk,
      '批量换装取消生成档位后默认回贴原图：不弹档位选择窗，保持原图尺寸输出且隐藏整图重绘提示词',sizeAndRegroup);
    check(sizeAndRegroup.nativeOk&&sizeAndRegroup.firstOk&&sizeAndRegroup.redrawOk,
      '批量换装整图生成保留模型原始高分辨率成片并附带高清重建提示词，输出不再经“缩回底图再放大”的模糊链路',sizeAndRegroup);
    check(sizeAndRegroup.noMask1k&&sizeAndRegroup.noMask2k&&sizeAndRegroup.noMaskRedraw&&
      sizeAndRegroup.pasteMaskOk&&sizeAndRegroup.diffCalls===2,
      '整图生成不计算差异蒙版，结果层无 mask 且标记为整图版本；回贴原图仍生成差异蒙版',sizeAndRegroup);
    for(const width of [1440,1319,1024,860,740,390]){
      await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:894,deviceScaleFactor:1,mobile:false});
      const frames=await cdp.evaluate(`(async()=>{
        const rect=e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height].map(Math.round)};
        const results=[];
        for(const mode of ['edit','batch','outfit']){
          if(mode==='edit')await AIPhotoBatchPanel.close();
          if(mode==='batch')await AIPhotoBatchPanel.open();
          if(mode==='outfit')await AIPhotoOutfitPanel.open();
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          const edit=mode==='edit',root=edit?$('#app'):$('#'+mode+'Workspace');
          const status=root.querySelector(edit?'.main .canvas-status':'.batch-pane .canvas-status');
          const mid=root.querySelector(edit?'.main':'.batch-compare');
          const left=root.querySelector(edit?'.sidebar':'.batch-pending'),right=root.querySelector(edit?'.right':'.batch-tasks');
          const options=root.querySelector('.workbench-options'),bar=rect(options);
          const tops=[left,mid,right].map(el=>rect(el)[1]);
          const buttons=[...options.querySelectorAll('button,.save-status,.document-name')].filter(el=>el.offsetWidth);
          const singleRow=buttons.every(el=>Math.abs(el.getBoundingClientRect().top+el.offsetHeight/2-bar[1]-bar[3]/2)<2);
          const shared=left.contains($('#appFooter'))&&root.querySelector(edit?'.main':'.batch-compare').contains($('#generationStatus'));
          const bottoms=[status,$('#appFooter')].map(el=>rect(el)[1]);
          const overflow=[...root.querySelectorAll(edit?'.workbench-options,.main .canvas-status,.sidebar .side-footer':'.workbench-options,.batch-col-head,.batch-pane-head,.batch-pane-status,.workspace-task-actions,.side-footer')]
            .filter(el=>el.offsetWidth&&el.scrollWidth-el.clientWidth>2).map(el=>el.className+':'+(el.scrollWidth-el.clientWidth));
          results.push({mode,shared,bottoms,cols:[rect(left)[2],rect(mid)[2],rect(right)[2]],bar,tops,singleRow,foot:rect(status)[1],overflow,
            page:document.documentElement.scrollWidth>innerWidth+2});
        }
        return results;
      })()`);
      if(width===1319){
        fs.mkdirSync(SCREENSHOT_DIR,{recursive:true});
        for(const [mode,id] of Object.entries({edit:'editWorkspaceBtn',batch:'batchRetouchBtn',outfit:'outfitBtn'})){
          await cdp.evaluate(`document.getElementById('${id}').click()`);
          await cdp.waitFor(`document.querySelector('#app').dataset.workspace==='${mode}'`);
          const shot=await cdp.send('Page.captureScreenshot',{format:'png'});
          fs.writeFileSync(path.join(SCREENSHOT_DIR,'layout-'+mode+'.png'),Buffer.from(shot.data,'base64'));
        }
      }
      const aligned=width<=825||frames.every(f=>f.cols.join()===frames[0].cols.join()&&f.foot===frames[0].foot
        &&f.bar.join()===[0,50,width,48].join()&&f.tops.every(y=>y===98)&&f.singleRow);
      const ok=aligned&&!frames.some(f=>f.overflow.length||f.page||!f.shared||(width>=1024&&new Set(f.bottoms).size>1));
      check(ok,width+'px 工作区通栏、三栏与状态栏布局，控件无横向溢出',ok?undefined:frames);
    }
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await cdp.waitFor("Array.from(document.querySelectorAll('#outfitWorkspace .batch-pane-view img')).filter(i=>i.naturalWidth>0).length===2");
    fs.mkdirSync(SCREENSHOT_DIR,{recursive:true});
    const outfitShot=await cdp.send('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(path.join(SCREENSHOT_DIR,'desktop-outfit.png'),Buffer.from(outfitShot.data,'base64'));
    await cdp.evaluate('AIPhotoBatchPanel.close()');
    const transport=await cdp.evaluate('('+exerciseGenerationResume.toString()+')()');
    check(transport.ordered,'Banana 请求体按待修主体、修前、修后排列三张图');
    check(transport.posts===1&&transport.polls===2&&transport.uploadedRatio==='4:3'&&transport.transient&&
      transport.taskId==='mock-task'&&transport.resultCount===1,'异步生图适配器在连接失败后继续查询同一任务',transport);
    const pending=await cdp.evaluate('('+exerciseGenerationPending.toString()+')()');
    check(pending.configured&&pending.timedOut&&pending.resumedSame&&pending.badge==='结果待确认',
      '异步生图等待延长到 15 分钟，超时保留任务 ID 并标为结果待确认，可沿原任务继续查询',pending);
    const pendingStatus=await cdp.evaluate('('+exerciseOutfitPendingStatus.toString()+')()');
    check(pendingStatus.persisted&&pendingStatus.normalized&&pendingStatus.ui&&pendingStatus.resumed&&pendingStatus.stillSaved,
      '换装任务轮询超时保留任务 ID 并显示结果待确认，旧超时记录迁移后可恢复',pendingStatus);
    const background=await cdp.evaluate('('+exerciseBackgroundGeneration.toString()+')()');
    check(background.submittedOnce&&background.backgroundUsed&&background.resumedSame,
      '本机后台生图先保存任务 ID 再提交，页面只查本机服务，续查沿用同一后台任务',background);
    const parallel=await cdp.evaluate('('+exerciseOutfitParallel.toString()+')()');
    check(parallel.recoveredBefore&&parallel.reviewedBefore&&parallel.activeDuring&&parallel.retryDone&&
      parallel.recovered&&parallel.approved&&parallel.synced&&parallel.persisted&&parallel.editedSaved&&parallel.once,
      '生图等待期间可并行重试失败图、恢复待确认任务，自动输出到 C 及单图保存另存新版本回写清单，后台任务不重复且不覆盖 revision',parallel);
    const busyUi=await cdp.evaluate('('+exerciseOutfitBusyUi.toString()+')()');
    check(busyUi.initialLabel==='仅生成此图'&&busyUi.started&&busyUi.activeButtonDisabled&&busyUi.busyRegroupOpens&&
      busyUi.busySizeBlocked&&busyUi.reviewLabel==='已完成'&&busyUi.reviewEnabled&&busyUi.approved&&
      busyUi.stillBusyAfterApprove&&busyUi.retryEnabled&&busyUi.recoverEnabled,
      '生图进行中仍可查看已完成任务（旧待审查记录自动输出 C 并标记已完成、无手动通过按钮），重试失败与继续查询按钮可用，当前生成任务按钮保持禁用，批量重新生成该组可直接打开入队确认窗，修改档位给出明确等待提示',busyUi);
    const regroupBusy=await cdp.evaluate('('+exerciseOutfitRegroupWhileBusy.toString()+')()');
    check(regroupBusy.first&&regroupBusy.started&&regroupBusy.confirmText&&regroupBusy.enqueuedWhileBusy&&
      regroupBusy.allRegenerated,
      '生图进行中点击批量重新生成该组立即插队入队，在途底图本轮结束后自动重生成，全组旧版本保留且新成片输出到 C',regroupBusy);
    const queueManager=await cdp.evaluate('('+exerciseOutfitQueueManager.toString()+')()');
    check(queueManager.first&&queueManager.queued&&queueManager.shown&&queueManager.progress&&queueManager.removeTarget&&
      queueManager.paused&&queueManager.removed&&queueManager.removedToast&&queueManager.removedState&&
      queueManager.resumed&&queueManager.finished&&queueManager.noRegenerate,
      '生图队列弹窗显示当前进度与任务记录，暂停队列保留排队任务，移除排队任务后恢复并执行其余任务，已移除任务不再生成',
      queueManager);
    const reloaded=await cdp.evaluate('('+exerciseOutfitResumeAfterReload.toString()+')()');
    check(reloaded.resumed&&reloaded.finished&&reloaded.resumedExisting&&reloaded.continuedNextStage&&reloaded.uiRestored&&reloaded.flagsCleared,
      '页面重新加载后自动恢复换装工程，沿用已保存的后台任务 ID 取回结果，并接续刷新空档中的在途任务',reloaded);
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

    const singleRetry=await cdp.evaluate('('+exerciseSingleGenerationRetry.toString()+')()');
    check(singleRetry.failed&&singleRetry.label==='局部生成'&&singleRetry.modal&&singleRetry.promptShown&&singleRetry.refsShown&&
      singleRetry.afterFailCalls===1&&singleRetry.retryButton,
    '单图编辑生成失败任务在「生成任务」中显示原提示词、原参考图和「重试」按钮',singleRetry);
    check(singleRetry.same&&singleRetry.modalClosed&&singleRetry.succeeded&&singleRetry.retryGone,
      '点击重试使用同样的参考图、提示词、模型和来源图层重新发起生图，成功后新增图层版本并移除失败任务',singleRetry);

    const layerRefs=await cdp.evaluate('('+exerciseSingleLayerReferenceChoice.toString()+')()');
    check(layerRefs.trans&&!layerRefs.maskedTrans&&layerRefs.options.join(',')==='background,original,none'&&
      layerRefs.defaultChoice==='background'&&!layerRefs.maskedHasSelect,
    '只有位图带透明像素的拆分图层才提供背景参考（默认补全背景，可选原图或不上传）；添加蒙版的不透明图层不显示该选项',layerRefs);
    check(layerRefs.opaqueOk&&layerRefs.plainOk&&layerRefs.defaultOk&&layerRefs.originalOk&&layerRefs.noneOk&&layerRefs.retrySame,
      '不透明单图只提交自身与用户参考图，不加透明/背景提示，整层生成固定附带比例锁；拆分图层按选择提交补全背景或原图，也可不上传背景，重试保持同一背景选择',layerRefs);

    const regenMask=await cdp.evaluate('('+exerciseRegeneratedLayerMaskAndRollback.toString()+')()');
    check(regenMask.generation===2&&regenMask.v1Ok&&regenMask.composite1Ok,
      '单图整层 AI 生成按下方所有图层重新计算遮挡蒙版，只显示相对下方合成变化的区域并透出未变部分',regenMask);
    check(regenMask.mask2Changed&&regenMask.rollbackV1&&regenMask.rollbackOrigin&&regenMask.clearSynced,
      '每次生成的新蒙版随版本保存，回退版本同步回退蒙版，手绘清空蒙版也同步到当前版本',regenMask);

    const localCrop=await cdp.evaluate('('+exerciseLocalCropGeneration.toString()+')()');
    check(localCrop.planOk&&localCrop.opaqueOk,
      '单图局部生成按支持比例裁切提交，成功后不修改原图层而在其上方新建带完整画布差异蒙版的结果图层，蒙版只显示实际修改主体',localCrop);
    check(localCrop.splitOk,
      '透明拆分图层的局部生成仍按透明 PNG 输出并新建带蒙版结果图层，原拆分图层与结果图层未蒙版区域像素保持不变',localCrop);

    const mergeSelected=await cdp.evaluate('('+exerciseMergeSelectedLayers.toString()+')()');
    check(mergeSelected.oneInvalid&&mergeSelected.gapInvalid&&mergeSelected.valid,
      '选中图层的「合并图层」入口只在选中至少两个同层级连续可见图像图层时启用',mergeSelected);
    check(mergeSelected.pixelsOk&&mergeSelected.mergedOk,
      '合并选中图层会在最上方新建透明画布栅格合并层，保留并隐藏原图层，合并结果包含蒙版、不透明度与正确上下遮挡顺序',mergeSelected);
    check(mergeSelected.undoOk&&mergeSelected.redoOk,
      '合并选中图层支持撤销恢复原图层显隐和状态，并可重做回新合并层',mergeSelected);

    const upscale=await cdp.evaluate('('+exerciseSingleUpscale.toString()+')()');
    check(upscale.buttonExists&&upscale.modalTitle==='整图生成'&&upscale.sizeButtons==='1K,2K,4K'&&
      upscale.noDefault&&upscale.pasteBackOk&&upscale.pasteUndoOk&&upscale.remembered2k,
    '单图编辑「整图超分」未选档位时默认回贴原图：保持原画布尺寸，按差异蒙版新增回贴图层且可撤销',upscale);
    check(upscale.sourceOk&&upscale.sizeOk&&upscale.applied&&upscale.undoOk&&upscale.rememberedUi,
      '选择档位后默认整图生成：提交当前合成画面与所选 imageSize，按目标长边等比替换当前项目，撤销可恢复原画面且档位选择保持',upscale);
    check(upscale.redrawOk&&upscale.toggleOff&&upscale.toggleOff4k,
      '选择档位并填写提示词后按提示词整图重绘；再次点击已选档位可取消并恢复回贴原图模式',upscale);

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

    check(await cdp.evaluate("document.querySelector('#codexProxy').textContent.includes('无法连接代理端口') && document.querySelector('#codexProxy').textContent.includes('127.0.0.1:8899')"),'向导单独提示不可达的系统代理');
    await cdp.evaluate("window.__mock.proxyReady=true;document.querySelector('#redetectBtn').click();1");
    await cdp.waitFor("document.querySelector('#codexProxy').textContent.includes('隧道已建立')");
    check(await cdp.evaluate("document.querySelectorAll('#depList .dep-item').length===3 && !document.querySelector('#codexProxy').classList.contains('error')"),'重新检测更新连接状态，代理不算缺失组件');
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
