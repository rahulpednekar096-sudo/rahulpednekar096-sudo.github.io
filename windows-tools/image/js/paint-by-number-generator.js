/*
 * RDroid Apps - Paint by Number Artwork Generator
 * Edge-aware colour quantisation + connected-component region generation.
 * PBNR v1 binary output is compatible with the Android RegionMapReader.
 * All pixels, including the complete background and image edges, are paintable.
 */
(() => {
'use strict';
const $ = id => document.getElementById(id);
const state = { file:null, source:null, labels:null, regions:null, palette:null, regionCount:0, width:0, height:0, view:'number', imageBlob:null, regionsBlob:null, paletteText:null };
const status = s => { $('pbnStatus').textContent = s; };
const progress = (v,s) => { $('pbnProgress').hidden=false; $('pbnProgressBar').style.width=v+'%'; if(s) status(s); };
const clamp = (v,a,b) => Math.max(a,Math.min(b,v));
const hex = c => '#'+c.map(v=>Math.round(v).toString(16).padStart(2,'0')).join('').toUpperCase();
const yieldUI = () => new Promise(resolve => setTimeout(resolve, 0));

$('pbnColors').addEventListener('input',()=> $('pbnColorValue').textContent=$('pbnColors').value);
$('pbnMin').addEventListener('input',()=> $('pbnMinValue').textContent=$('pbnMin').value);
$('pbnQuality').addEventListener('input',()=> $('pbnQualityValue').textContent=$('pbnQuality').value+'%');

function setFile(file) {
  if(!file) return;
  if(!/^image\/(jpeg|png|webp)$/.test(file.type)){status('Please choose a JPG, PNG or WebP image.');return;}
  if(file.size>20*1024*1024){status('Image is larger than 20 MB.');return;}
  state.file=file; state.source=null; state.labels=null; state.regions=null; state.palette=null;
  $('pbnFileMeta').textContent=file.name+' · '+(file.size/1048576).toFixed(2)+' MB';
  $('pbnGenerate').disabled=false; $('pbnResults').hidden=true; $('pbnDownload').disabled=true; $('pbnDownloadCatalog').disabled=true;
  status('Image selected. Recommended starting point: 24–30 palette colours and 180–300 px minimum region area.');
}
$('pbnFile').addEventListener('change',e=>setFile(e.target.files[0]));
const drop=$('pbnDrop');
['dragenter','dragover'].forEach(n=>drop.addEventListener(n,e=>{e.preventDefault();drop.classList.add('dragging');}));
['dragleave','drop'].forEach(n=>drop.addEventListener(n,e=>{e.preventDefault();drop.classList.remove('dragging');}));
drop.addEventListener('drop',e=>setFile(e.dataTransfer.files[0]));

// sRGB -> CIE Lab, used for perceptually better colour clustering.
function rgbToLab(r,g,b){
  const lin=v=>{v/=255;return v<=0.04045?v/12.92:Math.pow((v+0.055)/1.055,2.4);};
  r=lin(r);g=lin(g);b=lin(b);
  let x=(r*.4124564+g*.3575761+b*.1804375)/.95047;
  let y=(r*.2126729+g*.7151522+b*.0721750);
  let z=(r*.0193339+g*.1191920+b*.9503041)/1.08883;
  const f=v=>v>0.0088564517?Math.cbrt(v):(7.787037*v+16/116);
  x=f(x);y=f(y);z=f(z);
  return [116*y-16,500*(x-y),200*(y-z)];
}
const labDist2=(a,b)=>{const x=a[0]-b[0],y=a[1]-b[1],z=a[2]-b[2];return x*x+y*y+z*z;};
function labToRgb(L,a,b){
  let y=(L+16)/116,x=a/500+y,z=y-b/200;
  const fin=v=>{const c=v*v*v;return c>0.0088564517?c:(v-16/116)/7.787037;};
  x=fin(x)*.95047;y=fin(y);z=fin(z)*1.08883;
  const r=x*3.2404542+y*-1.5371385+z*-.4985314;
  const g=x*-.9692660+y*1.8760108+z*.0415560;
  const bl=x*.0556434+y*-.2040259+z*1.0572252;
  const enc=v=>255*clamp(v<=.0031308?12.92*v:1.055*Math.pow(Math.max(0,v),1/2.4)-.055,0,1);
  return [enc(r),enc(g),enc(bl)].map(Math.round);
}

function quantizeLab(data,k){
  const n=data.length/4, labs=new Float32Array(n*3), sample=[];
  for(let i=0;i<n;i++){
    const p=i*4,lab=rgbToLab(data[p],data[p+1],data[p+2]);
    labs[i*3]=lab[0];labs[i*3+1]=lab[1];labs[i*3+2]=lab[2];
  }
  const stride=Math.max(1,Math.floor(n/24000));
  for(let i=0;i<n;i+=stride) sample.push([labs[i*3],labs[i*3+1],labs[i*3+2]]);
  // Deterministic farthest-point initialisation reduces unstable palette starts.
  const centers=[sample[Math.floor(sample.length/2)].slice()];
  while(centers.length<k){let best=null,bestD=-1;for(let j=0;j<sample.length;j+=Math.max(1,Math.floor(sample.length/7000))){const p=sample[j];let d=Infinity;for(const c of centers)d=Math.min(d,labDist2(p,c));if(d>bestD){bestD=d;best=p;}}centers.push(best.slice());}
  const assignments=new Uint8Array(sample.length);
  for(let iter=0;iter<9;iter++){
    const sums=Array.from({length:k},()=>[0,0,0,0]);
    for(let i=0;i<sample.length;i++){const p=sample[i];let bi=0,bd=Infinity;for(let c=0;c<k;c++){const d=labDist2(p,centers[c]);if(d<bd){bd=d;bi=c;}}assignments[i]=bi;const s=sums[bi];s[0]+=p[0];s[1]+=p[1];s[2]+=p[2];s[3]++;}
    for(let c=0;c<k;c++)if(sums[c][3])centers[c]=sums[c].slice(0,3).map(v=>v/sums[c][3]);
  }
  const q=new Uint8Array(n);
  for(let i=0;i<n;i++){const p=[labs[i*3],labs[i*3+1],labs[i*3+2]];let bi=0,bd=Infinity;for(let c=0;c<k;c++){const d=labDist2(p,centers[c]);if(d<bd){bd=d;bi=c;}}q[i]=bi;}
  return {q,centers,labs};
}

function connectedComponents(q,w,h,k){
  const n=q.length, labels=new Int32Array(n), queue=new Int32Array(n), sizes=[0], colors=[0];let count=0;
  for(let start=0;start<n;start++){
    if(labels[start])continue;
    const id=++count,col=q[start];let head=0,tail=0;queue[tail++]=start;labels[start]=id;
    while(head<tail){const p=queue[head++],x=p%w,y=(p/w)|0;
      if(x>0){const a=p-1;if(!labels[a]&&q[a]===col){labels[a]=id;queue[tail++]=a;}}
      if(x<w-1){const a=p+1;if(!labels[a]&&q[a]===col){labels[a]=id;queue[tail++]=a;}}
      if(y>0){const a=p-w;if(!labels[a]&&q[a]===col){labels[a]=id;queue[tail++]=a;}}
      if(y<h-1){const a=p+w;if(!labels[a]&&q[a]===col){labels[a]=id;queue[tail++]=a;}}
    }
    sizes[id]=tail;colors[id]=col;
  }
  return {labels,count,sizes,colors};
}

// Merge undersized components into the most compatible adjacent component.
// Compatibility considers perceptual colour distance and shared boundary length.
function mergeSmallRegions(comp,w,h,minArea,centers){
  let labels=comp.labels,count=comp.count,passes=0;
  while(passes<6){
    const sizes=new Uint32Array(count+1), sums=Array.from({length:count+1},()=>[0,0,0]);
    for(let p=0;p<labels.length;p++){const id=labels[p];sizes[id]++;const c=centers[comp.colors[id]];sums[id][0]+=c[0];sums[id][1]+=c[1];sums[id][2]+=c[2];}
    const adj=Array.from({length:count+1},()=>new Map());
    const add=(a,b,edge)=>{if(a===b)return;let v=adj[a].get(b);if(!v){v=[0,0];adj[a].set(b,v);}v[0]++;v[1]+=edge;};
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=y*w+x,a=labels[p];if(x+1<w){const b=labels[p+1];if(a!==b)add(a,b,0);}if(y+1<h){const b=labels[p+w];if(a!==b)add(a,b,0);}}
    const small=[];for(let id=1;id<=count;id++)if(sizes[id]>0&&sizes[id]<minArea)small.push(id);
    if(!small.length)break;
    small.sort((a,b)=>sizes[a]-sizes[b]);
    const parent=new Int32Array(count+1);for(let i=1;i<=count;i++)parent[i]=i;
    const find=x=>{let r=x;while(parent[r]!==r)r=parent[r];while(parent[x]!==x){const t=parent[x];parent[x]=r;x=t;}return r;};
    let merged=0;
    for(const id0 of small){const id=find(id0);if(id!==id0)continue;let best=0,bestScore=Infinity;
      for(const [other0,bound] of adj[id]){const other=find(other0);if(other===id||!sizes[other])continue;
        const ca=sums[id].map(v=>v/sizes[id]),cb=sums[other].map(v=>v/sizes[other]);
        const dist=Math.sqrt(labDist2(ca,cb));
        // Prefer a close colour and a long shared edge; avoid arbitrary merges.
        const score=dist/(1+Math.log1p(bound[0])*1.8);
        if(score<bestScore){bestScore=score;best=other;}
      }
      if(best){parent[id]=best;merged++;}
    }
    if(!merged)break;
    const remap=new Map(),out=new Int32Array(labels.length);let next=0;
    for(let p=0;p<labels.length;p++){const root=find(labels[p]);let id=remap.get(root);if(!id){id=++next;remap.set(root,id);}out[p]=id;}
    const newColors=new Uint8Array(next+1);for(const [root,id] of remap)newColors[id]=comp.colors[root];
    labels=out;count=next;comp={...comp,colors:newColors};passes++;
  }
  // Compact IDs and count final region sizes.
  const remap=new Map(),out=new Uint32Array(labels.length),colors=[0],sizes=[0];let finalCount=0;
  for(let p=0;p<labels.length;p++){const old=labels[p];let id=remap.get(old);if(!id){id=++finalCount;remap.set(old,id);colors[id]=comp.colors[old];sizes[id]=0;}out[p]=id;sizes[id]++;}
  return {labels:out,count:finalCount,colors,sizes};
}

function makeRegionFile(labels,w,h,regionCount,regionColors){
  const useShort=regionCount<=65535,bytesPer=useShort?2:4;
  const buffer=new ArrayBuffer(24+regionCount*8+labels.length*bytesPer),v=new DataView(buffer);let o=0;
  v.setUint32(o,0x50424E52,false);o+=4;v.setUint32(o,1,false);o+=4;v.setUint32(o,w,false);o+=4;v.setUint32(o,h,false);o+=4;v.setUint32(o,regionCount,false);o+=4;v.setUint32(o,useShort?1:2,false);o+=4;
  for(let id=1;id<=regionCount;id++){v.setUint32(o,id,false);o+=4;v.setUint32(o,regionColors[id]+1,false);o+=4;}
  for(let i=0;i<labels.length;i++){if(useShort){v.setUint16(o,labels[i],false);o+=2;}else{v.setUint32(o,labels[i],false);o+=4;}}
  return new Blob([buffer],{type:'application/octet-stream'});
}

function draw(view){
  if(!state.labels)return;const c=$('pbnCanvas'),ctx=c.getContext('2d');c.width=state.width;c.height=state.height;
  const n=state.width*state.height,img=ctx.createImageData(state.width,state.height),d=img.data;
  for(let p=0;p<n;p++){const i=p*4,id=state.labels[p],col=state.palette[state.regions.colors[id]].rgb;
    if(view==='original'){d[i]=state.source[i];d[i+1]=state.source[i+1];d[i+2]=state.source[i+2];}
    else if(view==='color'){d[i]=col[0];d[i+1]=col[1];d[i+2]=col[2];}
    else{d[i]=255;d[i+1]=255;d[i+2]=255;}d[i+3]=255;
  }
  ctx.putImageData(img,0,0);
  if(view!=='number')return;
  // Draw each region boundary once, using a dark, clean 1 px outline.
  ctx.fillStyle='#151515';const boundary=new Uint8Array(n);
  for(let y=0;y<state.height;y++)for(let x=0;x<state.width;x++){const p=y*state.width+x,id=state.labels[p];if((x&&state.labels[p-1]!==id)||(x+1<state.width&&state.labels[p+1]!==id)||(y&&state.labels[p-state.width]!==id)||(y+1<state.height&&state.labels[p+state.width]!==id))boundary[p]=1;}
  const bd=ctx.createImageData(state.width,state.height);for(let p=0;p<n;p++)if(boundary[p]){const i=p*4;bd.data[i]=24;bd.data[i+1]=24;bd.data[i+2]=24;bd.data[i+3]=255;}ctx.putImageData(bd,0,0);
  // Find a real interior pixel nearest the region centroid for number placement.
  const stats=Array.from({length:state.regionCount+1},()=>({x:0,y:0,n:0,minX:1e9,minY:1e9,maxX:-1,maxY:-1}));
  for(let p=0;p<n;p++){const s=stats[state.labels[p]],x=p%state.width,y=(p/state.width)|0;s.x+=x;s.y+=y;s.n++;if(x<s.minX)s.minX=x;if(x>s.maxX)s.maxX=x;if(y<s.minY)s.minY=y;if(y>s.maxY)s.maxY=y;}
  ctx.fillStyle='#111';ctx.textAlign='center';ctx.textBaseline='middle';
  for(let id=1;id<=state.regionCount;id++){const s=stats[id];if(s.n<Math.max(90,+$('pbnMin').value*.55))continue;const cx=s.x/s.n,cy=s.y/s.n;let best=-1,bdist=Infinity;
    const pad=1;for(let y=Math.max(0,Math.floor(cy)-12);y<=Math.min(state.height-1,Math.ceil(cy)+12);y++)for(let x=Math.max(0,Math.floor(cx)-12);x<=Math.min(state.width-1,Math.ceil(cx)+12);x++){const p=y*state.width+x;if(state.labels[p]!==id)continue;const d2=(x-cx)*(x-cx)+(y-cy)*(y-cy);if(d2<bdist){bdist=d2;best=p;}}
    if(best<0)continue;const x=best%state.width,y=(best/state.width)|0;const span=Math.min(s.maxX-s.minX+1,s.maxY-s.minY+1);const size=clamp(Math.min(Math.sqrt(s.n)*.20,span*.52),7,13);ctx.font='bold '+size+'px Arial';ctx.lineWidth=2;ctx.strokeStyle='rgba(255,255,255,.9)';const label=String(state.regions.colors[id]+1);ctx.strokeText(label,x,y);ctx.fillText(label,x,y);
  }
}

function renderPalette(){const box=$('pbnPalette');box.innerHTML='';state.palette.forEach(p=>{const el=document.createElement('span');el.className='pbn-swatch';const sw=document.createElement('i');sw.style.background=p.hex;el.append(sw,document.createTextNode(p.number+' '+p.hex));box.append(el);});}
async function generate(){
  if(!state.file)return;
  try{
    $('pbnGenerate').disabled=true;$('pbnDownload').disabled=true;$('pbnDownloadCatalog').disabled=true;
    progress(3,'Loading original image…');const url=URL.createObjectURL(state.file);const im=new Image();
    await new Promise((res,rej)=>{im.onload=res;im.onerror=rej;im.src=url;});
    const maxW=+$('pbnWidth').value,scale=Math.min(1,maxW/im.naturalWidth,1600/im.naturalHeight);
    const w=Math.max(1,Math.round(im.naturalWidth*scale)),h=Math.max(1,Math.round(im.naturalHeight*scale));
    if(w*h>2500000)throw Error('Image is too large after resizing. Choose a smaller maximum width.');
    const c=document.createElement('canvas');c.width=w;c.height=h;const ctx=c.getContext('2d',{willReadFrequently:true});ctx.drawImage(im,0,0,w,h);URL.revokeObjectURL(url);
    const raw=ctx.getImageData(0,0,w,h);state.source=new Uint8ClampedArray(raw.data);state.width=w;state.height=h;
    progress(14,'Analysing colours in perceptual Lab colour space…');await yieldUI();
    const quant=quantizeLab(raw.data,+$('pbnColors').value);
    progress(45,'Preserving connected shapes and finding regions…');await yieldUI();
    const components=connectedComponents(quant.q,w,h,+$('pbnColors').value);
    progress(65,'Merging tiny regions while respecting neighbouring colours…');await yieldUI();
    const regions=mergeSmallRegions(components,w,h,+$('pbnMin').value,quant.centers);
    if(regions.count>65535)throw Error('More than 65,535 regions were generated. Increase minimum region area or reduce maximum width.');
    if(regions.labels.some(v=>v===0))throw Error('Validation failed: some pixels do not have a paintable region.');
    state.labels=regions.labels;state.regions=regions;state.regionCount=regions.count;
    // Palette entries are generated from Lab centres and use the Android schema: number + hex.
    state.palette=quant.centers.map((lab,i)=>({number:i+1,hex:hex(labToRgb(lab[0],lab[1],lab[2])),rgb:labToRgb(lab[0],lab[1],lab[2])}));
    state.paletteText=JSON.stringify({version:1,colors:state.palette.map(p=>({number:p.number,hex:p.hex}))},null,2);
    progress(83,'Encoding WebP image and Android PBNR region map…');await yieldUI();
    state.imageBlob=await new Promise((res,rej)=>c.toBlob(b=>b?res(b):rej(Error('WebP encoding failed.')),'image/webp',+$('pbnQuality').value/100));
    state.regionsBlob=makeRegionFile(state.labels,w,h,state.regionCount,regions.colors);
    const id=$('pbnId').value.trim();if(!/^[a-zA-Z0-9_-]{1,60}$/.test(id))throw Error('Artwork ID may contain only letters, numbers, underscore and hyphen.');
    $('pbnOutImage').textContent=id+'.webp';$('pbnOutPalette').textContent=id+'.json';$('pbnOutRegions').textContent=id+'.regions';
    $('pbnStats').innerHTML='';[['Image size',w+' × '+h],['Regions',state.regionCount.toLocaleString()],['Palette colors',state.palette.length],['Paintable pixels',(w*h).toLocaleString()],['Non-paintable pixels','0'],['Smallest region',Math.min(...regions.sizes.slice(1))+' px']].forEach(([a,b])=>{const d=document.createElement('div');d.className='pbn-stat';d.textContent=a+': '+b;$('pbnStats').append(d);});
    renderPalette();$('pbnResults').hidden=false;$('pbnDownload').disabled=false;$('pbnDownloadCatalog').disabled=false;
    state.view='number';document.querySelectorAll('.pbn-tabs button').forEach(b=>b.classList.toggle('active',b.dataset.view==='number'));draw('number');
    progress(100,'Generation complete. Check the numbered outline and colour preview before exporting.');setTimeout(()=>$('pbnProgress').hidden=true,1100);
  }catch(e){console.error(e);status('Generation failed: '+e.message);$('pbnProgress').hidden=true;}
  finally{$('pbnGenerate').disabled=false;}
}
$('pbnGenerate').addEventListener('click',generate);
document.querySelectorAll('.pbn-tabs button').forEach(b=>b.addEventListener('click',()=>{document.querySelectorAll('.pbn-tabs button').forEach(x=>x.classList.toggle('active',x===b));state.view=b.dataset.view;draw(state.view);}));
async function catalog(){const id=$('pbnId').value.trim();const entry={id,order:2,enabled:true,title:$('pbnTitle').value.trim()||id,width:state.width,height:state.height};let existing={version:2,artworks:[]};try{const response=await fetch('/paint-by-number/catalog.json',{cache:'no-store'});if(response.ok){const data=await response.json();if(Array.isArray(data.artworks))existing=data;}}catch(_e){}const items=(existing.artworks||[]).filter(a=>a.id!==id);items.push(entry);items.sort((a,b)=>(a.order||9999)-(b.order||9999));return {version:Math.max(2,existing.version||1),artworks:items};}
$('pbnDownload').addEventListener('click',async()=>{if(!state.regionsBlob)return;try{const zip=new JSZip(),id=$('pbnId').value.trim();zip.file('images/'+id+'.webp',state.imageBlob);zip.file('palettes/'+id+'.json',state.paletteText);zip.file('regions/'+id+'.regions',state.regionsBlob);zip.file('catalog.json',JSON.stringify(await catalog(),null,2));const blob=await zip.generateAsync({type:'blob'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=id+'-paint-by-number-assets.zip';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000);$('pbnExportStatus').textContent='ZIP generated. Merge the artwork entry into your existing catalog.json before uploading.';}catch(e){$('pbnExportStatus').textContent='Export failed: '+e.message;}});
$('pbnDownloadCatalog').addEventListener('click',async()=>{const data=await catalog();const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'}),a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='catalog.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000);});
$('pbnReset').addEventListener('click',()=>{state.file=null;state.source=null;state.labels=null;state.regions=null;state.palette=null;state.regionsBlob=null;state.imageBlob=null;$('pbnFile').value='';$('pbnFileMeta').textContent='No image selected.';$('pbnResults').hidden=true;$('pbnGenerate').disabled=true;$('pbnDownload').disabled=true;$('pbnDownloadCatalog').disabled=true;$('pbnProgress').hidden=true;status('Select an image to begin.');});
})();
