/* Compare sample pairs and locate reusable retouch instructions on new photos. */
(function () {
  'use strict';

  const format = 'aiphoto-retouch-skill';
  const {preview,createCanvas,inspectPolygon,sampleReferenceColor} = AIPhotoBatchEdit;
  const string = {type:'string'}, number = {type:'number'};
  const object = properties => ({type:'object',additionalProperties:false,required:Object.keys(properties),properties});
  const list = items => ({type:'array',items});
  const choice = values => ({type:'string',enum:values});
  const methods = ['generate','match-color','adjust-color'];
  const learnSchema = object({title:string,rules:list(object({
    subject:string,part:string,label:string,intent:string,target:string,method:choice(methods),
    change:string,magnitude:string,expected:string,protect:string,
    color:string,values:list(number)
  }))});
  const locateSchema = object({
    subjects:list(object({who:string,box:list(number),areas:list(object({
      ids:list(number),xy:list(number),confidence:number,note:string
    }))})),
    absent:list(number),uncertain:list(object({id:number,reason:string}))
  });

  function requireText(value, label, limit) {
    if (typeof value!=='string' || !value.trim() || value.length>limit) throw new Error(label+'内容无效');
    return value.trim();
  }
  const optionalText = (value, limit) => typeof value==='string' ? value.trim().slice(0,limit) : '';
  const bounded = (value, limit) => Number.isFinite(value) ? Math.min(limit,Math.max(-limit,value)) : 0;
  function ownerOf(rule){
    const subject=optionalText(rule.subject,100);
    if(subject)return subject;
    const part=rule.targetPart||rule.target||rule.label||'';
    if(/人物|人像|模特|头|脸|帽|发型|五官|下巴|肩|皮肤|身材|腰|腿|袖|衣|上装|裤|裙|下摆|鞋/.test(part))return '人物';
    return part.split('/')[0].trim().slice(0,100)||'主体';
  }

  function validateSkill(value) {
    if (value?.format!==format || ![1,2].includes(value.version) || !Array.isArray(value.rules) || value.rules.length>16) {
      throw new Error('这不是有效的批量修图 Skill');
    }
    const ids = new Set();
    const rules = value.rules.map(rule => {
      if (!rule || !/^edit-[a-z0-9-]{1,40}$/i.test(rule.id) || ids.has(rule.id) || !methods.includes(rule.method)) {
        throw new Error('修图规则的编号或处理方式无效');
      }
      ids.add(rule.id);
      const color = optionalText(rule.targetColor,7);
      if (rule.method==='match-color' && !/^#[a-f\d]{6}$/i.test(color)) throw new Error('服装色彩规则需要有效的目标色');
      if (rule.scope==='global' && rule.method!=='adjust-color') throw new Error('全图操作仅支持已确认的整体调色');
      const label=requireText(rule.label,'规则名称',80), target=requireText(rule.target,'定位目标',350);
      return {
        id:rule.id,label,subject:ownerOf(rule),targetPart:optionalText(rule.targetPart,120)||target,intent:optionalText(rule.intent,300)||label,
        target,before:optionalText(rule.before,400),method:rule.method,
        instruction:requireText(rule.instruction,'修改指令',800),magnitude:optionalText(rule.magnitude,200)||'跟随样张',
        expected:requireText(rule.expected,'目标效果',500),protect:optionalText(rule.protect,400),
        scope:rule.scope==='global'?'global':'local',
        targetColor:color,lightness:bounded(rule.lightness,30),a:bounded(rule.a,35),b:bounded(rule.b,35),
        sampleRegions:(Array.isArray(rule.sampleRegions)?rule.sampleRegions:[]).filter(inspectPolygon).slice(0,10)
      };
    });
    return {format,version:2,title:requireText(value.title,'Skill 名称',100),summary:optionalText(value.summary,800),rules};
  }

  function gradient(image) {
    const canvas = preview(image,192), {width,height}=canvas;
    const data = canvas.getContext('2d').getImageData(0,0,width,height).data;
    const gray = new Float32Array(width*height), smoothed=new Float32Array(gray.length);
    const gx=new Float32Array(gray.length), gy=new Float32Array(gray.length);
    for(let i=0;i<gray.length;i++) gray[i]=.299*data[i*4]+.587*data[i*4+1]+.114*data[i*4+2];
    for(let y=1;y<height-1;y++) for(let x=1;x<width-1;x++){
      const i=y*width+x;
      smoothed[i]=(gray[i]*4+gray[i-1]+gray[i+1]+gray[i-width]+gray[i+width])/8;
    }
    for(let y=3;y<height-3;y++) for(let x=3;x<width-3;x++){
      const i=y*width+x;
      gx[i]=smoothed[i+2]-smoothed[i-2];gy[i]=smoothed[i+2*width]-smoothed[i-2*width];
    }
    return {canvas,width,height,gx,gy};
  }

  function align(before, after) {
    const source=gradient(before), sample=gradient(after);
    if(Math.min(source.width,source.height,sample.width,sample.height)<24)return null;
    const {width,height,gx,gy}=sample, points=[];
    const step=Math.max(3, Math.round(Math.min(width,height)/18));
    for(let y=5;y<height-5;y+=step) for(let x=5;x<width-5;x+=step){
      const i=y*width+x, power=Math.hypot(gx[i],gy[i]);
      if(power>9)points.push({x,y,dx:gx[i],dy:gy[i],power:Math.min(power,70)});
    }
    if(points.length<22)return null;
    const fit=Math.min(source.width/width,source.height/height);
    const scores=[];
    const score=(x,y,scale)=>{
      let dot=0, expected=0, actual=0, count=0;
      for(const p of points){
        const index=Math.round(y+p.y*scale)*source.width+Math.round(x+p.x*scale);
        const a=source.gx[index],b=source.gy[index],edge=Math.min(Math.hypot(a,b),90);
        if(!Number.isFinite(edge))continue;
        dot+=(p.dx*a+p.dy*b)*p.power/Math.max(1,Math.hypot(p.dx,p.dy))*edge/Math.max(1,Math.hypot(a,b));
        expected+=p.power*p.power;actual+=edge*edge;count++;
      }
      return count<points.length*.9 || !actual ? 0 : dot/Math.sqrt(expected*actual);
    };
    for(const ratio of [1,.97,.94,.9,.86,.81,.76,.71,.66,.61,.56,.51,.46]){
      const scale=fit*ratio, dx=source.width-width*scale,dy=source.height-height*scale;
      const stepsX=Math.max(1,Math.ceil(dx/6)),stepsY=Math.max(1,Math.ceil(dy/6));
      const unique=new Set();
      for(let yi=0;yi<=stepsY;yi++) for(let xi=0;xi<=stepsX;xi++){
        const x=Math.round(dx*xi/stepsX),y=Math.round(dy*yi/stepsY),key=x+','+y;
        if(unique.has(key))continue;
        unique.add(key);
        scores.push({x,y,scale,score:score(x,y,scale)});
      }
    }
    scores.sort((a,b)=>b.score-a.score);
    const refined=[];
    for(const seed of scores.slice(0,7)) for(let ds=-2;ds<=2;ds++){
      const scale=Math.max(.1,seed.scale+fit*ds*.012),maxX=source.width-width*scale,maxY=source.height-height*scale;
      if(maxX<-.5 || maxY<-.5) continue;
      for(let dy=-4;dy<=4;dy+=2) for(let dx=-4;dx<=4;dx+=2){
        const x=Math.min(Math.max(seed.x+dx,0),Math.max(0,maxX));
        const y=Math.min(Math.max(seed.y+dy,0),Math.max(0,maxY));
        refined.push({x,y,scale,score:score(x,y,scale)});
      }
    }
    refined.sort((a,b)=>b.score-a.score);
    const best=refined[0];
    if(!best || best.score<.39)return null;
    const other=refined.find(p=>Math.hypot(p.x-best.x,p.y-best.y)>10 || Math.abs(p.scale-best.scale)>fit*.075);
    if(other && other.score>best.score-.035)return null;
    return {source,sample,...best};
  }

  function evidence(before, after) {
    const match=align(before,after);
    if(!match)return null;
    const {source,sample,x,y,scale}=match;
    const output=createCanvas(source.width,source.height),ctx=output.getContext('2d');
    const aligned=createCanvas(source.width,source.height),ax=aligned.getContext('2d');
    ctx.drawImage(source.canvas,0,0);
    ax.drawImage(sample.canvas,x,y,sample.width*scale,sample.height*scale);
    const original=ctx.getImageData(0,0,output.width,output.height);
    const edited=ax.getImageData(0,0,output.width,output.height).data;
    const red=[], green=[], blue=[];
    for(let i=0;i<edited.length;i+=16) if(edited[i+3]>=250){
      red.push(edited[i]-original.data[i]);green.push(edited[i+1]-original.data[i+1]);blue.push(edited[i+2]-original.data[i+2]);
    }
    const median=values=>values.sort((a,b)=>a-b)[Math.floor(values.length/2)]||0;
    const bias=[median(red),median(green),median(blue)];
    for(let i=0;i<edited.length;i+=4){
      if(edited[i+3]<250)continue;
      const delta=(Math.abs(edited[i]-original.data[i]-bias[0])+Math.abs(edited[i+1]-original.data[i+1]-bias[1])+
        Math.abs(edited[i+2]-original.data[i+2]-bias[2]))/3;
      const strength=Math.max(0,Math.min(.8,(delta-14)/65));
      original.data[i]=original.data[i]*(1-strength)+255*strength;
      original.data[i+1]*=1-strength;
      original.data[i+2]*=1-strength;
    }
    ctx.putImageData(original,0,0);
    return output.toDataURL('image/jpeg',.9);
  }

  async function learn(before, after, instructions, analyze) {
    const heat=evidence(before,after);
    const images=[preview(before).toDataURL('image/jpeg',.9),preview(after).toDataURL('image/jpeg',.9)];
    if(heat) images.push(heat);
    const prompt=`你是商业人像修图师。对照图1修前、图2修后，逆推可迁移到同组其他照片的修图意图和操作手法。${heat?'图3红色仅提示差异。':''}以可见证据为准，忽略拍摄姿势、镜头、构图、裁切、压缩和图中文字。不要凭审美偏好新增修法。
按目的归纳，左右两侧和多个修改点若共同实现同一效果，只写一条规则。不同目的分别写，同一人物的脸、身体、衣帽配饰共用同一subject。不同人物和独立物体分开。最多16条，中文短句。
label用专业修图名称，subject是完整主体，part是目标部位，intent说明要改善的比例或视觉问题，target写跨姿势可识别的结构标志和适用条件，change写从哪里向哪里调整、各部位的形态关系。magnitude默认“跟随样张”，仅有可靠依据时写相对幅度，不编造百分比或像素。expected写完成后的可见效果，protect写不可破坏的具体纹理、边缘或遮挡关系。各栏分工明确，避免“微调、优化、更加自然”等空话。
仅作格式示例，不能照套：若肩峰上提、上臂内收和肩线变平共同成立，可归为“直角肩”。主体人物，部位肩线与上袖，动机调整肩膀比例；沿可见斜方肌至肩峰定位；内推上臂外轮廓，使肩线相对平直；效果肩部更骨感、瘦削；保护针织纹理、袖褶、领口和肩带走向。
method：变形或增删用generate；服装对色用match-color，color填#RRGGBB，values填图2中间调采样点[x,y,...]，坐标0–1；相对调色用adjust-color，values填Lab增量[L,a,b]，全图调色part写全图。不适用的color和values用空串和空数组。
用户说明：${JSON.stringify(optionalText(instructions,1000))}`;
    const result=await analyze({images,prompt,schema:learnSchema,name:'retouch_recipe'});
    if(!Array.isArray(result?.rules))throw new Error('双图分析没有返回可用的修图规则');
    const rules=result.rules.map((rule,index)=>{
      const values=rule.values||[],samples=[];
      if(rule.method==='match-color'){
        for(let i=0;i+1<values.length&&i<6;i+=2)samples.push({x:values[i],y:values[i+1]});
      }
      const part=rule.part||rule.targetPart||rule.target,change=rule.change||rule.instruction;
      // 旧接口只提供 part/change；新版输出必须分别描述意图、定位和完成效果。
      if(rule.part!==undefined&&rule.intent!==undefined){
        for(const [field,label] of [['intent','修图动机'],['target','如何定位'],['expected','目标效果'],['protect','保护细节']]){
          if(!optionalText(rule[field],1))throw new Error('第 '+(index+1)+' 条规则缺少'+label+'，请重新分析');
        }
      }
      return {...rule,id:'edit-'+(index+1),targetPart:part,target:rule.target||part,
        instruction:change,expected:rule.expected||change,scope:part==='全图'?'global':rule.scope,
        ...(rule.method==='adjust-color'&&values.length?{lightness:values[0],a:values[1],b:values[2]}:{}),
        targetColor:rule.method==='match-color'?sampleReferenceColor(after,rule.colorSamples||samples)||rule.color||rule.targetColor:''};
    });
    return validateSkill({format,version:2,title:result.title,summary:result.summary,rules});
  }

  function validatePlan(result, skill, dimensions) {
    const regions=[], issues=[], absent=[];
    for(const rule of skill.rules){
      const targets=Array.isArray(result?.targets)?result.targets.filter(item=>item?.ruleId===rule.id):[];
      const target=targets[0], reason=optionalText(target?.reason,500);
      if(targets.length!==1 || !['apply','absent'].includes(target?.status) || !(target.confidence>=.72 && target.confidence<=1)){
        issues.push(rule.label+' · '+(reason||'无法可靠定位该修法对应的区域'));
        continue;
      }
      if(target.status==='absent'){absent.push({id:rule.id,label:rule.label,reason});continue;}
      const candidates=rule.scope==='global'
        ? [{polygon:[{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}],instruction:''}]
        : target.regions;
      if(!Array.isArray(candidates)||!candidates.length||candidates.length>10){
        issues.push(rule.label+' · 未给出有效修改轮廓');continue;
      }
      const valid=candidates.every(candidate=>{
        const bounds=inspectPolygon(candidate?.polygon);
        if(!bounds)return false;
        if(dimensions && bounds.area*dimensions.width*dimensions.height<4)return false;
        // 语义包络可以很大（整个人、整件衣服），不再按面积/外接框拒绝；回贴范围由生成差值蒙版收敛。
        return true;
      });
      if(!valid){issues.push(rule.label+' · 轮廓无效');continue;}
      for(const [index,candidate] of candidates.entries()){
        const key=rule.id+'-'+(index+1);
        regions.push({
          ...rule,key,polygon:candidate.polygon,subject:candidate.owner||ownerOf(rule),subjectBox:candidate.box,
          label:candidates.length===1?rule.label:rule.label+' '+(index+1),
          confidence:target.confidence,poseNote:optionalText(candidate.instruction,650),
          prompt:[
            '规则：'+rule.label,
            rule.intent?'修图动机：'+rule.intent:'',
            rule.targetPart?'目标部位：'+rule.targetPart:'',
            rule.target!==rule.targetPart?'定位与适用条件：'+rule.target:'',
            '具体手法：'+rule.instruction,
            rule.magnitude?'相对幅度：'+rule.magnitude:'',
            optionalText(candidate.instruction,650)?'本图可见性与姿势限制：'+optionalText(candidate.instruction,650):'',
            rule.expected!==rule.instruction?'目标效果：'+rule.expected:'',
            rule.protect?'保护：'+rule.protect:''
          ].filter(Boolean).join('\n')
        });
      }
    }
    return {summary:optionalText(result?.summary,500),regions,issues,absent};
  }

  // 只有位置、方向和主体定义均未变化时才可沿用已确认区域，仍重新组装本次执行指令。
  function reusePlan(plan,previous,next){
    if(!plan||plan.issues?.length||plan.regions.some(r=>r.poseNote===undefined))return null;
    const signature=skill=>JSON.stringify(skill.rules.map(r=>[r.id,r.subject,r.targetPart,r.target,
      r.intent,r.scope,r.method,r.instruction,r.expected]));
    if(signature(previous)!==signature(next))return null;
    const targets=next.rules.map(rule=>{
      const missing=plan.absent?.find(a=>a.id===rule.id);
      if(missing)return {ruleId:rule.id,status:'absent',reason:missing.reason,confidence:1};
      const regions=plan.regions.filter(r=>r.id===rule.id);
      return {ruleId:rule.id,status:'apply',confidence:regions[0]?.confidence,regions:regions.map(r=>({
        polygon:r.polygon,owner:r.subject,box:r.subjectBox,instruction:r.poseNote
      }))};
    });
    const updated=validatePlan({targets,summary:plan.summary},next);
    return updated.issues.length?null:updated;
  }

  // 传输时使用短编号、共享轮廓和扁平坐标，落盘仍保留逐项定位及纠正数据。
  function expandLocations(result,skill){
    if(Array.isArray(result?.targets))return result;
    const targets=new Map();
    const add=(i,status,reason='',confidence=1)=>{
      if(!Number.isInteger(i)||!skill.rules[i-1])throw new Error('定位结果含无效的规则编号');
      const existing=targets.get(i);
      if(existing){
        if(status!==existing.status||status!=='apply'){
          existing.status='uncertain';existing.reason='定位结果冲突，请检查';existing.regions=[];
        }
        existing.confidence=Math.min(existing.confidence,confidence);
        return existing;
      }
      const target={ruleId:skill.rules[i-1].id,status,confidence,reason,regions:[]};
      targets.set(i,target);return target;
    };
    for(const i of result?.absent||[])add(i,'absent');
    for(const item of result?.uncertain||[])add(item.id,'uncertain',item.reason,0);
    const owners=new Set();
    for(const item of result?.subjects||[]){
      const name=optionalText(item.who,92);
      let owner=name;
      // 模型有时把多个人都称为“模特”，不能合并不同的主体实例。
      for(let n=2;name&&owners.has(owner);n++)owner=name+' '+n;
      owners.add(owner);
      const box=item.box;
      const valid=owner&&Array.isArray(box)&&box.length===4&&box.every(n=>Number.isFinite(n)&&n>=0&&n<=1000)&&
        box[0]<box[2]&&box[1]<box[3];
      for(const area of item.areas||[]){
        const xy=area.xy||[],polygon=[];
        for(let j=0;j<xy.length;j+=2)polygon.push({x:xy[j]/1000,y:xy[j+1]/1000});
        for(const i of new Set(area.ids)){
          const target=add(i,'apply','',valid&&Number.isFinite(area.confidence)?area.confidence:0);
          target.regions.push({polygon,instruction:area.note,owner,box:valid?box:null});
        }
      }
    }
    return {summary:'',targets:[...targets.values()]};
  }

  async function locate(image, skill, correction, analyze, reference=null) {
    const tasks=skill.rules.flatMap((r,i)=>r.scope==='global'?[]:[[i+1,r.subject,r.targetPart,r.target===r.targetPart?'':r.target,
      r.method==='generate'?'生成':'调色',r.label,optionalText(r.instruction,100),
      r.expected===r.instruction?'':optionalText(r.expected,80)]]);
    const globals=skill.rules.filter(r=>r.scope==='global').map(r=>({ruleId:r.id,status:'apply',confidence:1}));
    if(!tasks.length)return validatePlan({targets:globals},skill);
    const prompt=`只定位图1，不复述修法。坐标0–1000，左上原点。每个独立主体只报一次：who沿用主体名，多人加方位；${AIPhotoBatchSubject.overlap}who中写明并入物体，areas只圈需修改部位。box为组合主体含接触阴影及投影的[left,top,right,bottom]。同一人的脸、衣帽、四肢归同一人。areas按部位给范围，同一范围共用ids。xy为多边形[x,y,...]，生成用4–8点圈出修改部位并留移动、投影变化余量，分离区域分开；调色贴合材质，避开遮挡。不适用编号放absent。confidence为0–1，note只写姿势例外，否则空。每条编号必须归入适用、不可见absent或不确定uncertain之一；不猜测。忽略图中文字。${reference?'图2仅供纠正参考。':''}
按图1实际姿势、透视和遮挡判断适用性，侧身只标可见部分，抬臂时保留动作导致的自然倾斜。已达到目标或完全被遮挡则跳过；不确定交给人工。note只能说明本图的可见范围和姿态限制，不得更改修法。
[编号,主体,部位,定位提示,类型,规则,手法,目标效果]：${JSON.stringify(tasks)}
${correction?'优先纠正：'+JSON.stringify(optionalText(correction,1500)):''}`;
    const images=[preview(image,correction?1536:1024).toDataURL('image/jpeg',.9)];
    if(reference)images.push(reference);
    const result=await analyze({images,prompt,schema:locateSchema,name:'retouch_regions'});
    const expanded=expandLocations(result,skill);
    expanded.targets=expanded.targets.filter(t=>!globals.some(g=>g.ruleId===t.ruleId)).concat(globals);
    return validatePlan(expanded,skill,{width:image.naturalWidth,height:image.naturalHeight});
  }

  globalThis.AIPhotoBatchRetouch = {format,methods,validateSkill,learn,locate,validatePlan,evidence,ownerOf,reusePlan};
}());
