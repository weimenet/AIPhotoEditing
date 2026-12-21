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

  function promptFor(group,step,hasSamplePair=false){
    const target=group.subject+(group.box?'，原图千分位范围[左,上,右,下]为'+JSON.stringify(group.box):'');
    const frame='保持图1整幅画布的尺寸、比例、位置、镜头和透视。不得裁切、居中、缩放整图或添加文字。';
    const transparent='交付独立透明 PNG，保留真实半透明发丝、衣料边缘、接触阴影及投影。主体以外完全透明，禁止棋盘格或白底。若不支持透明通道，只能使用纯洋红 #FF00FF 底色，阴影保留自然浓度。';
    if(step==='background')return frame+'生成干净完整背景，仅移除目标「'+target+'」和它的接触阴影及投影。自然补全被遮挡部分；保留其他物体、前景遮挡、环境光与无关阴影。不得残留目标或其轮廓。';
    if(step==='foreground')return frame+'完整抠出「'+target+'」，人物含头发、面部、衣帽、四肢、穿戴配饰。逐像素保留可见形状纹理，不修图、不补画被其他物体挡住的部分。'+transparent;
    const tasks=new Map();
    for(const r of group.regions){
      const {left,top,right,bottom}=inspectPolygon(r.polygon);
      const area=[left,top,right,bottom].map(v=>Math.round(v*1000)).join(',');
      if(!tasks.has(r.prompt))tasks.set(r.prompt,new Set());
      tasks.get(r.prompt).add('['+area+']');
    }
    const instructions=[...tasks].map(([text,areas])=>[...areas].join('、')+' '+text);
    const reference=hasSamplePair?
      '图2是修前样张，图3是对应的修后样张。只比较图2到图3中与下列规则对应的局部变化，参考操作方向、相对幅度和完成效果。“跟随样张”指相对变化量。若样张与规则冲突，以确认的规则为准。禁止复制样张的人物身份、姿势、视角、构图、背景、服装或绝对轮廓，禁止迁移未列出的改动。':
      '本次无样张，只依据下列规则操作。未给出明确幅度时结合当前主体保守处理。';
    return [
      '图1是唯一编辑底图，内容为已分离的完整主体「'+target+'」。'+frame,
      reference,
      '只执行以下已确认规则，在同一张完整主体上一次完成。保留图1身份、表情、姿势、遮挡关系及未要求改变的纹理与光影。根据图1透视和可见范围调整，侧身不强求左右对称，抬臂不强行拉平肩线。已经达到目标的部位不重复加重，遮挡部分不补画。投影随轮廓自然变化。',
      '图1的千分位坐标（左上右下）仅用于定位，不是裁切边界。轮廓可自然越界，保持与相邻部位的衔接，投影随之调整。同一指令有多个范围时仅应用一次。',
      ...instructions.map((text,i)=>(i+1)+'. '+text),
      '只输出图1修改后的一个完整主体，不输出对照图或拼图。'+transparent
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
  // 只对明确返回指定洋红底的结果去色键；无法可靠分离时留作候选。
  function validateAlpha(canvas,background){
    const {width:w,height:h}=canvas,frame=pixels(canvas),d=frame.data;
    let clear=0,solid=0,key=0,keyBorder=0;
    for(let p=0;p<d.length;p+=4){
      if(d[p+3]<16)clear++;
      if(d[p+3]>224)solid++;
      if(d[p]>242&&d[p+1]<12&&d[p+2]>242){
        key++;
        const i=p/4;
        if(i<w||i>=w*(h-1)||i%w===0||i%w===w-1)keyBorder++;
      }
    }
    const n=w*h;
    if(background){
      if(solid<n*.985)throw new Error('补全背景存在透明空洞');
      return;
    }
    if(!clear&&key>n*.03&&keyBorder>(w+h)*.5){
      for(let p=0;p<d.length;p+=4){
        const spill=Math.min(d[p],d[p+2])-d[p+1];
        if(spill<28||Math.abs(d[p]-d[p+2])>28)continue;
        const a=spill>235?0:255-spill;
        d[p+3]=a;
        if(!a){clear++;continue}
        d[p]=Math.max(0,d[p]-spill)*255/a;
        d[p+1]=d[p+1]*255/a;
        d[p+2]=Math.max(0,d[p+2]-spill)*255/a;
      }
      canvas.getContext('2d').putImageData(frame,0,0);
      solid=n-key;
    }
    if(clear<Math.max(1,n*.001)||solid<Math.max(1,n*.001))throw new Error('未获取可用的透明主体，已保留候选，请检查后重试');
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

  function normalize(result,step,group,reference,w,h,foreground){
    const image=result.image;
    try{
      if(Math.abs(Math.log((image.naturalWidth/image.naturalHeight)/(w/h)))>.08)throw new Error('生成画幅与原图不符');
      const canvas=raster(image,w,h);
      if(step==='foreground'&&group.box&&typeof solveLayerRegistration==='function'){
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
    let translucent=false;
    for(let i=0;i<n;i++){
      if(blocked&&revealed[i])blocked[i]=0;
      // 旧主体覆盖、修后不再完全遮挡的位置，包括变动的半透明投影。
      if(!alpha[i]||!a[4*i+3]||b[4*i+3]===255)continue;
      if(core[i])revealed[i]=1;
      else if(b[4*i+3])translucent=true;
    }
    const background=revealed.includes(1)?roundedMask(revealed,w,h,feather,join):
      translucent?new Uint8ClampedArray(n):null;
    if(background){
      for(let i=0;i<n;i++){
        if(blocked?.[i]){background[i]=0;continue}
        const m=alpha[i]/255,t=b[i*4+3]/255;
        // 透明主体叠加时底图已被顶层衰减 (1-m*t)，避免羽化带重复混合。
        const coverage=m*t<1?255*m*(1-t)/(1-m*t):0;
        // 羽化带内未改变的半透明发丝也需先去掉原片中的同一层，防止叠深。
        background[i]=a[4*i+3]&&t?Math.round(coverage):Math.min(background[i],Math.round(coverage));
      }
    }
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
    const edited=normalize(result,'edit',group,null,w,h);
    let diff;
    try{diff=difference(original,edited,group.regions,w,h,{scene,clean:background.canvas})}
    catch(error){throw Object.assign(error,{candidate:result})}
    const layers=[],time=Date.now();
    const compensation=diff.background?maskCanvas(diff.background,w,h):createCanvas(w,h);
    layers.push(layerFor(group,'background',background.src,compensation.toDataURL(),w,h,
      [{src:background.src,label:'完整补全背景',time}],background.info,background.prompt));
    const src=edited.toDataURL(),versions=[
      {src:original.toDataURL(),label:'修前完整主体',time,batchBase:true},
      {src:result.src,label:'AI 原始返回',time,auditOnly:true,generationPrompt:result.prompt,generationInfo:result.info},
      {src,label:'修后完整主体',time,generationPrompt:result.prompt,generationInfo:result.info}
    ];
    const layer=layerFor(group,'subject',src,maskCanvas(diff.alpha,w,h).toDataURL(),w,h,versions,result.info,result.prompt);
    layer.batchRegion.extendedPixels=diff.extended;
    layer.batchRegion.recoveredPixels=diff.recovered;
    layer.batchWarning=diff.warning;
    layers.push(layer);
    return layers;
  }

  globalThis.AIPhotoBatchSubject={groupEdits,colorEdits,promptFor,normalize,prepareSubject,compose,roundedMask,maskCanvas,difference};
}());
