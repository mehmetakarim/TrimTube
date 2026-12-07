(() => {
 let busy=false,generation=0,timer=null,sourceUrl=null;
 const bar=document.createElement('div');bar.className='review-actions';bar.id='youtubePreviewBar';bar.hidden=true;
 bar.innerHTML='<span id="youtubePreviewStatus" role="status">Video bilgisi alındı. Sesli önizleme için düşük çözünürlüklü bir kopya hazırlayabilirsin.</span><button id="youtubePreviewPrepare" class="btn-ghost small">Sesli önizlemeyi hazırla · 480p</button>';
 $('playerWrap').after(bar);
 const status=t=>$('youtubePreviewStatus').textContent=t;
 $('youtubePreviewPrepare').onclick=async()=>{
  if(busy){generation++;await window.api.cancelYoutubePreview();return;}
  const token=++generation,id=currentVideoId;busy=true;const started=Date.now();
  $('youtubePreviewPrepare').textContent='Hazırlamayı iptal et';status('Önizleme indiriliyor ve ses birleştiriliyor…');
  timer=setInterval(()=>status(`Sesli önizleme hazırlanıyor · ${Math.floor((Date.now()-started)/1000)} sn`),1000);
  try {
   const result=await window.api.prepareYoutubePreview({videoId:id,url:sourceUrl});
   if(token!==generation || id!==currentVideoId)return;
   previewUrl=result.url;loadPlayer();requestFilmstrip();requestWaveform();
   status('Sesli önizleme hazır · yerel kopya');bar.hidden=true;
  }catch(err){if(id===currentVideoId)status(token===generation?String(err.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''):'Hazırlama iptal edildi. Yeniden deneyebilirsin.');}
  finally{clearInterval(timer);busy=false;$('youtubePreviewPrepare').textContent='Sesli önizlemeyi hazırla · 480p';}
 };
 const changed=window.studioSourceChanged;
 window.studioSourceChanged=(...args)=>{generation++;if(busy)window.api.cancelYoutubePreview().catch(()=>{});clearInterval(timer);changed?.(...args);sourceUrl=args[0]?.youtube ? `https://www.youtube.com/watch?v=${currentVideoId}` : null;bar.hidden=!sourceUrl||!!currentLocalFile||!!previewUrl;status('Video bilgisi alındı. YouTube ses ve görüntüyü ayrı sunuyor; oynatmak için sesli önizlemeyi hazırla.');};
 $('preview').addEventListener('error',()=>{if(sourceUrl&&!currentLocalFile&&$('preview').classList.contains('hidden'))bar.hidden=false;});
})();
