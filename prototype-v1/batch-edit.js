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
    // Context is visible to the model. Only the polygon is written back.
    const pad = generate ? clamp(Math.ceil(Math.min(wide, tall)*.16), 12, 144) : 2;
    const x = Math.max(0, Math.floor(bounds.left*width)-pad);
    const y = Math.max(0, Math.floor(bounds.top*height)-pad);
    return {
      x, y,
      width: Math.min(width, Math.ceil(bounds.right*width)+pad)-x,
      height: Math.min(height, Math.ceil(bounds.bottom*height)+pad)-y
    };
  }

  function regionMask(points, crop, width, height, feather) {
    const hard = createCanvas(crop.width, crop.height), ctx = hard.getContext('2d');
    ctx.beginPath();
    points.forEach(({x,y}, index) => ctx[index ? 'lineTo' : 'moveTo'](x*width-crop.x, y*height-crop.y));
    ctx.closePath();
    ctx.fillStyle = '#fff';
    ctx.fill();
    if (!feather) return hard;
    const soft = createCanvas(crop.width, crop.height), sx = soft.getContext('2d');
    sx.filter = 'blur('+feather+'px)';
    sx.drawImage(hard, 0, 0);
    sx.filter = 'none';
    sx.globalCompositeOperation = 'destination-in';
    sx.drawImage(hard, 0, 0);
    return soft;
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

  function borderDifference(source, output, mask) {
    const width = Math.min(96,source.width), height = Math.max(1,Math.round(source.height*width/source.width));
    const read = image => {
      const canvas = createCanvas(width,height), ctx = canvas.getContext('2d');
      ctx.drawImage(image,0,0,width,height);
      return ctx.getImageData(0,0,width,height).data;
    };
    const input = read(source), result = read(output), alpha = read(mask);
    let sum=0, count=0;
    for (let i=0; i<input.length; i+=4) {
      if (alpha[i+3] || input[i+3]<250 || result[i+3]<250) continue;
      sum+=Math.abs(input[i]-result[i])+Math.abs(input[i+1]-result[i+1])+Math.abs(input[i+2]-result[i+2]);
      count+=3;
    }
    return count>=60 ? sum/count : 0;
  }

  function modelFrame(input) {
    const ratios=[[1,1],[4,3],[3,4],[16,9],[9,16]];
    const aspect=input.width/input.height;
    const [rw,rh]=ratios.reduce((best,ratio)=>Math.abs(Math.log(aspect/(ratio[0]/ratio[1])))<
      Math.abs(Math.log(aspect/(best[0]/best[1])))?ratio:best);
    const fit=Math.min(1,cropLimit/Math.max(input.width,input.height));
    const unit=Math.min(Math.floor(cropLimit/Math.max(rw,rh)),
      Math.max(1,Math.ceil(Math.max(input.width/rw,input.height/rh)*fit)));
    const frame=createCanvas(rw*unit,rh*unit), ctx=frame.getContext('2d');
    const scale=Math.min(1,frame.width/input.width,frame.height/input.height);
    const width=Math.max(1,Math.round(input.width*scale)),height=Math.max(1,Math.round(input.height*scale));
    const x=Math.floor((frame.width-width)/2),y=Math.floor((frame.height-height)/2);
    ctx.fillStyle='#fff';ctx.fillRect(0,0,frame.width,frame.height);
    // Extend edge pixels into the provider's aspect-ratio padding.
    ctx.drawImage(input,x,y,width,height);
    if(x)ctx.drawImage(input,0,0,1,input.height,0,y,x,height);
    if(frame.width>x+width)ctx.drawImage(input,input.width-1,0,1,input.height,x+width,y,frame.width-x-width,height);
    if(y)ctx.drawImage(frame,0,y,frame.width,1,0,0,frame.width,y);
    if(frame.height>y+height)ctx.drawImage(frame,0,y+height-1,frame.width,1,0,y+height,frame.width,frame.height-y-height);
    return {frame,x,y,width,height,aspectRatio:rw+':'+rh};
  }

  async function makePatch(base, edit, {generate,references=[]}) {
    const {width,height} = sizeOf(base);
    const crop = regionCrop(edit.polygon,width,height,edit.method==='generate');
    const input = createCanvas(crop.width,crop.height);
    input.getContext('2d').drawImage(base,crop.x,crop.y,crop.width,crop.height,0,0,crop.width,crop.height);
    // Feather into the editable area only. Alpha outside the polygon is zero.
    const feather = edit.scope==='global'?0:clamp(Math.round(Math.min(crop.width,crop.height)/100),1,8);
    const mask = regionMask(edit.polygon,crop,width,height,feather);
    let output, info, prompt, warning, raw, rawSize;
    if (edit.method==='generate') {
      const fitted = modelFrame(input), {frame,x,y}=fitted;
      const result = await generate({
        edit, crop, source: frame.toDataURL('image/jpeg',.94),aspectRatio:fitted.aspectRatio,references,
        outline: edit.polygon.map(({x,y}) => ({
          x: Math.round((fitted.x+(x*width-crop.x)/crop.width*fitted.width)/frame.width*1000)/1000,
          y: Math.round((fitted.y+(y*height-crop.y)/crop.height*fitted.height)/frame.height*1000)/1000
        }))
      });
      const {image} = result;
      const size = sizeOf(image);
      info = result.info; prompt = result.prompt; raw = result.src; rawSize=size;
      const aspectError = Math.abs(Math.log((size.width/size.height)/(frame.width/frame.height)));
      if (!Number.isFinite(aspectError) || aspectError>.16) {
        throw Object.assign(new Error('生成图构图比例变化过大，已保留候选图供查看'), {candidate:result});
      }
      output = createCanvas(crop.width,crop.height);
      const sx=size.width/frame.width,sy=size.height/frame.height;
      output.getContext('2d').drawImage(image,x*sx,y*sy,fitted.width*sx,fitted.height*sy,0,0,crop.width,crop.height);
      if (borderDifference(input,output,mask)>37) warning='生成图的参照边缘变化较大，请检查位置和接缝';
    } else {
      output = adjustColor(input,mask,edit);
      info = {method:edit.method,time:new Date().toISOString()};
      prompt = edit.prompt;
    }
    return {crop, input, output, mask, raw, rawSize, info, prompt, warning};
  }

  function patchLayer(patch, edit, width, height, id) {
    const {crop, input, output, mask, info, prompt, raw, rawSize} = patch;
    const original = input.toDataURL('image/png'), result = output.toDataURL('image/png');
    const time = Date.now(), scale = crop.width/width;
    const versions = [{src:original,label:'处理前裁片',time,batchBase:true,naturalWidth:crop.width,naturalHeight:crop.height}];
    if (raw && raw!==result) versions.push({
      src:raw,label:'AI 原始返回',time,auditOnly:true,generationPrompt:prompt,generationInfo:info,
      naturalWidth:rawSize.width,naturalHeight:rawSize.height
    });
    versions.push({
      src:result,label:edit.method==='generate'?'回贴版本':'调色版本',time,generationPrompt:prompt,generationInfo:info,
      naturalWidth:crop.width,naturalHeight:crop.height,
      ...(edit.method==='generate'?{}:{batchColor:{lightness:edit.lightness,a:edit.a,b:edit.b,targetColor:edit.targetColor}})
    });
    return {
      id, name:edit.label, type:'image', src:result, mask:mask.toDataURL('image/png'),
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
    const [image,mask] = await Promise.all([loadImage(layer.src),loadImage(layer.mask)]);
    ctx.drawImage(image,0,0,width,height);
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(mask,0,0,width,height);
    destination.getContext('2d').drawImage(patch,x,y);
  }

  async function exportReview(destination,original) {
    return AIPhotoPngMetadata.inherit(await canvasBlob(destination),original);
  }

  // Jobs are independent. A failure writes its checkpoint and leaves other jobs runnable.
  async function runQueue(items, eligible, execute, {changed, cancelled = () => false}) {
    for (const item of items) {
      if (cancelled()) break;
      if (!eligible(item)) continue;
      try { await execute(item); }
      catch (error) {
        item.status='error';
        item.error=error?.message||String(error);
      }
      await changed(item);
    }
  }

  globalThis.AIPhotoBatchEdit = {
    createCanvas, loadImage, canvasBlob, preview, inspectPolygon, regionCrop,
    sampleReferenceColor, makePatch, patchLayer, applyPatch, exportReview, recolor, runQueue
  };
}());
