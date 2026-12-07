const fs = require('fs');
const path = require('path');
const engine = path.join(__dirname,'renderer','subtle-engine');
const fontDir = path.join(__dirname,'renderer','caption-fonts');
const cli = path.join(__dirname,'node_modules','hyperframes','bin','hyperframes.mjs');

function presetFor(id, appearance, layout) {
  if (!/^subtle-[a-z]+$/.test(id)) throw Error('Geçersiz Subtle stili.');
  const style = JSON.parse(fs.readFileSync(path.join(engine,'styles',id.slice(7)+'.json'),'utf8'));
  if (appearance) {
    if (Number.isFinite(appearance.scale)) style.size *= Math.min(1.5,Math.max(.65,appearance.scale));
    if (Number.isFinite(appearance.position) && appearance.position !== Math.min(88,Math.max(12,style.position.y))) style.position.y = Math.min(88,Math.max(12,appearance.position));
    if (['upper','lower','sentence'].includes(appearance.case)) style.case = appearance.case;
    if (appearance.shadow === false) style.shadow = null;
  }
  if (Number.isFinite(layout?.bottom)) style.position.y = 100-Math.min(45,Math.max(5,layout.bottom));
  if (Number.isFinite(layout?.side)) style.position.marginX = Math.min(30,Math.max(3,layout.side));
  return style;
}

function writeComposition({dir, style, captions, start=0, duration, layer="all"}) {
  fs.mkdirSync(dir,{recursive:true});
  fs.cpSync(fontDir,path.join(dir,'caption-fonts'),{recursive:true});
  fs.copyFileSync(path.join(engine,'player.js'),path.join(dir,'player.js'));
  fs.copyFileSync(require.resolve('gsap/dist/gsap.min.js'),path.join(dir,'gsap.min.js'));
  const payload = JSON.stringify({style,captions,start,duration,layer}).replace(/</g,'\\u003c');
  fs.writeFileSync(path.join(dir,'data.js'),'window.captionJob='+payload+';');
  fs.writeFileSync(path.join(dir,'index.html'),`<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;background:transparent}#root{position:relative}#layer{position:absolute;inset:0}</style></head><body>
<div id="root" data-composition-id="root" data-width="${captions.video.width}" data-height="${captions.video.height}" data-start="0" data-duration="${duration}"><div id="layer"></div></div>
<script src="data.js"></script><script src="gsap.min.js"></script><script src="player.js"></script><script>
const job=window.captionJob;
const clock={time:0};
const tl=gsap.timeline({paused:true});
tl.to(clock,{time:job.duration,duration:job.duration,ease:'none'});
window.SubtleEngine.mount(document.getElementById('layer'),job.captions,job.style,job.layer).then(player=>{
  tl.eventCallback('onUpdate',()=>player.seek(job.start+clock.time));
  window.__timelines={root:tl};
  player.seek(job.start+clock.time);
  document.documentElement.dataset.captionReady='yes';
}).catch(error=>{document.documentElement.dataset.captionReady='error';console.error(error);});
</script></body></html>`);
}
function renderEnv(ffmpeg) {
  const ffprobe = require('@ffprobe-installer/ffprobe').path;
  const env = {};
  for (const key of ['SYSTEMROOT','SystemRoot','WINDIR','TEMP','TMP','TMPDIR','USERPROFILE','HOME','LOCALAPPDATA','APPDATA','PROGRAMDATA','LANG','XDG_CACHE_HOME','DISPLAY','WAYLAND_DISPLAY','COMSPEC']) {
    if (process.env[key]) env[key]=process.env[key];
  }
  env.PATH=[path.dirname(ffmpeg),path.dirname(ffprobe),...(process.platform==='win32'?[path.join(process.env.SYSTEMROOT||'C:/Windows','System32')]:['/usr/bin','/bin','/usr/sbin'])].join(path.delimiter);
  return {...env,ELECTRON_RUN_AS_NODE:'1',HYPERFRAMES_NO_TELEMETRY:'1',DO_NOT_TRACK:'1',HYPERFRAMES_SKIP_SKILLS:'1',HYPERFRAMES_FFPROBE_PATH:ffprobe,CI:'1',NO_COLOR:'1'};
}

async function prepare({dir,id,appearance,layout,words,dims,total,python,captionTool,run,cancelled,cuts=[]}) {
  const style=presetFor(id,appearance,layout);
  const width=dims.w,height=dims.h,fps=30;
  fs.mkdirSync(dir,{recursive:true});
  const input=path.join(dir,'words.json'), config=path.join(dir,'preset.json'), output=path.join(dir,'captions.json');
  fs.writeFileSync(config,JSON.stringify(style));
  fs.writeFileSync(input,JSON.stringify({source:{width,height,fps,durationMs:Math.round(total*1000)},language:'tr',
    words:words.map(w=>({text:w.word,startMs:Math.round(w.start*1000),endMs:Math.round(w.end*1000)}))}));
  const groupingArgs=captionTool?['--caption-group']:['-B',path.join(engine,'group','group.py')];
  const grouping=await run(captionTool||python,[...groupingArgs,input,'--style',config,'--out',output,'--numbers','off',...(cuts.length?['--cuts',JSON.stringify(cuts).slice(1,-1)]:[]),...(appearance?.highlight===false?['--emphasis','off']:[])],()=>{});
  if(cancelled())return null;
  if(grouping.code!==0)throw Error('Subtle kelime grupları hazırlanamadı. '+String(grouping.stderr||'').slice(-320));
  const captions=JSON.parse(fs.readFileSync(output,'utf8'));
  if(appearance?.highlight===false) for(const page of captions.pages) for(const word of page.words) word.emphasis=false;
  if(appearance?.accent && /^#[0-9a-f]{6}$/i.test(appearance.accent)) {
    const defaultAccent=require('./renderer/caption-styles').get(id)?.accent;
    if (appearance.accent.toLowerCase() !== defaultAccent?.toLowerCase()) {
      captions.palette={accent:appearance.accent};
      if (typeof style.activeColor==='string') style.activeColor=appearance.accent;
      if (typeof style.emphasis?.color==='string') style.emphasis.color=appearance.accent;
    }
  }
  return {style,captions};
}

let browserReady=false;
async function render(options) {
  const {dir,total,start=0,duration=total,ffmpeg,run,cancelled,notify}=options;
  const data=await prepare(options);
  if (!data || cancelled()) return null;
  const env=renderEnv(ffmpeg);
  if (!browserReady) {
    notify('Subtle çizim ortamı hazırlanıyor…');
    const ready=await run(process.execPath,[cli,'browser','ensure'],()=>{},dir,env);
    if(cancelled())return null;
    if(ready.code!==0)throw Error('Subtle çizim ortamı açılamadı. '+String(ready.stderr||'').slice(-350));
    browserReady=true;
  }
  let mask=null;
  seedBehindWord(data.captions,data.style,options,start,duration);
  const big=data.captions.big || [];
  if(options.matte && big.some(word=>!word.front && word.startMs<(start+duration)*1000 && word.endMs>start*1000)) {
    notify('Kişi maskesi hazırlanıyor…');
    const matte=await options.matte();
    if(cancelled() || !matte)return null;
    mask=matte.file;
    placeBigWords(data.captions,data.style,matte.samples,start,duration);
  }
  const behind = !!mask && big.some(word=>!word.front && word.startMs<(start+duration)*1000 && word.endMs>start*1000);
  async function capture(layer) {
    const target = path.join(dir,layer);
    writeComposition({dir:target,...data,start,duration,layer});
    notify(layer==='behind'?'Kişinin arkasındaki yazı çiziliyor…':'Subtle altyazı katmanı çiziliyor…');
    const file=path.join(target,'overlay.mov');
    const result=await run(process.execPath,[cli,'render',target,'--format','mov','--fps',String(data.captions.video.fps),'-w','1','-o',file,'--quiet'],()=>{},target,env);
    if(cancelled())return null;
    if(result.code!==0||!fs.existsSync(file))throw Error('Subtle katmanı hazırlanamadı. '+String(result.stderr||'').trim().slice(-550));
    return file;
  }
  const front=await capture(behind?'front':'all');
  if(!front)return null;
  return {front,behind:behind?await capture('behind'):null,mask};
}

async function sceneCuts({ffmpeg,run,source,start=0,duration,cancelled,joins=[]}) {
  const found=[];
  let time;
  const result=await run(ffmpeg,['-v','error','-ss',String(start),'-t',String(duration),'-i',source,
    '-an','-vf',"scale=320:-2,select='gt(scene,0.30)',metadata=print:file=-",'-f','null','-'],line=>{
    const hit=line.match(/pts_time:([\d.]+)/);
    if(hit)time=Math.round(+hit[1]*1000);
    else if(line.includes('scene_score=') && Number.isFinite(time)) {found.push(time);time=null;}
  });
  if(cancelled())return [];
  if(result.code!==0) throw Error('Otomatik sahne analizi tamamlanamadı.');
  const cuts=found.filter((t,i)=>t>=350 && t<duration*1000 && t-(found[i-1]??-Infinity)>=220 && (found[i+1]??Infinity)-t>=220);
  return [...new Set([...cuts,...joins.map(t=>Math.round(t*1000))])].filter(t=>t>0&&t<duration*1000).sort((a,b)=>a-b);
}

async function personMatte({dir,source,seek,filters,offset,length,ffmpeg,python,captionTool,run,cancelled}) {
  const plate=path.join(dir,'matte-input.mp4'), mask=path.join(dir,'person.mkv');
  const encoded=await run(ffmpeg,['-y',...seek,'-i',source,'-an','-vf',[...filters,'scale=540:-2','fps=30'].join(','),
    '-ss',String(offset),'-t',String(length),'-c:v','libx264','-preset','ultrafast',plate],()=>{},dir);
  if(cancelled())return null;
  if(encoded.code!==0)throw Error('Kişi maskelemesi için kadraj hazırlanamadı.');
  const model=path.join(engine,'matte','person.onnx');
  const matteArgs=captionTool?['--caption-matte']:[path.join(engine,'matte','matte.py')];
  const result=await run(captionTool||python,[...matteArgs,plate,model,ffmpeg,mask],()=>{},dir);
  if(cancelled())return null;
  if(result.code!==0 || !fs.existsSync(mask))throw Error('Kişi maskesi üretilemedi. '+String(result.stderr||'').slice(-230));
  return {file:mask,samples:JSON.parse(fs.readFileSync(mask+'.json','utf8'))};
}
function seedBehindWord(captions,style,options,start,duration) {
  if (!options.matte || !style.behind?.enabled || options.appearance?.highlight===false || style.name==='numeral') return;
  const from=start*1000,to=(start+duration)*1000;
  const big=captions.big || [];
  if(big.some(word=>!word.front && word.startMs<to && word.endMs>from))return;
  const page=captions.pages.find(p=>p.endMs>from && p.startMs<to && p.words.some(w=>/\p{L}/u.test(w.text)));
  if(!page)return;
  const text=page.words.filter(w=>/\p{L}/u.test(w.text)&&!/\p{N}/u.test(w.text)).sort((a,b)=>b.text.length-a.text.length)[0]?.text;
  if(!text)return;
  const endMs=Math.min(captions.video.durationMs,Math.max(page.endMs,page.startMs+750),(captions.cuts||[]).find(t=>t>page.startMs)??Infinity);
  captions.big=[...big.filter(word=>word.endMs<=page.startMs || word.startMs>=endMs),{text,startMs:page.startMs,endMs}].sort((a,b)=>a.startMs-b.startMs);
}

const HEAD_OVERLAP=7;
// Evaluate the exact cropped plate that will be composited, within each word's shot.
function placeBigWords(captions,style,samples,start,duration) {
  const begin=start*1000,end=(start+duration)*1000;
  captions.subject=samples.map(sample=>({...sample,ms:sample.ms+begin}));
  for(const word of captions.big || []) {
    if(word.front || word.startMs>=end || word.endMs<=begin)continue;
    const cut=(captions.cuts||[]).find(t=>t>word.startMs);
    if(cut)word.endMs=Math.min(word.endMs,cut);
    const shotStart=(captions.cuts||[]).findLast(t=>t<=word.startMs)??0;
    const leadMs=(style.anim?.lead??0)*1000/30;
    const windowStart=Math.max(shotStart,word.startMs-Math.max(100,leadMs));
    const relevant=captions.subject.filter(s=>s.ms>=windowStart&&s.ms<word.endMs);
    const candidates=relevant.length?relevant:captions.subject.filter(s=>s.ms>=shotStart&&s.ms<(cut??Infinity))
      .sort((a,b)=>Math.abs(a.ms-word.startMs)-Math.abs(b.ms-word.startMs)).slice(0,1);
    if(style.name==='cover' || style.name==='outline'){
      // Use the highest sustained silhouette across the event. A partially
      // hidden middle line reads like text passing through the face.
      const headTops=candidates.map(({bands})=>{
        const row=bands.findIndex((coverage,i)=>coverage>=.14 && bands[i+1]>=.14);
        return row<0?null:100*row/bands.length;
      }).filter(top=>top!==null);
      const ceiling=4;
      // The word reaches a little below the hairline so the head overlaps it,
      // as on a magazine cover; it stops well above the face.
      const floor=Math.min(...headTops)+HEAD_OVERLAP;
      if(headTops.length && floor-ceiling>=7){
        word.masthead={top:ceiling,bottom:Math.min(floor,32),shotStartMs:shotStart};
      } else if ((style.position?.y??68)>=73) {
        // Preserve a deliberately lowered caption line without stacking words.
        word.front=true;
      } else {
        word.front=true;
        word.close=true;
        word.masthead={top:77,bottom:90,shotStartMs:shotStart};
      }
      continue;
    }
    // Visible space is required across the word's full horizontal band.
    const roomVotes=candidates.filter(s=>{
      for(let row=1;row<=15;row++){
        const band=s.bands.slice(row,row+5);
        const cover=band.reduce((sum,n)=>sum+n,0)/band.length;
        if(cover>=.08 && cover<=.55 && Math.max(...band)<.72)return true;
      }
      return false;
    });
    const closeUp=candidates.filter(s=>s.bands.slice(5,15).filter(coverage=>coverage>.72).length>=5).length;
    if(!candidates.length || roomVotes.length/candidates.length<.7 || closeUp>=candidates.length*.5){word.front=true;word.close=true;}
  }
  // Preserve the large-word effect in a close-up; the style's front layout
  // is used when the cropped plate does not leave readable space behind.
  if(style.behind && (captions.big||[]).some(word=>word.close&&!word.masthead)){style.behind.skipFront=false;style.behind.frontY=73;}
}
module.exports={writeComposition,presetFor,prepare,render,renderEnv,cli,sceneCuts,personMatte,placeBigWords,seedBehindWord};
