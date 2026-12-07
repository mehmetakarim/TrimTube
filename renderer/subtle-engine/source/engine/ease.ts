

export const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const easeOut = (t: number) => 1 - (1 - clamp01(t)) ** 3;
export const easeOutQuart = (t: number) => 1 - (1 - clamp01(t)) ** 4;
export const easeOutExpo = (t: number) => bezier(clamp01(t));
export const easeInOut = (t: number) => (1 - Math.cos(Math.PI * clamp01(t))) / 2;
/** Ease out with a small overshoot, settles at 1. */
export const easeOutBack = (t: number, s = 1.2) => 1 + (s + 1) * (clamp01(t) - 1) ** 3 + s * (clamp01(t) - 1) ** 2;
function bezier(x: number) {
  let low = 0, high = 1;
  for(let i=0;i<18;i++) {
    const t=(low+high)/2, u=1-t;
    if(3*u*u*t*.16+3*u*t*t*.3+t*t*t<x)low=t; else high=t;
  }
  return 1-(1-(low+high)/2)**3;
}
let colorCanvas: CanvasRenderingContext2D;
export function colorMix(t: number,a: string,b: string) {
  colorCanvas ||= document.createElement('canvas').getContext('2d')!;
  const parts = (x: string) => {
    colorCanvas.fillStyle='#000'; colorCanvas.fillStyle=x;
    const color=colorCanvas.fillStyle;
    if (color.startsWith('#')) return [1,3,5].map(i=>parseInt(color.slice(i,i+2),16)).concat(1);
    const rgba=color.match(/[\d.]+/g)?.map(Number) || [0,0,0];
    return [rgba[0],rgba[1],rgba[2],rgba[3]??1];
  };
  return 'rgba('+parts(a).map((v,i)=>i===3?mix(v,parts(b)[i],clamp01(t)):Math.round(mix(v,parts(b)[i],clamp01(t)))).join(',')+')';
}
