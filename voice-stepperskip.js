// StepperSkip's editorial layout uses the approved scene and its word timings.
function editorialScene({ visual, opening, media, duration, find, speech, esc, norm }) {
  const heading = visual.heading || visual.label || (typeTitle(visual.type)) || visual.value || visual.quote || '';
  const type = visual.type;
  const items = visual.items?.length ? visual.items.map(item => [item.text, item.value]) : [];
  const label = visual.subheading || visual.source || visual.author;
  const comparison = type === 'comparison' ? [visual.left, visual.right].filter(side => side?.title) : [];
  const cover = type === 'title' && opening?.length ? opening : [];
  const diagram = text => {
    const key = norm(text);
    if (/wifi|kablosuz|wireless/.test(key)) {
      return '<svg viewBox="0 0 140 112" aria-label="Kablosuz bağlantı şeması"><path d="M12 37Q70-13 128 37M29 55Q70 18 111 55M47 74Q70 52 93 74"/><circle cx="70" cy="94" r="4"/></svg>';
    }
    if (/nfc|temassız|temassiz/.test(key)) {
      return '<svg viewBox="0 0 140 112" aria-label="NFC şeması"><path d="M19 7h101v98H19z M30 94V18h79v76H39V29h59v55H50V40h37v33H61V51h15v11"/></svg>';
    }
    return '';
  };
  const mediaHtml = media?.file && (media.kind === 'video'
    ? `<video src="${esc(media.file)}" muted playsinline data-start="0" data-duration="${duration}"></video>`
    : `<img src="${esc(media.file)}" alt="">`);
  const paper = (title, body, kind = '') =>
    `<article class="ss-paper ${kind}"><b>${esc(title)}</b>${body}</article>`;
  const sides = [...cover, ...comparison].map(side =>
    paper(side.title, diagram(side.items?.join(' ')) + (cover.length ? '' : `<ul>${(side.items || []).map(item => `<li>${esc(item)}</li>`).join('')}</ul>`),
      'ss-subject'));
  const technical = diagram(items.map(row => row.join(' ')).join(' '));
  const rows = items.map(([k, v]) => `<div class="ss-row"><span>${esc(k)}</span>${v ? `<strong>${esc(v)}</strong>` : ''}</div>`);
  const cards = [
    mediaHtml ? paper('', mediaHtml, 'ss-media') : '',
    sides.length ? `<div class="ss-subjects${cover.length ? ' ss-cover-cards' : ''}">${sides.join('')}</div>` : '',
    !mediaHtml && technical ? paper('', technical, 'ss-diagram') : '',
    visual.value && (type === 'stat' || type === 'bignumber') ? paper(visual.value, '', 'ss-value') : '',
    visual.quote && type === 'quote' ? paper('', `<blockquote>${esc(visual.quote)}</blockquote>`) : '',
    rows.length ? `<div class="ss-rows">${rows.join('')}</div>` : '',
    type === 'cta' && visual.button ? `<div class="ss-action">${esc(visual.button)} →</div>` : ''
  ].join('');
  let from = 0;
  const lines = items.map(([k, v], i) => {
    const match = find(v || k, from);
    if (match) from = match.i + 1;
    const t = Math.max(.16, Math.min(duration - .18, match?.t ?? Math.min(speech * .8, .45 + i * .48)));
    const focus = i ? `tl.to('.ss-row:nth-child(${i})',{borderColor:'#2b3a4a',duration:.15},${t});` : '';
    return focus + `tl.fromTo('.ss-row:nth-child(${i + 1})',{opacity:0,x:-18},{opacity:1,x:0,duration:.17},${t});tl.to('.ss-row:nth-child(${i + 1})',{borderColor:'#f9b233',duration:.15},${t});`;
  });
  return {
    html: `<div class="ss-editorial ss-${esc(type || 'statement')}"><header class="ss-banner"><h1>${esc(heading || 'StepperSkip')}</h1></header>${label ? `<p class="ss-deck">${esc(label)}</p>` : ''}<div class="ss-content">${cards}</div></div>`,
    lines,
    hits: []
  };
}

function typeTitle(type) {
  if (type === 'comparison') return 'Karşılaştırma';
  if (type === 'quote') return 'Alıntı';
  return '';
}

function editorialCss(land, accent) {
  return `
.ss-frame{position:absolute;inset:32px;border:1px solid #2b3a4a38;pointer-events:none}
.ss-brush{position:absolute;inset:${land ? '33% 28% 8% 0' : '31% 25% 14% -8%'};background:${accent};opacity:.72;
  clip-path:polygon(0 22%,20% 14%,17% 10%,55% 7%,50% 2%,100% 0,95% 20%,99% 23%,93% 41%,98% 46%,86% 68%,91% 74%,78% 94%,86% 97%,26% 100%,33% 93%,1% 95%,8% 76%,0 73%,6% 51%,0 46%)}
.ss-stage{display:block;inset:${land ? '155px 96px 92px' : '250px 120px 285px 74px'};padding:0;overflow:visible}
.ss-stage .fit{display:block;width:100%;max-width:none;height:auto}
.ss-editorial{display:flex;flex-direction:column;align-items:flex-start;gap:${land ? 24 : 28}px;width:100%;color:#181818}
.ss-banner{position:relative;max-width:100%;padding:17px 32px 21px;color:#f4f1ea;background:${accent};isolation:isolate;
  clip-path:polygon(0 7%,13% 3%,27% 5%,43% 0,57% 4%,74% 1%,87% 4%,100% 0,99% 93%,80% 96%,61% 93%,44% 100%,26% 96%,0 100%)}
.ss-banner::before{content:'';position:absolute;inset:0 10px 3px 9px;background:#181818;z-index:-1;
  clip-path:polygon(0 7%,25% 2%,43% 5%,57% 1%,74% 4%,100% 0,99% 98%,70% 95%,39% 100%,0 96%)}
.ss-banner h1{margin:0;font:800 ${land ? 86 : 76}px/.99 'Barlow Condensed',sans-serif;text-transform:uppercase;overflow-wrap:anywhere}
.ss-deck{margin:0;background:#f4f1ea;padding:7px 12px;font-size:32px;font-weight:600;max-width:100%}
.ss-content{width:100%;display:grid;gap:24px;align-items:start}
.ss-content:empty{display:none}
.ss-paper{position:relative;background:#faf7ef;border:3px solid #2b3a4a;box-shadow:8px 8px 0 #2b3a4a25;
  min-height:165px;padding:27px 30px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;color:#2b3a4a}
.ss-paper::after{content:'';position:absolute;width:132px;height:25px;right:20px;top:-12px;background:#cfbb937d;transform:rotate(5deg)}
.ss-paper b{font:800 55px/1 'Barlow Condensed',sans-serif;color:#181818}
.ss-paper b:empty{display:none}
.ss-paper blockquote{margin:0;font-size:${land ? 54 : 47}px}
.ss-value b{font:700 ${land ? 120 : 100}px/1 'JetBrains Mono',monospace}
.ss-paper svg{width:100%;height:${land ? 175 : 240}px;fill:none;stroke:currentColor;stroke-width:7;stroke-linecap:round;stroke-linejoin:round}
.ss-media:has(+ .ss-subjects),.ss-media:has(+ .ss-rows){justify-self:start}
.ss-media{width:100%;padding:12px;height:${land ? 310 : 485}px}
.ss-media img,.ss-media video{width:100%;height:100%;object-fit:contain}
.ss-subjects{display:grid;gap:${land ? 28 : 20}px;grid-template-columns:${land ? 'repeat(2,minmax(0,1fr))' : '1fr'}}
.ss-cover-cards{grid-template-columns:${land ? 'repeat(2,minmax(0,1fr))' : '1.08fr 1fr'};padding:18px 12px 36px}
.ss-cover-cards .ss-paper:first-child{transform:rotate(-6deg)}
.ss-cover-cards .ss-paper:last-child{transform:rotate(6deg);margin-top:${land ? 18 : 76}px}
.ss-subject ul{margin:12px 0 0;text-align:left;font-size:32px;padding-left:35px}
.ss-rows{display:grid;gap:12px}
.ss-row{display:flex;align-items:baseline;justify-content:space-between;gap:24px;background:#faf7ef;color:#181818;
  border:3px solid #2b3a4a;padding:15px 22px;font-size:34px;font-weight:650}
.ss-row strong{font:650 28px/1.2 'JetBrains Mono',monospace;text-align:right}
.ss-action{justify-self:start;color:#181818;background:${accent};border:2px solid #181818;padding:14px 24px;
  font:700 42px/1 'Barlow Condensed',sans-serif;box-shadow:5px 5px 0 #181818}
${land ? '.ss-content:has(.ss-media + .ss-rows),.ss-content:has(.ss-diagram + .ss-rows){grid-template-columns:1fr 1fr}' : ''}
`;
}

module.exports = { editorialScene, editorialCss };
