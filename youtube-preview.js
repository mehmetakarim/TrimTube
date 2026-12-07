const fs=require('fs'),path=require('path');
const {execFile}=require('child_process');
const {pathToFileURL}=require('url');
function createPreview({directory, executable, ffmpeg, env, execute=execFile}) {
 let active=null;
 function cancel() {if(active) {active.cancelled=true;active.proc?.kill();}}
 async function prepare({videoId,url}) {
  if(!/^[A-Za-z0-9_-]{11}$/.test(videoId || '')) throw Error('Video kimliği geçersiz.');
  const parsed=new URL(url);
  const id = parsed.hostname === 'youtu.be' ? parsed.pathname.split('/')[1] :
    parsed.pathname === '/watch' ? parsed.searchParams.get('v') : parsed.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)\/?$/)?.[1];
  if(!['https:','http:'].includes(parsed.protocol)||!['youtube.com','www.youtube.com','m.youtube.com','youtu.be'].includes(parsed.hostname)||id!==videoId)throw Error('YouTube bağlantısı video ile eşleşmiyor.');
  if(active) throw Error('Önce devam eden önizleme hazırlığını iptal edin.');
  const dir=directory();fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,videoId+'.mp4');
  if(fs.existsSync(file)&&fs.statSync(file).size>0) return {url:pathToFileURL(file).href,cached:true};
  const tmp=fs.mkdtempSync(path.join(dir,'pending-'));const job={cancelled:false,proc:null};active=job;
  try {
   await new Promise((resolve,reject)=>{
    job.proc=execute(executable(),['--ignore-config','--js-runtimes','node','--no-playlist','--no-warnings','--socket-timeout','20','--retries','1','--fragment-retries','1','-S','lang,res,br','-f','bv[height<=480][ext=mp4][vcodec^=avc1][protocol^=http]+ba[ext=m4a][protocol^=http]/bv[height<=480][ext=mp4][vcodec^=avc1]+ba[ext=m4a]/b[height<=480][ext=mp4]','--merge-output-format','mp4','--ffmpeg-location',ffmpeg,'-o',path.join(tmp,'preview.%(ext)s'),'--',url],{env,windowsHide:true,timeout:300000,maxBuffer:4*1024*1024},(err,out,stderr)=>{
     if(job.cancelled)return reject(Error('Önizleme hazırlığı iptal edildi.'));
     if(err)return reject(Error(err.killed?'Önizleme hazırlığı zaman aşımına uğradı. Yeniden deneyin.':String(stderr || err.message).trim().split(/\r?\n/).slice(-3).join('\n')));
     resolve();
    });
   });
   if(job.cancelled)throw Error('Önizleme hazırlığı iptal edildi.');
   const ready=path.join(tmp,'preview.mp4'); if(!fs.existsSync(ready)||!fs.statSync(ready).size)throw Error('Önizleme dosyası oluşmadı.');
   fs.renameSync(ready,file);
   const older = fs.readdirSync(dir, {withFileTypes:true}).filter(entry => entry.isFile() && /^[A-Za-z0-9_-]{11}\.mp4$/.test(entry.name) && entry.name !== path.basename(file));
   older.sort((a,b)=>fs.statSync(path.join(dir,b.name)).mtimeMs-fs.statSync(path.join(dir,a.name)).mtimeMs);
   for(const entry of older.slice(2)) {try {fs.unlinkSync(path.join(dir,entry.name));} catch {}}
   return {url:pathToFileURL(file).href};
  } finally {active=null;fs.rmSync(tmp,{recursive:true,force:true});}
 }
 return {prepare,cancel};
}
module.exports={createPreview};
