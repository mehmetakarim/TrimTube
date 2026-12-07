import React from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Captions} from './Captions';
import {loadFonts} from './engine';

let mountId=0;
(window as any).SubtleEngine = {
  async mount(element, captions, style, layer="all") {
    const captionText = captions.pages.flatMap(p=>p.words.map(w=>w.text)).join(' ');
    await loadFonts(style,captionText);
    const root=createRoot(element,{identifierPrefix:'subtle-'+(++mountId)+'-'});
    return {
      seek(seconds) {
        flushSync(()=>root.render(<Captions captions={captions} style={style} layer={layer as any} frame={Math.round(seconds*captions.video.fps)}/>));
      },
      dispose() { root.unmount(); }
    };
  }
};
