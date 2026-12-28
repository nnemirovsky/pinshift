// A picture of one element, drawn in the page: a styled copy inside an SVG foreignObject, painted to
// a canvas. Nothing leaves the browser except the finished image, and only when a note is saved.
// Where a browser refuses to read such a canvas back, there is simply no picture.

import type { Rect } from '../shared/types.ts';

const COPY = [
  'display', 'position', 'top', 'right', 'bottom', 'left', 'float', 'clear', 'box-sizing', 'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width', 'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius',
  'background-color', 'background-image', 'background-size', 'background-position', 'background-repeat', 'box-shadow', 'opacity', 'overflow-x', 'overflow-y', 'visibility',
  'color', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'text-align', 'text-transform', 'text-decoration-line', 'text-decoration-color',
  'white-space', 'word-break', 'overflow-wrap', 'text-overflow', 'vertical-align', 'list-style-type',
  'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'flex-basis', 'justify-content', 'align-items', 'align-self', 'align-content', 'order', 'gap', 'row-gap', 'column-gap',
  'grid-template-columns', 'grid-template-rows', 'grid-column-start', 'grid-column-end', 'grid-row-start', 'grid-row-end', 'grid-auto-flow',
  'transform', 'transform-origin', 'object-fit', 'fill', 'stroke', 'stroke-width',
];

const MAX_NODES = 600;
const MAX_SIDE = 1600;

function styled(source: Element, budget: { left: number }): Node | null {
  if (budget.left-- <= 0) return null;
  const tag = source.tagName.toLowerCase();
  if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'link' || tag === 'template') return null;
  const cs = getComputedStyle(source);
  if (cs.display === 'none') return null;
  const box = source.getBoundingClientRect();

  // Anything that would pull pixels from another origin (and so make the canvas unreadable) becomes a plain box.
  const foreign = tag === 'img' || tag === 'video' || tag === 'iframe' || tag === 'canvas' || tag === 'object' || tag === 'embed' || tag === 'picture';
  const copy = foreign ? document.createElement('div') : (source.cloneNode(false) as Element);
  let css = '';
  for (const prop of COPY) {
    let value = cs.getPropertyValue(prop);
    if (!value) continue;
    if (prop === 'background-image' && value.includes('url(') && !/url\(["']?data:/.test(value)) value = 'none';
    css += `${prop}:${value};`;
  }
  if (foreign) css += `display:inline-block;width:${box.width}px;height:${box.height}px;background-color:#E3E4E8;`;
  if (copy instanceof HTMLElement || copy instanceof SVGElement) {
    for (const attr of [...copy.attributes]) if (/^on|^(src|srcset|href|action|style|class|id)$/i.test(attr.name) && !(copy instanceof SVGElement && attr.name === 'href')) copy.removeAttribute(attr.name);
    // Through the CSSOM, not setAttribute: a site whose policy forbids inline styles blocks the attribute.
    copy.style.cssText = css;
  }
  if (source instanceof HTMLInputElement || source instanceof HTMLTextAreaElement) {
    // Typed values can be private. Only what the page itself shows as placeholder is kept.
    copy.setAttribute('value', '');
    copy.setAttribute('placeholder', source.type === 'password' ? '' : source.placeholder);
    copy.textContent = '';
    return copy;
  }
  if (foreign) return copy;
  for (const child of source.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) copy.appendChild(document.createTextNode(child.nodeValue ?? ''));
    else if (child.nodeType === Node.ELEMENT_NODE) {
      const made = styled(child as Element, budget);
      if (made) copy.appendChild(made);
    }
  }
  return copy;
}

export interface Shot {
  blob: Blob;
  w: number;
  h: number;
}

export async function captureElement(el: Element): Promise<Shot | null> {
  try {
    const box = el.getBoundingClientRect();
    const w = Math.ceil(box.width);
    const h = Math.ceil(box.height);
    if (w < 2 || h < 2 || w > 6000 || h > 6000) return null;
    const copy = styled(el, { left: MAX_NODES });
    if (!(copy instanceof Element)) return null;
    // The copy sits at the origin of the picture, whatever its place in the page was.
    if (!(copy instanceof HTMLElement || copy instanceof SVGElement)) return null;
    for (const [prop, value] of [['margin', '0'], ['position', 'static'], ['transform', 'none'], ['float', 'none'], ['box-sizing', 'border-box'], ['width', `${box.width}px`], ['height', `${box.height}px`]] as const) copy.style.setProperty(prop, value);
    const page = getComputedStyle(document.body).backgroundColor;
    const wrap = document.createElement('div');
    wrap.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
    wrap.style.cssText = `width:${w}px;height:${h}px;background:${page && page !== 'rgba(0, 0, 0, 0)' ? page : '#fff'};`;
    wrap.appendChild(copy);
    const xml = new XMLSerializer().serializeToString(wrap);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><foreignObject width="100%" height="100%">${xml}</foreignObject></svg>`;
    const image = new Image();
    image.decoding = 'sync';
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('svg'));
      image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
    const scale = Math.min(window.devicePixelRatio || 1, 2, MAX_SIDE / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    return blob && blob.size > 0 ? { blob, w: canvas.width, h: canvas.height } : null;
  } catch {
    return null;
  }
}

/**
 * The real pixels, through the browser's own screen-sharing prompt. Only from a click, and only where
 * the browser can share this one tab (Chromium browsers today). `crop` is in viewport coordinates.
 * `clear` runs once the tab is shared and returns what puts things back.
 */
export async function captureScreen(crop: Rect | null, clear?: () => () => void): Promise<Shot | null> {
  const media = navigator.mediaDevices;
  if (!media || typeof media.getDisplayMedia !== 'function') return null;
  let stream: MediaStream | null = null;
  let restore: (() => void) | null = null;
  try {
    stream = await media.getDisplayMedia({ video: true, audio: false, preferCurrentTab: true } as DisplayMediaStreamOptions);
    // A window or a whole display would show more than the page, at a scale this code cannot know.
    const surface = (stream.getVideoTracks()[0]?.getSettings() as { displaySurface?: string } | undefined)?.displaySurface;
    if (surface !== 'browser') return null;
    // Only now, with the tab shared, does the caller take its own things out of the picture: a prompt
    // that is never answered must not leave them hidden.
    restore = clear?.() ?? null;
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    await video.play();
    await new Promise((resolve) => setTimeout(resolve, 250));
    const sx = video.videoWidth / window.innerWidth;
    const sy = video.videoHeight / window.innerHeight;
    const area = crop ?? { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, MAX_SIDE / Math.max(area.w * sx, area.h * sy));
    canvas.width = Math.max(1, Math.round(area.w * sx * scale));
    canvas.height = Math.max(1, Math.round(area.h * sy * scale));
    canvas.getContext('2d')?.drawImage(video, area.x * sx, area.y * sy, area.w * sx, area.h * sy, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    return blob ? { blob, w: canvas.width, h: canvas.height } : null;
  } catch {
    return null;
  } finally {
    restore?.();
    stream?.getTracks().forEach((track) => track.stop());
  }
}

export const canCaptureScreen = (): boolean => typeof navigator.mediaDevices?.getDisplayMedia === 'function';
