(() => {
  const {catalog, legacy, get, settings, words, font, scaleAt} = CaptionStyles;
  const featured = ['cover','outline','magazine','stack','rise','sticker','duo','editorial'].map(id=>'subtle-'+id);
  const ids = [...new Set([...featured,...Object.keys(catalog)])];
  const sample = {words:['Bir','hikâye','burada','başlıyor.'], active:1};
  const categories = {featured:'Öne çıkanlar',all:'Tümü',editorial:'Editoryal',bold:'Cesur',minimal:'Minimal',behind:'Kişi arkası'};
  const trigger = document.createElement('button');
  trigger.id = 'captionGalleryOpen';
  trigger.className = 'btn-ghost small';
  $('subStyles').after(trigger);
  const dialog = document.createElement('dialog');
  dialog.id = 'captionGallery';
  dialog.setAttribute('aria-labelledby','captionGalleryTitle');
  dialog.innerHTML = `<header><h2 id="captionGalleryTitle">Altyazı galerisi</h2><button id="captionGalleryLibrary" class="btn-ghost">Altyazı stil kütüphanesi</button><button id="captionGalleryClose" class="btn-ghost" aria-label="Kapat">✕</button></header>
    <div id="captionGalleryStudio" class="cg-studio">
      <div id="cgHero" aria-hidden="true"></div><aside><small id="cgCategory"></small><h3 id="cgName"></h3><p id="cgNote"></p><div class="cg-nav"><button id="cgPrev" class="btn-ghost" aria-label="Önceki stil">←</button><button id="cgNext" class="btn-ghost" aria-label="Sonraki stil">→</button></div></aside>
      <div class="cg-monitor"><div class="cg-stage"><video id="cgVideo" playsinline muted></video><div id="cgNative" aria-hidden="true"></div><div id="cgCaption" class="cg-caption"></div></div><div class="cg-transport"><button id="cgPlay" class="btn-ghost">Oynat</button><button id="cgMute" class="btn-ghost">Sesi aç</button><input id="cgSeek" type="range" min="0" step=".01" value="0" aria-label="Klip zamanı"></div><p id="cgPlaybackStatus" role="status"></p></div>
      <section id="cgControls"><h3>Stili düzenle</h3><div id="cgSwatches" aria-label="Hazır vurgu renkleri"></div><label>Vurgu rengi <input id="cgAccent" type="color"></label><label>Boyut <input id="cgScale" type="range" min=".65" max="1.5" step=".05"><output id="cgScaleValue"></output></label><label>Yazım <select id="cgCase"><option value="sentence">Metindeki gibi</option><option value="upper">BÜYÜK</option><option value="lower">küçük</option></select></label><label>Konum <input id="cgPosition" type="range" min="12" max="88"><output id="cgPositionValue"></output></label><label>Gölge <input id="cgShadow" type="checkbox"></label><label>Kelime vurgusu <input id="cgHighlight" type="checkbox"></label><button id="cgReset" class="btn-ghost small">Stili sıfırla</button></section>
    </div>
    <section id="captionGalleryGrid" hidden><h3>Bir klip, ${ids.length} altyazı stili.</h3><p id="cgFrameStatus" role="status"></p><nav id="cgFilters" aria-label="Stil kategorileri"></nav><div id="cgCards"></div></section>
    <footer><span id="cgApplied" role="status"></span><button id="cgApply" class="btn-download">Stili uygula</button></footer>`;
  document.body.append(dialog);
  const video = $('cgVideo');
  let chosen, appearance, range, events, transcriptWords, hasText, frame, revision=0, category='featured';
  const name = id => get(id)?.label || legacy[id];
  let nativePlayer=null,nativeRevision=0,nativeTimer;
  function clearNative() {
    nativePlayer?.dispose(); nativePlayer=null;
    $('cgNative').replaceChildren(); $('cgCaption').hidden=false;
  }
  function queueNative() {
    clearTimeout(nativeTimer);
    const token=++nativeRevision;
    clearNative();
    $('cgApplied').textContent='Subtle önizlemesi hazırlanıyor…';
    if(!get(chosen)||!window.SubtleEngine) {
      $('cgApplied').textContent='Yaklaşık önizleme';
      return;
    }
    nativeTimer=setTimeout(async()=>{
      const host=document.createElement('div');
      host.className='cg-native-canvas';
      try {
        const input=transcriptWords.length?transcriptWords:sample.words.map((word,i)=>({word,start:i*.35,end:i*.35+.35}));
        const data=await window.api.captionStylePreview({id:chosen,appearance,words:input,
          duration:transcriptWords.length?range.duration:1.5,start:transcriptWords.length?range.start:0,
          layout:window.publishingProject?.().layouts?.vertical,
          source:transcriptWords.length?{localPath:currentLocalFile,url:previewUrl,videoId:currentVideoId}:null});
        if(token!==nativeRevision || !dialog.open)return;
        if(!data)throw Error('Subtle önizlemesi hazırlanamadı.');
        const player=await window.SubtleEngine.mount(host,data.captions,data.style);
        if(token!==nativeRevision || !dialog.open){player.dispose();return;}
        nativePlayer=player;
        $('cgNative').replaceChildren(host);
        $('cgCaption').hidden=true;
        $('cgApplied').textContent=get(chosen).behind?'Subtle · maske için gerçek çıktı provası':'Subtle · 9:16 önizleme';
        draw();
      } catch { if(token===nativeRevision){clearNative();$('cgApplied').textContent='Yaklaşık önizleme · Subtle çizimi açılamadı';} }
    },160);
  }
  const group = id => get(id)?.category || 'legacy';
  function paint(element,id,options,event,time=0) {
    const style=get(id);
    element.replaceChildren();
    element.dataset.style=id;
    element.dataset.mode=style?.mode || 'line';
    element.classList.toggle('cg-no-shadow',options?.shadow===false);
    element.style.setProperty('--cg-accent',options?.accent || '#ffe066');
    element.style.setProperty('--cg-color',style?.color || '#fff');
    element.style.setProperty('--cg-fill',style?.fill || '#13151cbd');
    element.style.setProperty('--cg-font',style ? font(style) : 'Arial');
    element.style.setProperty('--cg-highlight-font',style?.highlightFace?.css || (style ? font(style) : 'Arial'));
    element.style.setProperty('--cg-weight',style?.typeface ? '400' : '700');
    element.style.setProperty('--cg-side',(style?.side || 8)+'%');
    element.style.setProperty('--cg-size',((style?.size || 4.5)*(options?.scale || 1))+'cqh');
    if (!event) return;
    const parts=style ? words(id,options,event) : event.words.map((text,i)=>({text,active:id==='vurgulu'&&i===event.active}));
    for (const [i, part] of parts.entries()) {
      if (i && style?.mode!=='stack') element.append(document.createTextNode(' '));
      const span=document.createElement('span');
      span.textContent=part.text;
      if (part.face) { span.style.fontFamily = part.face.css; span.style.fontSize = part.scale+'em'; }
      if(part.active)span.className=style?.strong?'cg-accent cg-emphasis':'cg-accent';
      if (style?.semantic && style.reveal && event.times) {
        const elapsed=time-event.times[i];
        span.style.opacity=String(Math.max(0,Math.min(1,elapsed/.067)));
        if(part.active && id==='subtle-glide')span.style.transform=`scale(${.10+.90*Math.max(0,Math.min(1,elapsed/.167))})`;
      }
      element.append(span);
    }
  }
  window.drawGalleryCaption=paint;
  window.captionSelectionChanged=()=>{ trigger.textContent='Altyazı galerisi · '+name(subStyleValue); };
  function syncTrigger() {trigger.hidden=!$('subEnable').checked;window.captionSelectionChanged();}
  $('subEnable').addEventListener('change',syncTrigger);syncTrigger();
  function eventAt(time) {
    if (!hasText) {
      const active = video.paused ? sample.active : Math.floor(time/.55)%sample.words.length;
      const start = Math.floor(time/.55)*.55;
      return chosen==='pop' ? {words:[sample.words[active]],active:0,start} : {...sample,active,start};
    }
    const event=events.find(e=>e.start<=time && e.end>time);
    return chosen==='pop' && event ? {...event,words:[event.words[event.active]]} : event;
  }
  function draw() {
    const t=Math.max(0,video.currentTime-(range?.start||0));
    $('cgSeek').value=t;
    const event=eventAt(t), el=$('cgCaption'), style=get(chosen);
    if(nativePlayer) {
      const host=$('cgNative').firstElementChild;
      host.style.transform='scale('+($('cgNative').clientWidth/360)+','+($('cgNative').clientHeight/640)+')';
      nativePlayer.seek(hasText?t:video.paused?.9:t%1.4);
    }
    paint(el,chosen,appearance,event,t);
    el.style.top=(appearance?.position || 76)+'%';
    el.style.transform=`translateY(-50%) scale(${style ? scaleAt(style,t-(event?.start??t)) : 1})`;
    $('cgPlay').textContent=video.paused?'Oynat':'Duraklat';
  }
  function choose(id, options=null) {
    chosen=id;appearance=settings(id,options);
    events=CaptionStyles.events(ReviewData,transcriptWords || [],id);
    $('cgName').textContent=name(id);$('cgCategory').textContent=categories[group(id)];
    $('cgHero').textContent=name(id);
    $('cgNote').textContent=get(id)?.behind?'Kişi maskesini 5 sn gerçek çıktı provasında gör.':hasText?'Seçili aralığın altyazısı':'Stili görmek için örnek metin kullanılıyor.';
    if(get(id)?.description) $('cgNote').textContent=get(id).description+' '+$('cgNote').textContent;
    $('cgControls').hidden=!appearance;
    if(appearance) {
      $('cgAccent').value=appearance.accent;$('cgScale').value=appearance.scale;$('cgCase').value=appearance.case;
      $('cgPosition').value=appearance.position;$('cgShadow').checked=appearance.shadow;$('cgHighlight').checked=appearance.highlight;
      $('cgScaleValue').textContent=Math.round(appearance.scale*100)+'%';$('cgPositionValue').textContent=appearance.position+'%';
    }
    draw(); queueNative();
  }
  let cardQueue=Promise.resolve();
  const cardObserver = new IntersectionObserver(entries=>{
    for(const entry of entries) {
      if(!entry.isIntersecting)continue;
      cardObserver.unobserve(entry.target);
      cardQueue=cardQueue.then(()=>paintNativeCard(entry.target)).catch(()=>{});
    }
  },{root:$('captionGallery'),rootMargin:'80px'});
  async function paintNativeCard(stage) {
    if(!stage.isConnected || $('captionGalleryGrid').hidden)return;
    const id=stage.dataset.preset;
    const input=sample.words.map((word,i)=>({word,start:i*.27,end:i*.27+.27}));
    const data=await window.api.captionStylePreview({id,words:input,duration:1.5});
    if(!data || !stage.isConnected)return;
    const host=document.createElement('div');host.className='cg-native-canvas';
    const player=await window.SubtleEngine.mount(host,data.captions,data.style);
    if(!stage.isConnected){player.dispose();return;}
    player.seek(.78);
    // Freeze the generated SVG so the card needs no persistent React root.
    const svg=host.firstElementChild?.cloneNode(true);
    player.dispose();
    if(!svg)return;
    host.append(svg);host.style.transform='scale('+stage.clientWidth/360+','+stage.clientHeight/640+')';
    stage.querySelector('.cg-caption').replaceWith(host);
  }
  function renderCards() {
    $('cgCards').replaceChildren();
    for(const id of ids.filter(id=>category==='all'||(category==='featured'&&featured.includes(id))||(category==='behind'&&get(id).behind)||group(id)===category)) {
      const card=document.createElement('button');card.type='button';card.className='cg-card';
      card.setAttribute('aria-pressed',String(id===chosen));
      const stage=document.createElement('div');stage.className='cg-stage';stage.dataset.preset=id;
      if(frame){const img=new Image();img.src=frame;img.alt='';stage.append(img);}
      const cap=document.createElement('div');cap.className='cg-caption';
      const opts=settings(id,id===chosen?appearance:null);
      paint(cap,id,opts,events[0]||sample);cap.style.top=(opts?.position||76)+'%';stage.append(cap);
      const label=document.createElement('strong');label.textContent=name(id);
      const info=document.createElement('small');info.textContent=get(id)?.behind?'Kişi arkası':categories[group(id)];
      card.append(stage,label,info);card.onclick=()=>{choose(id,id===chosen?appearance:null);view(false);$('cgApply').focus();};$('cgCards').append(card);cardObserver.observe(stage);
    }
  }
  function view(library) {
    $('captionGalleryStudio').hidden=library;$('captionGalleryGrid').hidden=!library;
    $('captionGalleryLibrary').textContent=library?'Klip önizlemesine dön':'Altyazı stil kütüphanesi';
    if(library){video.pause();renderCards();}
  }
  for(const [key,label] of Object.entries(categories)){
    const button=document.createElement('button');button.className='btn-ghost small';button.textContent=label;button.dataset.category=key;
    button.setAttribute('aria-pressed',String(key==='featured'));$('cgFilters').append(button);
    button.onclick=()=>{category=key;for(const b of $('cgFilters').children)b.setAttribute('aria-pressed',String(b===button));renderCards();};
  }
  trigger.onclick=async()=>{
    $('preview').pause();
    range=currentRange();const d=window.reviewProject?.().doc;
    transcriptWords=d?ReviewData.alignedWords(d.cues,d.words):[];
    hasText=transcriptWords.length>0;frame=null;const token=++revision;
    const source=previewUrl;
    video.muted=true;$('cgMute').textContent='Sesi aç';$('cgSeek').max=Math.max(0,range.duration||0);
    $('cgPlaybackStatus').textContent=source?'':'Video önizlemesi yok. Kaynağı aç veya sesli önizlemeyi hazırla.';
    $('cgPlay').disabled=$('cgMute').disabled=$('cgSeek').disabled=!source;
    $('cgFrameStatus').textContent=source?'Videonun ilk karesi hazırlanıyor…':'Video karesi için oynatılabilir bir kaynak aç.';
    $('cgApplied').textContent='9:16 önizleme';view(false);choose(get(subStyleValue)?subStyleValue:CaptionStyles.defaultId,captionAppearance);
    if(source)video.src=source;
    dialog.showModal();
    if(!source)return;
    let firstFrame;
    try{firstFrame=await window.api.captionFirstFrame({url:source,videoId:currentVideoId,localPath:currentLocalFile});}
    catch{firstFrame=null;}
    if(token!==revision)return;
    frame=firstFrame;
    $('cgFrameStatus').textContent=frame?'Kaynağın ilk karesi · aynı metinle stil karşılaştırması':'İlk kare alınamadı. Stiller düz arka planda gösteriliyor.';
    if(!$('captionGalleryGrid').hidden)renderCards();
  };
  $('captionGalleryLibrary').onclick=()=>view($('captionGalleryGrid').hidden);
  $('captionGalleryClose').onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>{revision++;nativeRevision++;clearTimeout(nativeTimer);clearNative();video.pause();video.removeAttribute('src');video.load();trigger.focus();});
  video.onloadedmetadata=()=>{video.currentTime=Math.min(range.start,video.duration);draw();};
  video.ontimeupdate=()=>{if(video.currentTime>=range.start+range.duration){video.pause();video.currentTime=range.start;}draw();};
  video.onpause=video.onplay=video.onseeked=draw;
  video.onerror=()=>{if(video.getAttribute('src'))$('cgPlaybackStatus').textContent='Klip oynatılamadı. Kaynağı yeniden aç.';};
  $('cgPlay').onclick=()=>video.paused?video.play().catch(()=>{$('cgPlaybackStatus').textContent='Klip oynatılamadı.';}):video.pause();
  $('cgMute').onclick=()=>{video.muted=!video.muted;$('cgMute').textContent=video.muted?'Sesi aç':'Sesi kapat';};
  $('cgSeek').oninput=()=>{video.currentTime=range.start+Number($('cgSeek').value);};
  $('cgPrev').onclick=()=>choose(ids[(ids.indexOf(chosen)+ids.length-1)%ids.length]);
  $('cgNext').onclick=()=>choose(ids[(ids.indexOf(chosen)+1)%ids.length]);
  for(const id of ['cgAccent','cgScale','cgCase','cgPosition','cgShadow','cgHighlight'])$(id).oninput=()=>choose(chosen,{accent:$('cgAccent').value,scale:+$('cgScale').value,case:$('cgCase').value,position:+$('cgPosition').value,shadow:$('cgShadow').checked,highlight:$('cgHighlight').checked});
  for (const color of ['#ffe066','#ffffff','#ff4d80','#8cea9a','#8fe0e8','#bba2ff']) {
    const swatch=document.createElement('button');
    swatch.type='button'; swatch.style.setProperty('--swatch',color);
    swatch.setAttribute('aria-label','Vurgu rengi '+color);
    swatch.onclick=()=>{ $('cgAccent').value=color; $('cgAccent').dispatchEvent(new Event('input')); };
    $('cgSwatches').append(swatch);
  }
  $('cgReset').onclick=()=>choose(chosen);
  $('cgApply').onclick=()=>{window.sessionCheckpoint?.();selectCaptionStyle(chosen,appearance);window.sessionCommit?.();dialog.close();showToast(name(chosen)+' altyazı stili uygulandı');};

  // Stil rafı: altyazı alt panelinde stiller doğrudan listelenir ve tek tıkla seçilir.
  // Kartlar taklit değil, Subtle motorunun kendi çizimidir; seçili kart canlı oynar.
  const shelf=document.createElement('section');shelf.id='subStyleShelf';shelf.className='sub-shelf';shelf.setAttribute('aria-label','Altyazı stilleri');
  shelf.innerHTML='<div class="sub-shelf-head"><span class="label">Stil</span><button id="subShelfProof" class="btn-quiet small" type="button" title="Seçili stille 5 saniyelik gerçek çıktıyı üretir; kişi maskesi dahil">5 sn gerçek önizleme</button></div><nav class="sub-shelf-filters" aria-label="Stil kategorileri"></nav><div class="sub-shelf-grid"></div>';
  // Hazırlama düğmesi üstte kalsın diye raf ve galeri düğmesi altyazı kartının sonuna yerleşir.
  $('subCard').append(shelf,trigger);
  $('subShelfProof').onclick=()=>$('proofOpen')?.click();
  let shelfCategory='featured',shelfQueue=Promise.resolve(),shelfLive=null,shelfFrame=null,shelfFrameKey=null;
  const shelfData=new Map();
  const shelfWords=sample.words.map((word,i)=>({word,start:i*.27,end:i*.27+.27}));
  const stopShelfLive=()=>{if(!shelfLive)return;cancelAnimationFrame(shelfLive.raf);shelfLive.player.dispose();shelfLive=null;};
  const shelfObserver=new IntersectionObserver(entries=>{
    for(const entry of entries) {
      if(!entry.isIntersecting)continue;
      shelfObserver.unobserve(entry.target);
      shelfQueue=shelfQueue.then(()=>paintShelfCard(entry.target)).catch(()=>{});
    }
  },{rootMargin:'160px'});
  async function paintShelfCard(stage) {
    if(!stage.isConnected||!window.SubtleEngine)return;
    const id=stage.dataset.preset,selected=id===subStyleValue;
    const key=id+(selected?JSON.stringify(captionAppearance||null):'');
    if(!shelfData.has(key))shelfData.set(key,await window.api.captionStylePreview({id,appearance:selected?captionAppearance:undefined,words:shelfWords,duration:1.5}));
    const data=shelfData.get(key);
    if(!data||!stage.isConnected)return;
    const host=document.createElement('div');host.className='sub-shelf-native';
    const player=await window.SubtleEngine.mount(host,data.captions,data.style);
    if(!stage.isConnected){player.dispose();return;}
    const canvas=stage.firstElementChild;frameShelfStage(stage);
    if(selected) {
      // Seçili stil döngüyle oynar: 1,5 sn animasyon, ardından kısa bir bekleme.
      stopShelfLive();canvas.append(host);
      const began=performance.now(),live=shelfLive={player,raf:0};
      const tick=()=>{if(shelfLive!==live)return;if(!host.isConnected){stopShelfLive();return;}player.seek(Math.min(1.45,((performance.now()-began)/1000)%2.1));live.raf=requestAnimationFrame(tick);};
      tick();return;
    }
    player.seek(.78);
    const svg=host.firstElementChild?.cloneNode(true);
    player.dispose();
    if(!svg)return;
    host.append(svg);canvas.append(host);
  }
  // Gerçek altyazı 9:16 karede küçüktür; kart, karenin altyazının durduğu bölümünü tam genişlikte gösterir.
  function frameShelfStage(stage) {
    const width=stage.clientWidth,height=stage.clientHeight;
    if(!width)return;
    const scale=width/360*1.25,position=(settings(stage.dataset.preset)?.position||72)/100;
    const shift=Math.max(height-640*scale,Math.min(0,height/2-640*scale*position));
    stage.firstElementChild.style.transform='translate('+(width-360*scale)/2+'px,'+shift+'px) scale('+scale+')';
  }
  const inShelf=id=>shelfCategory==='all'||(shelfCategory==='featured'&&featured.includes(id))||(shelfCategory==='behind'&&get(id).behind)||group(id)===shelfCategory;
  function renderShelf() {
    const filters=shelf.querySelector('.sub-shelf-filters'),grid=shelf.querySelector('.sub-shelf-grid');
    stopShelfLive();shelfObserver.disconnect();
    filters.replaceChildren();grid.replaceChildren();
    for(const [key,label] of Object.entries(categories)) {
      const button=document.createElement('button');button.type='button';button.textContent=label;button.setAttribute('aria-pressed',String(key===shelfCategory));
      button.onclick=()=>{shelfCategory=key;renderShelf();};filters.append(button);
    }
    // Kartların arkasında videonun kendi karesi durur; kaynak değişince yenilenir.
    const frameKey=currentLocalFile||previewUrl||'';
    if(frameKey!==shelfFrameKey) {
      shelfFrameKey=frameKey;shelfFrame=null;
      if(frameKey)window.api.captionFirstFrame({url:previewUrl,videoId:currentVideoId,localPath:currentLocalFile}).then(image=>{if(shelfFrameKey===frameKey&&image){shelfFrame=image;if(!shelf.hidden)renderShelf();}}).catch(()=>{});
    }
    // Seçili stil süzgeç dışında kalsa da listenin başında görünür.
    const shown=ids.filter(inShelf);
    if(get(subStyleValue)&&!shown.includes(subStyleValue))shown.unshift(subStyleValue);
    for(const id of shown) {
      const card=document.createElement('button');card.type='button';card.className='sub-shelf-card';card.dataset.style=id;card.title=get(id)?.description||name(id);
      card.setAttribute('aria-pressed',String(id===subStyleValue));
      const stage=document.createElement('div');stage.className='sub-shelf-stage';stage.dataset.preset=id;
      const canvas=document.createElement('div');canvas.className='sub-shelf-canvas';stage.append(canvas);
      if(shelfFrame){const image=new Image();image.src=shelfFrame;image.alt='';canvas.append(image);}
      const label=document.createElement('span');label.textContent=name(id)+(get(id)?.behind?' · arkada':'');
      card.append(stage,label);
      card.onclick=()=>{if(id===subStyleValue)return;window.sessionCheckpoint?.();selectCaptionStyle(id);window.sessionCommit?.();};
      grid.append(card);frameShelfStage(stage);shelfObserver.observe(stage);
    }
  }
  const selectionChanged=window.captionSelectionChanged;
  window.captionSelectionChanged=()=>{selectionChanged();shelf.hidden=!$('subEnable').checked;if(!shelf.hidden)renderShelf();window.editorRefresh?.();};
  window.captionSelectionChanged();
})();
