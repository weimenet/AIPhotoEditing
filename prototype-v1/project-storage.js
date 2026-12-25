/* Portable project data, shared by folder saves, ZIPs and browser recovery. */
(function () {
  'use strict';

  const runtimeKeys=new Set(['_maskCanvas','_maskOut','_maskDirty','_maskVersion']);
  const pointer=path=>'/'+path.map(part=>String(part).replace(/~/g,'~0').replace(/\//g,'~1')).join('/');
  const has=(object,key)=>Object.prototype.hasOwnProperty.call(object,key);

  function copy(value, ancestors=new WeakSet()) {
    if(value===null||typeof value!=='object')return value;
    if(value instanceof Date)return value.toJSON();
    if(ancestors.has(value))throw new Error('项目数据存在循环引用');
    ancestors.add(value);
    try{
      if(Array.isArray(value))return value.map(entry=>copy(entry,ancestors));
      const proto=Object.getPrototypeOf(value);
      if(proto!==Object.prototype&&proto!==null)throw new Error('项目包含未注册的运行时对象');
      return Object.fromEntries(Object.entries(value).filter(([key,entry])=>
        !runtimeKeys.has(key)&&entry!==undefined&&typeof entry!=='function'&&typeof entry!=='symbol'
      ).map(([key,entry])=>[key,copy(entry,ancestors)]));
    }finally{ancestors.delete(value)}
  }

  function equal(a,b) {
    if(a===b)return true;
    if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
    const keys=Object.keys(a);
    return keys.length===Object.keys(b).length&&keys.every(key=>has(b,key)&&equal(a[key],b[key]));
  }

  async function mapStrings(value,visit,path=[],parent=null) {
    if(typeof value==='string')return visit(value,path,parent);
    if(!value||typeof value!=='object')return value;
    if(Array.isArray(value)){
      const mapped=[];
      for(let index=0;index<value.length;index++)mapped.push(await mapStrings(value[index],visit,[...path,index],value));
      return mapped;
    }
    const mapped=[];
    for(const [key,entry] of Object.entries(value))mapped.push([key,await mapStrings(entry,visit,[...path,key],value)]);
    return Object.fromEntries(mapped);
  }

  function hint(path,parent,{generated,references}) {
    const key=path.at(-1);
    if(key==='originalSrc'&&(path.length===2||path.at(-2)==='before'||path.at(-2)==='after')){
      return {folder:'',stem:'原图',extension:''};
    }
    if(path.at(-3)==='references'&&(key==='src'||typeof key==='number')){
      const name=parent?.name||'参考图 '+(Number(path.at(-2))+1);
      return {folder:references,stem:name.replace(/\.[^.]+$/,''),extension:name.match(/\.([a-z\d]+)$/i)?.[1]||''};
    }
    if(path.at(-2)==='references'&&typeof key==='number'){
      return {folder:references,stem:'参考图 '+(key+1),extension:''};
    }
    if(key==='mask'&&path.at(-3)==='versions'){
      return {folder:generated,stem:'生成版本 '+(Number(path.at(-2))+1)+' · 蒙版',extension:''}
    }
    if(key==='mask')return {folder:generated,stem:(parent?.name||'图层')+' · 蒙版',extension:''};
    if(key==='src' && parent?.name)return {folder:generated,stem:parent.name,extension:''};
    if(key==='src' && path.at(-3)==='versions'){
      return {folder:generated,stem:'生成版本 '+(Number(path.at(-2))+1),extension:''};
    }
    return {folder:generated,stem:typeof key==='string'&&key!=='src'?key:'素材',extension:''};
  }

  async function encode(snapshot, config) {
    const {existing=new Map(),previousAssets={},isAsset,describe,stem,format,version}=config;
    const writes=new Map(),assets=Object.create(null),sources=new Map(),byHash=new Map(),assetRefs=[];
    const allocated=new Set();
    for(const [path,metadata] of Object.entries(previousAssets)){
      if(metadata?.hash && existing.get(path.toLowerCase())===path&&!byHash.has(metadata.hash)){
        byHash.set(metadata.hash,path);
      }
    }

    const encoded=await mapStrings(snapshot,async(value,path,parent)=>{
      let target=sources.get(value);
      if(!target){
        if(!isAsset(value))return value;
        const {blob,extension,hash,mime}=await describe(value);
        const preferred=hint(path,parent,config);
        const normalized=({jpeg:'jpg',jpe:'jpg',tiff:'tif'})[preferred.extension.toLowerCase()]||preferred.extension.toLowerCase();
        const suffix=normalized===extension?preferred.extension:extension;
        const prefix=(preferred.folder?preferred.folder+'/':'')+stem(preferred.stem);
        const sameBytes=hash&&byHash.get(hash);
        // Prefer the original/reference naming slot; reuse other already committed assets by content.
        if(sameBytes&&preferred.folder===config.generated&&sameBytes.startsWith(config.generated+'/')){
          target=sameBytes;
        }else{
          for(let index=1;!target;index++){
            const candidate=prefix+(index>1?' ('+index+')':'')+'.'+suffix, folded=candidate.toLowerCase();
            const old=existing.get(folded);
            if(allocated.has(folded))continue;
            if(old){
              if(hash&&previousAssets[old]?.hash===hash)target=old;
            }else{
              target=candidate;
              writes.set(target,blob);
            }
          }
        }
        allocated.add(target.toLowerCase());
        assets[target]={hash,mime};
        if(hash&&!byHash.has(hash))byHash.set(hash,target);
        sources.set(value,target);
      }
      assetRefs.push(pointer(path));
      return target;
    });
    return {writes,manifest:{...encoded,format,version,storage:'files',assets,assetRefs}};
  }

  function legacyReferences(manifest) {
    const refs=[];
    function scanState(project,path) {
      if(!project||!Array.isArray(project.layers))throw new Error('项目图层数据无效');
      function scanLayers(layers,prefix) {
        layers.forEach((layer,index)=>{
          const at=[...prefix,index];
          for(const key of ['src','mask'])if(layer[key])refs.push(pointer([...at,key]));
          (layer.versions||[]).forEach((version,index)=>{
            if(version.src)refs.push(pointer([...at,'versions',index,'src']));
            if(version.mask)refs.push(pointer([...at,'versions',index,'mask']));
          });
          if(layer.children)scanLayers(layer.children,[...at,'children']);
        });
      }
      if(project.originalSrc)refs.push(pointer([...path,'originalSrc']));
      (project.references||[]).forEach((reference,index)=>{
        if(typeof reference==='string')refs.push(pointer([...path,'references',index]));
        else if(reference.src)refs.push(pointer([...path,'references',index,'src']));
      });
      scanLayers(project.layers,[...path,'layers']);
    }
    scanState(manifest.project,['project']);
    (manifest.undo?.entries||[]).forEach((entry,index)=>{
      scanState(entry.before,['undo','entries',index,'before']);
      scanState(entry.after,['undo','entries',index,'after']);
    });
    return refs;
  }

  async function decode(manifest,readAsset,{format,version,pathParts,mimes,generated,references,toDataUrl}) {
    if(manifest?.format!==format||manifest.version!==version||manifest.storage!=='files'||
      !manifest.assets||!Array.isArray(manifest.project?.layers)){
      throw new Error('不是有效的 AI 图层项目文件');
    }
    const pointerList=manifest.assetRefs??legacyReferences(manifest);
    if(!Array.isArray(pointerList)||pointerList.some(value=>typeof value!=='string'||!value.startsWith('/'))){
      throw new Error('项目素材索引无效');
    }
    const assetRefs=new Set(pointerList),memo=new Map();
    const {assets,assetRefs:_assetRefs, ...body}=manifest;
    async function getImage(path) {
      if(memo.has(path))return memo.get(path);
      const parts=pathParts(path);
      if(parts.length>2||parts.length===2&&![generated,references].includes(parts[0])||
        !has(assets,path)||!mimes.includes(assets[path]?.mime)){
        throw new Error('项目素材路径无效：'+path);
      }
      const loaded=Promise.resolve(readAsset(path)).then(blob=>toDataUrl(new Blob([blob],{type:assets[path].mime})));
      memo.set(path,loaded);
      return loaded;
    }
    const decoded=await mapStrings(body,(value,path)=>{
      if(assetRefs.delete(pointer(path)))return getImage(value);
      return value;
    });
    if(assetRefs.size)throw new Error('项目素材索引缺少对应字段');
    const entries=(decoded.undo?.entries||[]).slice(-40);
    return {...decoded,undo:{entries,cursor:Math.max(0,(decoded.undo?.cursor??entries.length)-
      Math.max(0,(decoded.undo?.entries?.length||0)-entries.length))}};
  }

  const validLayerId=id=>typeof id==='string'&&/^[\w-]+$/.test(id);

  // 旧版批量修图检查点把文件名直接拼进图层 id（如 original-001-样图 (1)），
  // 复查这些工程时把不合法的图层 id 稳定替换为合法字符，并同步更新项目内的图层引用。
  function repairLayerIds(project) {
    if(!project||typeof project!=='object'||!Array.isArray(project.layers))return project;
    const map=new Map(),used=new Set();
    const collect=layers=>{
      for(const layer of layers||[]){
        if(layer&&validLayerId(layer.id))used.add(layer.id);
        if(layer?.children)collect(layer.children);
      }
    };
    collect(project.layers);
    const replace=id=>{
      if(typeof id!=='string'||validLayerId(id))return id;
      if(map.has(id))return map.get(id);
      let hash=2166136261;
      for(let index=0;index<id.length;index++){hash^=id.charCodeAt(index);hash=Math.imul(hash,16777619)}
      const stem=id.replace(/[^\w-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,48)||'layer';
      const tail=(hash>>>0).toString(36);
      let next=stem+'-'+tail;
      for(let suffix=2;used.has(next);suffix++)next=stem+'-'+tail+'-'+suffix;
      map.set(id,next);used.add(next);
      return next;
    };
    const rewrite=layers=>{
      for(const layer of layers||[]){
        if(!layer||typeof layer!=='object')continue;
        layer.id=replace(layer.id);
        if(typeof layer.clipTarget==='string')layer.clipTarget=replace(layer.clipTarget);
        if(layer.children)rewrite(layer.children);
      }
    };
    rewrite(project.layers);
    if(map.size){
      if(Array.isArray(project.selectedLayerIds))project.selectedLayerIds=project.selectedLayerIds.map(id=>map.get(id)??id);
      if(Array.isArray(project.collapsedGroups))project.collapsedGroups=project.collapsedGroups.map(id=>map.get(id)??id);
    }
    return project;
  }

  globalThis.AIPhotoProjectStorage={copy,equal,encode,decode,repairLayerIds};
}());
