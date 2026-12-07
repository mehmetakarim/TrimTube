const assert=require('assert/strict'),fs=require('fs'),os=require('os'),path=require('path');
const {createPreview}=require('../youtube-preview');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'trimtube-preview-test-'));
const request={videoId:'DzcGTWtLeiA',url:'https://www.youtube.com/watch?v=DzcGTWtLeiA'};
let calls=0,options;
const service=execute=>createPreview({directory:()=>root,executable:()=> 'yt-dlp',ffmpeg:'ffmpeg',env:{},execute});
(async()=>{try{
 const p=service((cmd,args,opts,done)=>{calls++;options=opts;assert.ok(args.includes('--js-runtimes'));assert.ok(args.includes('--ignore-config'));const output=args[args.indexOf('-o')+1].replace('%(ext)s','mp4');setImmediate(()=>{fs.writeFileSync(output,'fixture');done(null,'','');});return {kill(){}};});
 await assert.rejects(p.prepare({...request,videoId:'../bad'}),/kimliği/);
 await assert.rejects(p.prepare({...request,url:'https://example.com/watch?v=DzcGTWtLeiA'}),/eşleşmiyor/);
 const r=await p.prepare(request);assert.ok(r.url.startsWith('file:'));assert.equal(options.timeout,300000);
 assert.ok((await p.prepare(request)).cached);assert.equal(calls,1);
 fs.unlinkSync(path.join(root,request.videoId+'.mp4'));
 const failed=service((cmd,args,opts,done)=>{setImmediate(()=>done({killed:true},'',''));return {kill(){}};});
 await assert.rejects(failed.prepare(request),/zaman aşımı/);assert.deepEqual(fs.readdirSync(root),[]);
 const cancelled=service((cmd,args,opts,done)=>({kill(){setImmediate(()=>done(Error('killed'),'',''));}}));
 const pending=cancelled.prepare(request);await assert.rejects(cancelled.prepare(request),/devam eden/);cancelled.cancel();await assert.rejects(pending,/iptal/);assert.deepEqual(fs.readdirSync(root),[]);
 console.log('7 YouTube preview checks passed');
}finally{fs.rmSync(root,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
