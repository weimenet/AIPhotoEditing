/* 完整主体的拆分、合并修改及差异回贴。坐标与蒙版均使用原图画布。 */
(function(){
  'use strict';
  const {createCanvas,loadImage,inspectPolygon}=AIPhotoBatchEdit;
  const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
  // 蓝色多边形仅用于定位。按局部短边向四周扩张，保留轮廓凹处及不同部位之间的间隔。
  function searchMargin(region,bounds,width,height){
    const kind=[region.label,region.targetPart,region.intent,region.instruction].filter(Boolean).join(' ');
    let ratio=.25;
    if(/褶|折纹|皱纹|纹理/.test(kind))ratio=.15;
    else if(/裤腿|裤脚|腿长|长腿|拉长|延长/.test(kind))ratio=.45;
    else if(/肩|上臂|上袖/.test(kind))ratio=.35;
    else if(/帽|头型|头发|缩头|腰|身材|体型/.test(kind))ratio=.30;
    else if(/脸|面部|五官|下巴|下颌/.test(kind))ratio=.20;
    const shortEdge=Math.min((bounds.right-bounds.left)*width,(bounds.bottom-bounds.top)*height);
    return Math.max(2,Math.round(shortEdge*ratio));
  }
  function searchMask(regions,width,height){
    const canvas=createCanvas(width,height),ctx=canvas.getContext('2d');
    ctx.lineJoin='round';
    for(const region of regions){
      const {polygon}=region,bounds=inspectPolygon(polygon);
      if(!bounds)throw new Error('主体修改范围无效');
      ctx.lineWidth=2*searchMargin(region,bounds,width,height);
      ctx.beginPath();
      polygon.forEach(({x,y},i)=>ctx[i?'lineTo':'moveTo'](x*width,y*height));
      ctx.closePath();ctx.fill();ctx.stroke();
    }
    const pixels=ctx.getImageData(0,0,width,height).data;
    const bits=new Uint8Array(width*height);
    for(let i=0;i<bits.length;i++)bits[i]=pixels[4*i+3]>=128?1:0;
    canvas.width=0;
    return bits;
  }

  // 两遍 3-4 距离变换，避免按羽化半径反复扫描整张高清图。
  function distance(bits,w,to,dist=new Uint16Array(bits.length)){
    const n=bits.length;
    for(let i=0;i<n;i++){
      if(bits[i]===to){dist[i]=0;continue}
      const x=i%w;
      let d=x?dist[i-1]+3:65535;
      if(i>=w){
        d=Math.min(d,dist[i-w]+3);
        if(x)d=Math.min(d,dist[i-w-1]+4);
        if(x+1<w)d=Math.min(d,dist[i-w+1]+4);
      }
      dist[i]=Math.min(d,65535);
    }
    for(let i=n-1;i>=0;i--){
      if(!dist[i])continue;
      const x=i%w;
      let d=dist[i];
      if(x+1<w)d=Math.min(d,dist[i+1]+3);
      if(i+w<n){
        d=Math.min(d,dist[i+w]+3);
        if(x)d=Math.min(d,dist[i+w-1]+4);
        if(x+1<w)d=Math.min(d,dist[i+w+1]+4);
      }
      dist[i]=d;
    }
    return dist;
  }

  // 在原图分辨率上遍历八连通分量。队列复用，回调只读取前 end 个坐标。
  function visitComponents(bits,w,value,visit){
    const n=bits.length,queue=new Uint32Array(n),visited=new Uint8Array(n);
    for(let p=0;p<n;p++){
      if(bits[p]!==value||visited[p])continue;
      let end=1,border=false;
      queue[0]=p;visited[p]=1;
      for(let k=0;k<end;k++){
        const i=queue[k],x=i%w;
        if(!x||x===w-1||i<w||i>=n-w)border=true;
        for(let row=i>=w?i-w:i;row<n&&row<=i+w;row+=w){
          for(let t=row-(x?1:0);t<=row+(x<w-1?1:0);t++){
            if(!visited[t]&&bits[t]===value){visited[t]=1;queue[end++]=t}
          }
        }
      }
      visit(queue,end,border);
    }
  }

  function traceChanges(core,search,w,a,b,noise){
    let inside=0,extended=0,outside=0,drift=0;
    visitComponents(core,w,1,(queue,end)=>{
      let hits=0;
      if(end>noise)for(let k=0;k<end;k++)hits+=search[queue[k]];
      if(hits){
        // 分量跨边界时保留整条连续变化，直至差异消失或到达画布边缘。
        inside+=hits;extended+=end-hits;
        return;
      }
      for(let k=0;k<end;k++){
        const i=queue[k],p=4*i+3;
        core[i]=0;
        if(end>noise&&Math.abs(a[p]-b[p])>128)drift++;
      }
      if(end>noise)outside+=end;
    });
    return {inside,extended,outside,drift};
  }

  function roundedMask(core,w,h,feather,join=0){
    const n=w*h,dist=distance(core,w,1);
    if(join>0){
      const closed=new Uint8Array(n);
      for(let i=0;i<n;i++)closed[i]=dist[i]<=join*3?1:0;
      distance(closed,w,0,dist);
      for(let i=0;i<n;i++)if(dist[i]>join*3)core[i]=1;
      const holeLimit=Math.round(join*join*3);
      visitComponents(core,w,0,(queue,end,border)=>{
        if(!border&&end<=holeLimit)for(let k=0;k<end;k++)core[queue[k]]=1;
      });
      distance(core,w,1,dist);
    }
    // 对闭合后的核心不做模糊。只在外侧从第一个像素开始平滑衰减。
    const alpha=new Uint8ClampedArray(n);
    for(let i=0;i<n;i++){
      if(core[i])alpha[i]=255;
      else if(dist[i]<3*feather){
        const t=dist[i]/(3*feather);
        alpha[i]=clamp(Math.round(255*(1-t*t*(3-2*t))),1,254);
      }
    }
    return alpha;
  }
  function maskCanvas(alpha,w,h){
    const canvas=createCanvas(w,h),ctx=canvas.getContext('2d'),out=ctx.createImageData(w,h);
    for(let i=0;i<alpha.length;i++){
      out.data[4*i]=out.data[4*i+1]=out.data[4*i+2]=255;
      out.data[4*i+3]=alpha[i];
    }
    ctx.putImageData(out,0,0);
    return canvas;
  }

  // 无主体补全背景只覆盖原主体及其阴影。蒙版主体核心保持不透明，
  // 边缘从原轮廓向外平滑羽化 10px，与原图背景自然衔接。
  const coverFeather=10,coverMinAlpha=8;
  function coverMaskFromPixels(data,w,h,{feather=coverFeather,extra=null,blocked=null}={}){
    const n=w*h,core=new Uint8Array(n);
    for(let i=0;i<n;i++)if(data[4*i+3]>=coverMinAlpha||extra?.[i])core[i]=1;
    const alpha=roundedMask(core,w,h,feather);
    if(blocked)for(let i=0;i<n;i++)if(blocked[i])alpha[i]=0;
    return alpha;
  }
  function coverMask(source,w,h,feather=coverFeather){
    const data=source.getContext?source.getContext('2d').getImageData(0,0,w,h).data:
      pixels(raster(source,w,h)).data;
    return coverMaskFromPixels(data,w,h,{feather});
  }

  function groupEdits(regions){
    const groups=new Map();
    for(const region of regions){
      if(region.method!=='generate')continue;
      const subject=AIPhotoBatchRetouch.ownerOf(region);
      if(!groups.has(subject))groups.set(subject,{key:'subject-'+(groups.size+1),subject,label:subject+' · 综合修图',
        method:'generate',box:region.subjectBox||null,regions:[]});
      groups.get(subject).regions.push(region);
    }
    return [...groups.values()];
  }

  function colorEdits(regions){
    const colors=new Map();
    for(const r of regions){
      if(r.method==='generate')continue;
      const id=JSON.stringify([r.subject,r.id||r.key,r.method,r.lightness,r.a,r.b,r.targetColor]);
      if(!colors.has(id))colors.set(id,{...r,polygons:[]});
      colors.get(id).polygons.push(r.polygon);
    }
    return [...colors.values()];
  }

  // 三个工作区共用。拆分范围可以大于可修改范围。
  const overlap='识别真实前后关系，单向遮挡、接触或框重叠不足以合并。人物与独立物体互相遮挡或交错穿插时（如手压桌面、桌面挡腿），把整个关联物体及其投影与人物作为同一主体，保持内部遮挡，不补画隐藏肢体。人物包含全部穿戴物、各类包袋（手提包、背包、单肩包、斜挎包、腰包等）、鞋履和配饰。';
  const shadow='完整保留主体及并入物体的真实接触阴影和投影（包括衣物、肢体和并入物相互遮挡处的自然投影），落在地面或接触面上的投影保留原有渐变和半透明 Alpha，落于主体表面的阴影随主体保留；定位框包含全部阴影，不得裁掉、抠除或丢失阴影，也不得把投影并回背景。';
  // 换装编辑沿用同一阴影保留规则；旧版素材不含该句，可据此判定拆分失效。
  const shadowKeep='保留图1主体及全部穿戴物（服装、配饰、鞋履、包袋）的原有接触阴影和投影，随新搭配的轮廓、衣摆、袖口、鞋底和包身自然变化，不得只输出主体而丢失阴影，也不得把阴影画成不透明底色。';
  const clean='从背景同时移除该组合及其直接投影和接触阴影，只补全露出的区域，保留独立前景遮挡物和无关环境阴影。';
  const lighting='图1是唯一编辑底图。图2是干净背景，仅参考其光源方向、接触面和环境明暗，使接触阴影和投影贴合环境，按新轮廓自然变化。不得复制图2任何背景、地面或纹理，禁止合成场景。保持交叉遮挡物的形状、位置、材质和遮挡顺序，禁止修改。只输出原画幅的透明 PNG，主体及其自然半透明阴影以外 Alpha 必须为0，不输出底色、棋盘格或拼图。';

  const transparent='只交付带真实 Alpha 通道的透明 PNG。主体及其自然阴影以外的像素 Alpha 必须为 0。保留发丝、衣料边缘、接触阴影及投影的半透明层次。禁止使用任何底色、棋盘格或合成背景模拟透明。';
  function promptFor(group,step,hasSamplePair=false){
    const target=group.subject+(group.box?'，原图千分位范围[左,上,右,下]为'+JSON.stringify(group.box):'');
    const frame='保持图1整幅画布的尺寸、比例、位置、镜头和透视。不得裁切、居中、缩放整图或添加文字。';
    if(step==='background')return frame+'生成干净完整背景，目标「'+target+'」。'+overlap+clean+'不得残留目标或其轮廓。';
    if(step==='foreground')return frame+'完整抠出「'+target+'」。'+overlap+shadow+'逐像素保留可见形状纹理，不修图、不补画被其他物体挡住的部分。'+transparent;
    if(group.outfit)return [frame,'图1为完整主体「'+target+'」。',group.outfit,shadow,shadowKeep,lighting,transparent].join('\n');
    const tasks=new Map();
    for(const r of group.regions){
      const {left,top,right,bottom}=inspectPolygon(r.polygon);
      const area=[left,top,right,bottom].map(v=>Math.round(v*1000)).join(',');
      if(!tasks.has(r.prompt))tasks.set(r.prompt,new Set());
      tasks.get(r.prompt).add('['+area+']');
    }
    const instructions=[...tasks].map(([text,areas])=>[...areas].join('、')+' '+text);
    const reference=hasSamplePair?
      '图3是修前样张，图4是对应的修后样张。只比较图3到图4中与下列规则对应的局部变化，参考操作方向、相对幅度和完成效果。“跟随样张”指相对变化量。若样张与规则冲突，以确认的规则为准。禁止复制样张的人物身份、姿势、视角、构图、背景、服装或绝对轮廓，禁止迁移未列出的改动。':
      '本次无样张，只依据下列规则操作。未给出明确幅度时结合当前主体保守处理。';
    return [
      '图1是唯一编辑底图，内容为已分离的完整主体「'+target+'」。'+frame,
      lighting,reference,
      '只执行以下已确认规则，在同一张完整主体上一次完成。保留图1身份、表情、姿势、遮挡关系及未要求改变的纹理与光影。根据图1透视和可见范围调整，侧身不强求左右对称，抬臂不强行拉平肩线。已经达到目标的部位不重复加重，遮挡部分不补画。投影随轮廓自然变化。',
      '图1的千分位坐标（左上右下）仅用于定位，不是裁切边界。轮廓可自然越界，保持与相邻部位的衔接，投影随之调整。同一指令有多个范围时仅应用一次。',
      ...instructions.map((text,i)=>(i+1)+'. '+text),
      '只输出图1修改后的一个完整透明主体，不输出对照图或拼图。',transparent
    ].join('\n');
  }

  function raster(image,w,h){
    const c=createCanvas(w,h);
    c.getContext('2d').drawImage(image,0,0,w,h);
    return c;
  }
  function pixels(canvas){
    return canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height);
  }
  function invalidAlpha(reason){
    return Object.assign(new Error(reason+'，请重新生成带真实透明通道的 PNG'),{retryAlpha:true});
  }
  // 只重试透明校验失败。网络中断、配准失败等沿用原有处理。
  async function retryAlphaOnce(run,canRetry=()=>true){
    try{return await run(false)}
    catch(error){
      if(!error.retryAlpha||!canRetry())throw error;
      return run(true);
    }
  }
  // 白底仅用于给出更具体的错误原因，不依据颜色修改像素。
  function opaqueWhiteBackdrop(data,w,h){
    let edge=0,white=0;
    const check=(x,y)=>{
      const p=4*(y*w+x);edge++;
      if(Math.min(data[p],data[p+1],data[p+2])>=249)white++;
    };
    for(let x=0;x<w;x++){check(x,0);check(x,h-1)}
    for(let y=1;y<h-1;y++){check(0,y);check(w-1,y)}
    return edge>0&&white>=edge*.9;
  }
  function validateAlpha(canvas,background){
    const {width:w,height:h}=canvas,d=pixels(canvas).data;
    let clear=0,solid=0;
    for(let p=3;p<d.length;p+=4){
      if(d[p]===0)clear++;
      if(d[p]>224)solid++;
    }
    const n=w*h;
    if(background){
      if(solid<n*.985)throw new Error('补全背景存在透明空洞');
      return;
    }
    if(!clear&&opaqueWhiteBackdrop(d,w,h))throw invalidAlpha('模型返回纯白底不透明图');
    if(clear<Math.max(1,n*.001))throw invalidAlpha('模型返回的主体缺少有效透明背景');
    if(solid<Math.max(1,n*.001))throw invalidAlpha('透明图缺少有效主体');
  }

  // 在配准、补边和另存为 PNG 之前检查原始文件。接口有时把其他格式也标为 image/png。
  function validateSubject({src,image}){
    if(!/^data:[^,]*;base64,iVBORw0KGgo/.test(src||image.src))
      throw invalidAlpha('模型返回的主体不是 PNG 文件');
    const canvas=raster(image,image.naturalWidth,image.naturalHeight);
    try{validateAlpha(canvas,false)}
    finally{canvas.width=0}
  }

  // 对已分离主体内部取样。如果背景几乎逐点复制了旧主体，不能作为补偿底图。
  function checkRemoval(background,original,foreground){
    const k=Math.min(1,256/Math.max(background.width,background.height));
    const w=Math.max(1,Math.round(k*background.width)),h=Math.max(1,Math.round(k*background.height));
    const sample=image=>pixels(raster(image,w,h)).data;
    const a=sample(original),b=sample(background),alpha=sample(foreground);
    let tested=0,changed=0;
    for(let p=0;p<a.length;p+=4){
      if(alpha[p+3]<220)continue;
      tested++;
      if(Math.abs(a[p]-b[p])+Math.abs(a[p+1]-b[p+1])+Math.abs(a[p+2]-b[p+2])>24)changed++;
    }
    if(tested&&changed<tested*.02)throw new Error('补全背景仍与原主体高度一致，已停止回贴，请检查候选');
  }

  // 拒绝只在边缘留出少量透明像素的整图，及大面积复制参考背景的结果。
  function checkBackdrop(canvas,foreground,background){
    const sample=image=>pixels(raster(image,128,128)).data;
    const old=sample(foreground),next=sample(canvas),bg=background&&sample(background);
    let clear=0,covered=0,same=0;
    for(let i=0;i<old.length;i+=4){
      if(old[i+3]>12)continue;
      clear++;
      if(next[i+3]<245)continue;
      covered++;
      if(bg&&Math.abs(next[i]-bg[i])+Math.abs(next[i+1]-bg[i+1])+Math.abs(next[i+2]-bg[i+2])<20)same++;
    }
    if(clear>320&&(covered>clear*.94||same>Math.max(256,clear*.25)))
      throw invalidAlpha('疑似合成了参考背景，已拦截');
  }

  // 模型偶尔不按原图画幅返回（例如 3:4 输入返回 2:3）。此时按画面内容重新配准：
  // 比对生成结果与回贴前的主体/原图，求等比缩放为主、允许少量非等比拉伸的变换，
  // 把结果放回原画布的原位置。无法可靠配准时仍拒绝，不盲目拉伸整张图。
  function registrationTarget(group,reference,whole){
    if(!whole&&Array.isArray(group?.box)&&group.box.length===4){
      const [x,y,right,bottom]=group.box.map(n=>n/1000);
      if([x,y,right,bottom].every(Number.isFinite)&&right>x&&bottom>y)return {x,y,width:right-x,height:bottom-y};
    }
    if(!whole&&reference&&typeof registrationSamplesFor==='function'){
      // 用回贴前主体在原画面里的轮廓作为目标范围，而不是用候选自身的外框。
      const bounds=registrationSamplesFor(reference)?.bounds;
      if(bounds)return bounds;
    }
    return {x:0,y:0,width:1,height:1};
  }

  // 画幅不符时的对齐结果需要更宽的缩放范围，但仍限制在合理的人像/主体倍率，
  // 避免低置信配准把候选缩到看不清或放到画布以外。
  function alignedRect(fit,w,h,cover=false){
    if(!fit)return null;
    const sx=fit.scale,sy=fit.scale*fit.scaleY;
    if(!(sx>.2&&sx<3&&sy>.2&&sy<3))return null;
    if(!(fit.scaleY>.78&&fit.scaleY<1.28))return null;
    const width=w*sx,height=h*sy,x=fit.x+(w-width)/2,y=fit.y+(h-height)/2;
    if(![x,y,width,height].every(Number.isFinite))return null;
    if(x>w*.3||y>h*.3||x+width<w*.7||y+height<h*.7)return null;
    // 背景补偿必须是整幅不透明底图，缩放后没有覆盖到的边缘不能用原图冒充补全。
    if(cover&&(x>.5||y>.5||x+width<w-.5||y+height<h-.5))return null;
    return {x,y,width,height};
  }

  // 换装会改变轮廓宽窄，但人物在画面中的中心和整体高度不应改变。
  // 用配准结果把候选轮廓放回画布，与回贴前主体轮廓对比，挡住局部误差解。
  function registeredToSubject(rect,image,reference,w,h){
    if(typeof registrationSamplesFor!=='function')return true;
    const box=registrationSamplesFor(image)?.bounds,expected=registrationSamplesFor(reference)?.bounds;
    if(!box||!expected)return true;
    const cx=rect.x+(box.x+box.width/2)*rect.width,cy=rect.y+(box.y+box.height/2)*rect.height;
    const ex=(expected.x+expected.width/2)*w,ey=(expected.y+expected.height/2)*h;
    if(Math.abs(cx-ex)>w*.06||Math.abs(cy-ey)>h*.06)return false;
    const height=box.height*rect.height,expectedHeight=expected.height*h;
    return height>expectedHeight*.75&&height<expectedHeight*1.3;
  }

  function normalize(result,step,group,reference,w,h,foreground){
    const image=result.image;
    try{
      if(step!=='background')validateSubject(result);
      const mismatch=Math.abs(Math.log((image.naturalWidth/image.naturalHeight)/(w/h)));
      let aligned=null;
      if(mismatch>.08){
        const alignReference=step==='edit'?foreground:reference||foreground;
        if(alignReference&&typeof solveLayerRegistration==='function'){
          const fit=solveLayerRegistration(image,alignReference,registrationTarget(group,alignReference,step==='background'),w,h);
          const rect=alignedRect(fit,w,h,step==='background');
          if(rect&&(step!=='edit'||registeredToSubject(rect,image,alignReference,w,h)))aligned=rect;
        }
        if(!aligned)throw new Error('生成画幅与原图不符');
      }
      const canvas=raster(image,w,h);
      if(aligned){
        const ctx=canvas.getContext('2d');
        ctx.clearRect(0,0,w,h);
        ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';
        ctx.drawImage(image,aligned.x,aligned.y,aligned.width,aligned.height);
      }else if(step==='foreground'&&group.box&&typeof solveLayerRegistration==='function'){
        const [x,y,right,bottom]=group.box.map(n=>n/1000);
        const fit=solveLayerRegistration(image,reference,{x,y,width:right-x,height:bottom-y},w,h);
        if(fit&&Math.abs(fit.scale-1)<.1&&Math.abs(fit.scaleY-1)<.06&&Math.abs(fit.x)<w*.08&&Math.abs(fit.y)<h*.08){
          const ctx=canvas.getContext('2d');
          ctx.clearRect(0,0,w,h);
          ctx.drawImage(image,fit.x+w*(1-fit.scale)/2,fit.y+h*(1-fit.scale*fit.scaleY)/2,
            w*fit.scale,h*fit.scale*fit.scaleY);
        }
      }
      validateAlpha(canvas,step==='background');
      if(step==='edit'&&foreground)checkBackdrop(canvas,foreground,reference);
      if(step==='background'&&foreground)checkRemoval(canvas,reference,foreground);
      return canvas;
    }catch(error){throw Object.assign(error,{candidate:result})}
  }

  // 使用原图（含本地调色）的真实纹理填充不透明主体。保留分离出的发丝和投影 Alpha。
  function prepareSubject(original,base,w,h){
    const layer=raster(original,w,h),src=pixels(layer),rgb=pixels(base).data;
    for(let p=0;p<rgb.length;p+=4){
      if(src.data[p+3]<253)continue;
      src.data[p]=rgb[p];src.data[p+1]=rgb[p+1];src.data[p+2]=rgb[p+2];
    }
    layer.getContext('2d').putImageData(src,0,0);
    return layer;
  }

  // 归一化模糊的分子和权重分别求和。旧鞋底和深色格栅等无效样本不参与平均。
  function boxSum(values,w,h,r){
    const row=new Float32Array(w*h);
    for(let y=0;y<h;y++){
      let sum=0;
      for(let x=-r;x<w;x++){
        if(x+r<w)sum+=values[y*w+x+r];
        if(x>r)sum-=values[y*w+x-r-1];
        if(x>=0)row[y*w+x]=sum;
      }
    }
    for(let x=0;x<w;x++){
      let sum=0;
      for(let y=-r;y<h;y++){
        if(y+r<h)sum+=row[(y+r)*w+x];
        if(y>r)sum-=row[(y-r-1)*w+x];
        if(y>=0)values[y*w+x]=sum;
      }
    }
  }
  // 由不透明主体确定落脚区域，不用定位框底边（框中可能已经包含投影）。
  function solidBounds(canvas){
    const scale=Math.min(1,900/Math.max(canvas.width,canvas.height));
    const w=Math.max(1,Math.round(canvas.width*scale)),h=Math.max(1,Math.round(canvas.height*scale));
    const d=pixels(raster(canvas,w,h)).data;
    let top=h,bottom=-1,left=w,right=-1;
    for(let y=0;y<h;y++)for(let x=0;x<w;x++)if(d[(y*w+x)*4+3]>=215){
      top=Math.min(top,y);bottom=Math.max(bottom,y);left=Math.min(left,x);right=Math.max(right,x);
    }
    if(bottom<top)return null;
    return {bottom:(bottom+1)*canvas.height/h,height:(bottom-top+1)*canvas.height/h,
      left:left*canvas.width/w,right:(right+1)*canvas.width/w};
  }
  // 只处理换装的地面接触区。edited 是本次交付使用的画布，缓存的模型原始输出不变。
  function groundShadow(scene,base,bg,edited,pose='',{supplementOnly=false}={}){
    const {width:W,height:H}=scene,layer=createCanvas(W,H);
    const old=solidBounds(base),now=solidBounds(edited);
    const finish=(status,warning='',stats={})=>({layer,report:{status,warning,...stats}});
    if(!old||!now)return finish('uncertain','未定位到主体，无法检查脚下阴影，请人工复核');
    const size=old.height;
    if(Math.max(old.bottom,now.bottom)>=H-Math.max(1,size*.002)||
       /半身构图|脚(?:部|尖)?(?:未入镜|不可见|在画外|被裁切)|双脚完全遮挡/.test(pose))return finish('cropped');
    if(Math.abs(old.bottom-now.bottom)>size*.12)
      return finish('uncertain','换装前后主体底部位置变化过大，无法可靠匹配地面阴影，请人工复核');
    const x0=Math.max(0,Math.floor(Math.min(old.left,now.left)-size*.16));
    const y0=Math.max(0,Math.floor(Math.min(old.bottom,now.bottom)-size*.15));
    const w=Math.min(W,Math.ceil(Math.max(old.right,now.right)+size*.16))-x0;
    const h=Math.min(H,Math.ceil(Math.max(old.bottom,now.bottom)+size*.14))-y0;
    const read=c=>c.getContext('2d').getImageData(x0,y0,w,h);
    const a=read(base).data,frame=read(edited),b=frame.data,src=read(scene).data,plate=read(bg).data;
    const ctx=layer.getContext('2d'),out=ctx.createImageData(w,h),d=out.data,n=w*h;
    const mask=new Uint8Array(n);
    function distances(data){
      for(let i=0;i<n;i++)mask[i]=+(data[4*i+3]>=215);
      return distance(mask,w,1);
    }
    const before=distances(a),after=distances(b);
    const r=Math.max(2,Math.round(size*.006)),reach=Math.max(12,size*.065);
    const delta=new Float32Array(n),weight=new Float32Array(n);
    const dark=(data,p)=>data[p+3]>0&&data[p+3]<215&&Math.max(data[p],data[p+1],data[p+2])<85&&
      Math.max(data[p],data[p+1],data[p+2])-Math.min(data[p],data[p+1],data[p+2])<28;
    const luma=(data,p)=>(data[p]*.299+data[p+1]*.587+data[p+2]*.114);
    let generated=0,reference=0,samples=0,ambient=0,outside=0;
    for(let i=0;i<n;i++){
      const p=4*i,y=y0+Math.floor(i/w);
      if(y>=now.bottom-size*.105&&after[i]>3&&after[i]<reach*4&&dark(b,p))generated+=b[p+3]/255;
      if(before[i]<Math.max(3,r)||before[i]>reach*4||y<old.bottom-size*.14)continue;
      if(a[p+3]>32&&!dark(a,p))continue;
      const light=luma(plate,p);
      if(light<32)continue;
      // 亮度比对应黑色图层的 Alpha。亮度增加也计入平均，以抵消地砖、格栅错位。
      const loss=clamp(1-luma(src,p)/light,-.65,.8);
      weight[i]=1;delta[i]=loss;
      if(before[i]<reach*1.5&&y>old.bottom-size*.095){reference+=loss;samples++}
      if(before[i]>reach*3){ambient+=loss;outside++}
    }
    const minMass=Math.max(3,size*size*.00015);
    // 减去补全背景引入的整体曝光差，避免误把整片地面的色差识别为投影。
    const bias=outside?Math.max(0,ambient/outside):0;
    reference-=samples*(bias+.05);
    const present=generated>=minMass,detected=reference>=minMass;
    const aligned=Math.abs(old.bottom-now.bottom)<size*.045&&
      Math.abs(old.left+old.right-now.left-now.right)<size*.18;
    const recover=detected&&aligned&&(!present||generated<reference*.35);
    const stats={sourceDetected:detected,generatedDetected:present};
    if(supplementOnly&&present&&!recover)return finish('present','',stats);
    if(!present&&!recover){
      if(detected||/站立|站姿|鞋底|脚下|双脚|全身站/.test(pose))
        return finish('missing','未检测到可靠的脚下阴影，无法安全恢复，请人工复核',stats);
      return finish('unconfirmed','',stats);
    }
    let wideDelta,wideWeight;
    if(recover){
      boxSum(delta,w,h,r);boxSum(weight,w,h,r);
      wideDelta=delta.slice();wideWeight=weight.slice();
      boxSum(wideDelta,w,h,r*2);boxSum(wideWeight,w,h,r*2);
    }
    let restored=0;
    for(let i=0;i<n;i++){
      const p=4*i,y=y0+Math.floor(i/w),dist=after[i]/3;
      // 分离已有的中性半透明投影，保留不透明鞋子及透明衣料。不要给原投影再叠一层黑。
      if(!supplementOnly&&present&&y>=now.bottom-size*.105&&dist>0&&dist<reach*1.4&&dark(b,p)){
        d.set(b.subarray(p,p+4),p);b[p+3]=0;
      }
      if(!recover||!dist||dist>=reach)continue;
      const floor=clamp((y-now.bottom+size*.14)/(size*.055),0,1);
      const fade=floor*clamp(2-2*dist/reach,0,1);
      if(!fade)continue;
      // 旧鞋遮住的窄缝没有直接观测值，连续过渡到周围较大范围的估计。
      const coverage=clamp(weight[i]/(r*r*1.5),0,1);
      const near=delta[i]/Math.max(1,weight[i]);
      const wide=wideDelta[i]/Math.max(r**4,wideWeight[i]);
      const loss=clamp(near*coverage+wide*(1-coverage)-bias-.035,0,.68);
      // 新鞋比旧鞋窄时原鞋内部没有可采样地面，接触带按新轮廓距离衰减。
      const contact=clamp((y-now.bottom+size*.075)/(size*.05),0,1)*
        (.36*Math.exp(-dist/(r*.72))+.16*Math.exp(-dist/(r*2.4)));
      let opacity=Math.round(255*fade*(loss+(1-loss)*contact));
      // 旧工程保留人物像素和手工修改，只补足原图层叠加后仍缺少的暗度。
      if(supplementOnly&&dark(b,p))opacity=Math.round(255*(opacity-b[p+3])/(255-b[p+3]));
      if(opacity>d[p+3]){restored+=(opacity-d[p+3])/255;d[p+3]=opacity}
    }
    if(present&&!supplementOnly)edited.getContext('2d').putImageData(frame,x0,y0);
    ctx.putImageData(out,x0,y0);
    if(recover&&restored>=minMass)
      return finish('recovered','换装结果脚下阴影缺失或偏弱，已按底图恢复，请复核鞋底接触和投影',stats);
    if(!present||supplementOnly)return finish('missing','脚下阴影恢复不足，请人工复核',stats);
    return finish('separated','',stats);
  }

  // 抠图可能漏掉帽沿、发丝、镜腿等细线。沿实际修改附近的旧轮廓向外找，
  // 仅接受原片仍像旧主体、且明显不同于补全背景的连续像素。
  function recoverEdges(scene,clean,a,b,core,revealed,w,h,feather){
    const radius=clamp(Math.round(Math.max(w,h)*.012),6,64);
    const near=distance(core,w,1),source=scene.getContext('2d'),plate=clean.getContext('2d');
    const blocked=new Uint8Array(w*h);
    const directions=[[-1,0],[1,0],[0,-1],[0,1],[-1,-1],[-1,1],[1,1],[1,-1]]
      .map(([dx,dy])=>({dx,step:dy*w+dx}));
    let recovered=0,limited=0;
    // 按条带读取两张底图，避免再持有两份全尺寸 RGBA。
    for(let y0=0;y0<h;y0+=256){
      const top=Math.max(0,y0-radius),end=Math.min(h,y0+256),rows=Math.min(h,end+radius)-top;
      let raw,bg;
      for(let i=y0*w;i<end*w;i++){
        const p=4*i;
        if(near[i]>feather*3||a[p+3]<96)continue;
        const x=i%w;
        for(const {dx,step} of directions){
          if(a[4*(i+step)+3]>=96||x+dx<0||x+dx>=w||i+step<0||i+step>=core.length)continue;
          if(!raw){
            raw=source.getImageData(0,top,w,rows).data;
            bg=plate.getImageData(0,top,w,rows).data;
          }
          for(let d=1;d<=radius;d++){
            const j=i+d*step,q=4*j;
            if(x+dx*d<0||x+dx*d>=w||j<0||j>=core.length||a[q+3]>=96||b[q+3]===255)break;
            const r=4*(j-top*w);
            let contrast=0,span=0;
            for(let c=0;c<3;c++){
              contrast+=Math.abs(raw[r+c]-bg[r+c]);
              span+=Math.abs(a[p+c]-bg[r+c]);
            }
            // 发丝边缘可以是旧前景与背景的混色，但各通道必须服从同一个混合比例。
            const mix=Math.min(1,contrast/Math.max(1,span));
            let error=0;
            for(let c=0;c<3;c++){
              error=Math.max(error,Math.abs(raw[r+c]-bg[r+c]-mix*(a[p+c]-bg[r+c])));
            }
            if(contrast>=66&&span>=66&&error<=32){
              if(d===radius)limited++;
              continue;
            }
            // 找到明确的终点才提交整段。若范围内全是同一颜色，无法证实漏抠。
            for(let k=1;k<d;k++){
              const index=i+k*step;
              if(revealed[index])continue;
              core[index]=revealed[index]=1;
              recovered++;
            }
            break;
          }
        }
      }
      // 补偿蒙版闭合和羽化时也不能盖过邻近的异色遮挡物或隔开的细线。
      if(raw)for(let j=top*w;j<(top+rows)*w;j++){
        if(a[4*j+3]||b[4*j+3]||revealed[j])continue;
        const r=4*(j-top*w);
        if(Math.abs(raw[r]-bg[r])+Math.abs(raw[r+1]-bg[r+1])+Math.abs(raw[r+2]-bg[r+2])>=66)blocked[j]=1;
      }
    }
    return {recovered,limited,blocked};
  }

  function difference(old,edited,regions,w,h,options={}){
    const n=w*h,search=searchMask(regions,w,h),core=new Uint8Array(n);
    const a=pixels(old).data,b=pixels(edited).data;
    const unit=Math.max(w,h)/4000;
    const feather=options.feather??clamp(Math.round(unit*24),2,60);
    const join=options.join??clamp(Math.round(unit*20),1,48);
    let overlap=0,oldCount=0,newCount=0;
    for(let i=0;i<n;i++){
      const p=4*i,aa=a[p+3],ba=b[p+3];
      if(aa>128)oldCount++;
      if(ba>128)newCount++;
      if(aa>128&&ba>128)overlap++;
      if(!aa&&!ba)continue;
      const delta=(Math.abs(a[p]-b[p])+Math.abs(a[p+1]-b[p+1])+Math.abs(a[p+2]-b[p+2]))/3;
      if(Math.abs(aa-ba)<10&&delta*Math.min(aa,ba)/255<14)continue;
      core[i]=1;
    }
    const {inside,extended,outside,drift}=traceChanges(core,search,w,a,b,Math.max(1,Math.round(unit*unit*10)));
    const area=Math.max(oldCount,newCount);
    // 合法的单侧伸缩可能跨过定位边界；整个人物平移则会同时大面积移入和移出。
    const shifted=Math.min(oldCount,newCount)-overlap;
    if(!options.flat&&(overlap<.55*area||shifted>area*.2||drift>area*.08))throw new Error('主体位置或尺寸明显漂移，已保留候选供检查');
    if(!inside)throw new Error('定位部位附近未检测到有效修改，已保留候选');
    const revealed=new Uint8Array(n);
    const {recovered,limited,blocked}=options.scene&&options.clean?
      recoverEdges(options.scene,options.clean,a,b,core,revealed,w,h,feather):{recovered:0,limited:0};
    const alpha=roundedMask(core,w,h,feather,join);
    if(blocked)for(let i=0;i<n;i++)if(blocked[i]&&revealed[i])blocked[i]=0;
    // 背景补偿蒙版覆盖原主体（含阴影），不依赖修后是否仍遮挡，避免原片旧主体透出。
    const background=coverMaskFromPixels(a,w,h,{extra:revealed,blocked});
    const warning=limited?'旧轮廓延伸至补偿边界，请检查发丝、配饰和背景衔接':
      extended>Math.max(inside,area*.05)?'连续变化延伸较远，请审查主体轮廓及投影':
      outside>Math.max((inside+extended)*.5,n*.01)?'已排除远处独立变化，请检查回贴范围':'';
    return {alpha,background,extended,recovered,warning};
  }

  function layerFor(group,role,src,mask,w,h,versions,info,prompt){
    return {
      id:role+'-'+group.key,name:group.subject+(role==='background'?' · 背景补偿':' · 综合修图'),
      type:'image',src,mask,naturalWidth:w,naturalHeight:h,x:0,y:0,scale:1,scaleX:1,scaleY:1,rotation:0,
      opacity:1,visible:true,locked:false,versions,generationInfo:info,generationPrompt:prompt,
      batchCrop:{x:0,y:0,width:w,height:h},batchRole:role,
      batchRegion:{...group,key:role==='background'?group.key+'-background':group.key}
    };
  }

  function compose(group,original,background,result,w,h,scene){
    const edited=normalize(result,'edit',group,background.canvas,w,h,original);
    let diff;
    try{diff=difference(original,edited,group.regions,w,h,{scene,clean:background.canvas})}
    catch(error){throw Object.assign(error,{candidate:result})}
    const layers=[],time=Date.now();
    const compensation=diff.background?maskCanvas(diff.background,w,h):createCanvas(w,h);
    layers.push(layerFor(group,'background',background.src,compensation.toDataURL(),w,h,
      [{src:background.src,label:'完整补全背景',time}],background.info,background.prompt));
    // 补全背景覆盖整个原主体及阴影，主体层需携带未改动的原主体像素和实际修改像素，
    // 否则原主体被背景遮住后，语义范围外的未改动部分会透出补全背景。
    const changeMask=maskCanvas(diff.alpha,w,h),mixed=createCanvas(w,h),mctx=mixed.getContext('2d');
    mctx.drawImage(original,0,0);
    mctx.globalCompositeOperation='destination-out';mctx.drawImage(changeMask,0,0);
    const patched=createCanvas(w,h),pctx=patched.getContext('2d');
    pctx.drawImage(edited,0,0);
    pctx.globalCompositeOperation='destination-in';pctx.drawImage(changeMask,0,0);
    mctx.globalCompositeOperation='lighter';mctx.drawImage(patched,0,0);
    const src=mixed.toDataURL(),fullMask=maskCanvas(new Uint8ClampedArray(w*h).fill(255),w,h).toDataURL(),versions=[
      {src:original.toDataURL(),label:'修前完整主体',time,batchBase:true},
      {src:result.src,label:'AI 原始返回',time,auditOnly:true,generationPrompt:result.prompt,generationInfo:result.info},
      {src,label:'修后完整主体',time,generationPrompt:result.prompt,generationInfo:result.info}
    ];
    const layer=layerFor(group,'subject',src,fullMask,w,h,versions,result.info,result.prompt);
    layer.splitBackgroundId=layers[0].id;
    layer.batchRegion.extendedPixels=diff.extended;
    layer.batchRegion.recoveredPixels=diff.recovered;
    layer.batchWarning=diff.warning;
    layers.push(layer);
    return layers;
  }

  globalThis.AIPhotoBatchSubject={overlap,shadow,shadowKeep,clean,lighting,transparent,validateSubject,retryAlphaOnce,groupEdits,colorEdits,promptFor,normalize,prepareSubject,groundShadow,compose,roundedMask,maskCanvas,coverMask,difference,coverFeather};
}());
