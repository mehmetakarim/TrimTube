// Kadraj, altyazı ve marka araçları. Medya koordinatları element kutusundan ayrıdır.
(() => {
  const panel = document.querySelector('#viewCutter .panel');
  // Araçlar kök panelde kart olarak listelenir; karta basınca aracın ayarları sağdan kayan alt panelde açılır.
  const shell = document.createElement('div'); shell.className = 'panel-shell'; panel.before(shell); shell.append(panel);
  const tools = document.createElement('div'); tools.className = 'field';
  const tabs = document.createElement('div'); tabs.className = 'tool-list'; tabs.setAttribute('role', 'group'); tabs.setAttribute('aria-label', 'Kesit araçları');
  const toolsLabel = document.createElement('span'); toolsLabel.className = 'label'; toolsLabel.textContent = 'Araçlar';
  tools.append(toolsLabel, tabs);
  panel.insertBefore(tools, $('trackCard'));
  const drawer = document.createElement('section'); drawer.className = 'tool-drawer'; drawer.id = 'toolDrawer'; drawer.inert = true; drawer.setAttribute('aria-labelledby', 'toolDrawerTitle');
  drawer.innerHTML = '<header class="tool-drawer-head"><button id="toolBack" class="icon-btn" type="button" aria-label="Araçlara dön" title="Araçlara dön (Esc)"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg></button><h3 id="toolDrawerTitle"></h3></header><div class="tool-drawer-body"></div>';
  shell.append(drawer);
  const area = drawer.querySelector('.tool-drawer-body');
  const icons = {
    frame: '<path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3"/><circle cx="12" cy="10" r="2.5"/><path d="M7.5 17a4.5 4.5 0 0 1 9 0"/>',
    subtitle: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 15h4M14 15h3M7 11h2M12 11h5"/>',
    brand: '<path d="M12 3l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.4l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/>'
  };
  let activeTab = 'frame', drawerOpen = false;
  function openTool(key) { activeTab = key; drawerOpen = true; refresh(); $('toolBack').focus({ preventScroll: true }); }
  function closeTool() { if (!drawerOpen) return; drawerOpen = false; refresh(); buttons[activeTab].focus({ preventScroll: true }); }
  const panes = {};
  const buttons = {};
  const titles = {};
  for (const [key, label, ids] of [['frame', 'Kişi takibi', ['trackCard']], ['subtitle', 'Altyazı', ['subCard']], ['brand', 'Marka ve filigran', ['brandCard']]]) {
    const button = document.createElement('button');
    button.id = `toolTab-${key}`; button.type = 'button'; button.className = 'tool-card'; titles[key] = label;
    button.innerHTML = `<span class="tool-card-icon" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${icons[key]}</svg></span><span class="tool-card-text"><strong></strong><small></small></span><svg class="tool-card-chevron" aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>`;
    button.querySelector('strong').textContent = label;
    button.setAttribute('aria-controls', `toolPane-${key}`); button.setAttribute('aria-haspopup', 'true');
    const pane = document.createElement('section');
    pane.id = `toolPane-${key}`; pane.className = 'editor-tool-pane';
    pane.setAttribute('aria-labelledby', button.id);
    const empty = document.createElement('p'); empty.className = 'tool-empty';
    empty.textContent = 'Araçları kullanmak için önce bir video aç.'; pane.append(empty);
    for (const id of ids) pane.append($(id));
    button.addEventListener('click', () => openTool(key));
    tabs.append(button); area.append(pane); panes[key] = pane; buttons[key] = button;
  }
  // Output quality belongs with save/export, after the creative controls.
  tools.after($('quality').closest('.field'));
  $('toolBack').addEventListener('click', closeTool);
  drawer.addEventListener('keydown', event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); closeTool(); } });
  let picking = false;
  let anchoredAt = null;

  function contentRect(video) {
    const rect = video.getBoundingClientRect();
    if (!video.videoWidth || !video.videoHeight) return null;
    const scale = Math.min(rect.width / video.videoWidth, rect.height / video.videoHeight);
    const width = video.videoWidth * scale, height = video.videoHeight * scale;
    return { left: rect.left + (rect.width - width) / 2, top: rect.top + (rect.height - height) / 2, width, height };
  }
  function marker() {
    const video = $('preview'), rect = contentRect(video);
    const shown = trackPoint && rect && $('trackEnable').checked && trackModeValue === 'single' && Math.abs(video.currentTime - currentRange().start) < 0.3;
    $('trackMarker').classList.toggle('hidden', !shown);
    if (shown) {
      const outer = $('playerWrap').getBoundingClientRect();
      $('trackMarker').style.left = `${rect.left - outer.left + trackPoint.x * rect.width}px`;
      $('trackMarker').style.top = `${rect.top - outer.top + trackPoint.y * rect.height}px`;
    }
  }
  function refresh() {
    const audio = $('quality').value === 'audio';
    const gifOnly = selectedFormats.size === 1 && selectedFormats.has('gif');
    const unavailable = !infoLoaded || audio || gifOnly;
    for (const [key, pane] of Object.entries(panes)) {
      pane.classList.toggle('hidden', key !== activeTab);
      buttons[key].setAttribute('aria-expanded', String(drawerOpen && key === activeTab));
      pane.querySelector('.tool-empty').classList.toggle('hidden', !unavailable);
      pane.querySelector('.tool-empty').textContent = !infoLoaded ? 'Araçları kullanmak için önce bir video aç.' : audio ? 'Ses çıktısında görüntü araçları uygulanmaz.' : 'GIF çıktısına takip, altyazı ve marka uygulanmaz. Bu araçlar için bir video formatı da seç.';
    }
    for (const id of ['trackCard', 'subCard', 'brandCard']) $(id).classList.toggle('hidden', unavailable);
    const on = !unavailable && $('trackEnable').checked;
    const start = currentRange().start;
    if (anchoredAt !== null && Math.abs(start - anchoredAt) > 0.1) { trackPoint = null; anchoredAt = null; picking = false; }
    if (!on || trackModeValue === 'speaker') picking = false;
    $('trackTuning').classList.toggle('hidden', !on);
    $('selectPersonBtn').disabled = !on || trackModeValue === 'speaker' || !previewUrl;
    $('clearPersonBtn').disabled = !on || (!trackPoint && !picking);
    $('selectPersonBtn').textContent = picking ? 'Görüntüde kişiye tıkla' : 'Kişi seç';
    $('personStatus').textContent = trackModeValue === 'speaker'
      ? 'Ses ve ağız hareketiyle konuşan seçilir. Sonucu kadraj önizlemesinde kontrol et.'
      : picking ? `Kesit başlangıcı: ${fmtClock(start)}. Görüntüde kişinin yüzüne tıkla.`
      : trackPoint ? 'Kişi işaretlendi. Başlangıç değişirse yeniden seç.' : 'İlk görünen en büyük yüz otomatik seçilir.';
    $('preview').classList.toggle('picking-person', picking);
    $('trackPreviewBtn').disabled = !on || !previewUrl || queueRunning;
    $('subtitleSourceControls').classList.toggle('hidden', unavailable);
    $('subtitleSample').classList.toggle('hidden', unavailable || !$('subEnable').checked);
    $('subtitleSample').hidden = true;
    $('titleTiming').classList.toggle('hidden', !$('titleEnable').checked);
    $('titleCount').textContent = `${$('titleText').value.length} / 80 karakter`;
    $('wmSizeLabel').textContent = `%${$('wmSize').value}`;
    drawer.classList.toggle('open', drawerOpen); drawer.inert = !drawerOpen;
    $('toolDrawerTitle').textContent = titles[activeTab];
    const subtitleOn = !unavailable && $('subEnable').checked, logoOn = !unavailable && $('wmEnable').checked, titleOn = !unavailable && $('titleEnable').checked;
    const note = (key, text) => { buttons[key].querySelector('small').textContent = unavailable ? (infoLoaded ? 'Bu çıktıda kullanılamaz' : 'Önce bir video aç') : text; };
    note('frame', on ? (trackModeValue === 'speaker' ? 'Açık · aktif konuşan' : 'Açık · tek kişi') : 'Kapalı');
    note('subtitle', subtitleOn ? `Açık · ${($('captionGalleryOpen')?.textContent.split('·')[1] || '').trim() || 'stil seçili'}` : 'Kapalı');
    note('brand', logoOn && titleOn ? 'Logo ve başlık' : logoOn ? 'Logo' : titleOn ? 'Başlık' : 'Kapalı');
    buttons.frame.dataset.enabled = String(on);
    buttons.subtitle.dataset.enabled = String(!unavailable && $('subEnable').checked);
    buttons.brand.dataset.enabled = String(!unavailable && ($('wmEnable').checked || $('titleEnable').checked));
    marker();
  }
  window.editorRefresh = refresh;
  window.editorPickPerson = event => {
    if (!picking) return false;
    const video = $('preview'), rect = contentRect(video);
    if (!rect || video.seeking || Math.abs(video.currentTime - currentRange().start) > 0.3) {
      $('personStatus').textContent = 'Başlangıç karesi henüz hazır değil. Kişi seç düğmesine yeniden bas.';
      return true;
    }
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) { $('personStatus').textContent = 'Siyah boşluğa değil, görüntüdeki kişiye tıkla.'; return true; }
    anchoredAt = currentRange().start;
    trackPoint = { x, y, at: anchoredAt };
    picking = false; invalidateTrackPreview(); refresh();
    event.preventDefault(); return true;
  };
  $('selectPersonBtn').addEventListener('click', () => {
    picking = true; $('preview').pause(); seekPreview(currentRange().start); refresh();
  });
  $('clearPersonBtn').addEventListener('click', () => { picking = false; anchoredAt = null; clearTrackMarker(); invalidateTrackPreview(); refresh(); });
  $('trackMotion').addEventListener('change', invalidateTrackPreview);
  const choiceValue = choice => choice?.source === 'youtube' ? `${choice.auto ? 'auto' : 'manual'}:${choice.lang}` : 'whisper';
  function subtitleSources() {
    const select = $('subtitleSource'); select.replaceChildren();
    for (const [kind, langs] of Object.entries(subAllLangs)) {
      for (const lang of langs) {
        const option = document.createElement('option'); option.value = `${kind}:${lang}`;
        option.textContent = `${lang.toUpperCase()} · ${kind === 'auto' ? 'YouTube otomatik' : 'YouTube hazır'}`; select.append(option);
      }
    }
    const option = document.createElement('option'); option.value = 'whisper'; option.textContent = 'Konuşmadan oluştur · Whisper'; select.append(option);
    select.value = choiceValue(subPick);
  }
  window.editorSubtitleSources = subtitleSources;
  $('subtitleSource').addEventListener('change', () => {
    const value = $('subtitleSource').value;
    if (value === 'whisper') subPick = { source: 'whisper' };
    else { const [kind, lang] = value.split(':'); subPick = { source: 'youtube', lang, auto: kind === 'auto' }; }
    $('subCardSub').textContent = value === 'whisper' ? 'Seçilen kesitin konuşmasından oluşturulur' : `${subPick.lang.toUpperCase()} · YouTube ${subPick.auto ? 'otomatik' : 'hazır'} altyazısı`;
    $('subEnable').dispatchEvent(new Event('change'));
  });
  window.editorApplyProject = (project, includeTrim) => {
    $('trackMotion').value = ['calm', 'responsive'].includes(project.track?.motion) ? project.track.motion : 'balanced';
    $('wmSize').value = Math.max(4, Math.min(20, Number(project.watermark?.size) || 9));
    $('titleSeconds').value = [3, 5, 10].includes(Number(project.titleText?.seconds)) ? project.titleText.seconds : '3';
    const choice = choiceValue(project.subtitle?.source);
    if (project.subtitle?.source && [...$('subtitleSource').options].some(o => o.value === choice)) { $('subtitleSource').value = choice; $('subtitleSource').dispatchEvent(new Event('change')); }
    if (includeTrim && project.track?.point && [project.track.point.x, project.track.point.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) {
      trackPoint = { ...project.track.point, at: currentRange().start }; anchoredAt = currentRange().start;
    } else { trackPoint = null; anchoredAt = null; }
    refresh();
  };
  for (const id of ['trackEnable', 'subEnable', 'wmEnable', 'titleEnable', 'wmSize', 'titleText', 'quality']) $(id).addEventListener('input', refresh);
  panel.addEventListener('change', refresh);
  panel.addEventListener('click', () => queueMicrotask(refresh));
  $('preview').addEventListener('timeupdate', marker);
  $('preview').addEventListener('loadedmetadata', marker);
  new ResizeObserver(marker).observe($('playerWrap'));
  subtitleSources(); refresh();
})();
