import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, input, signal, viewChild } from '@angular/core';
import { Lightbox, type LightboxImage } from '../../../ui/lightbox';
import { imageOrigin, prepareHtml } from '../render-html';

const SVG = 'http://www.w3.org/2000/svg';

/** The copy icon of the design, built with DOM calls: this markup is added after Angular's sanitiser has run. */
function copyIcon(): SVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [name, value] of [['width', '18'], ['height', '18'], ['viewBox', '0 0 20 20'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.8'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']]) svg.setAttribute(name, value);
  const rect = document.createElementNS(SVG, 'rect');
  for (const [name, value] of [['x', '7'], ['y', '7'], ['width', '9'], ['height', '9'], ['rx', '2']]) rect.setAttribute(name, value);
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M13 7V5.5A1.5 1.5 0 0 0 11.5 4h-6A1.5 1.5 0 0 0 4 5.5v6A1.5 1.5 0 0 0 5.5 13H7');
  svg.append(rect, path);
  return svg;
}

/** A paragraph that holds only images (each maybe inside its link) and line breaks: a row of screenshots. */
function onlyImages(element: Element): boolean {
  if (element.tagName !== 'P' || !element.querySelector('img')) return false;
  return [...element.childNodes].every((node) => {
    if (node.nodeType === Node.TEXT_NODE) return !node.textContent?.trim();
    const el = node as Element;
    return el.tagName === 'IMG' || el.tagName === 'BR' || (el.tagName === 'A' && el.children.length === 1 && el.firstElementChild?.tagName === 'IMG' && !el.textContent?.trim());
  });
}

/**
 * Rendered Markdown: a pull request's description or a comment from GitHub, or a session's message rendered by the
 * server. It is bound with [innerHTML], so Angular's sanitiser runs on it again; it is never marked trusted. After
 * it renders, each code block gets its file name (when the fence named one) and a copy button, and screenshots
 * become previews side by side that open full size in a lightbox.
 */
@Component({
  selector: 'hares-prose',
  imports: [Lightbox],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div #box class="gh-prose" [class.small]="small()" [innerHTML]="html()"></div>
    @if (shots().length) { <hares-lightbox [images]="shots()" [start]="openAt()" (closed)="openAt.set(null)" /> }
  `,
})
export class Prose {
  readonly body = input.required<string>();
  readonly small = input(false);
  protected readonly html = computed(() => prepareHtml(this.body()));
  protected readonly shots = signal<LightboxImage[]>([]);
  protected readonly openAt = signal<number | null>(null);
  private readonly box = viewChild.required<ElementRef<HTMLElement>>('box');

  constructor() {
    afterRenderEffect(() => {
      this.html();
      const box = this.box().nativeElement;
      this.codeBlocks(box);
      this.screenshots(box);
    });
  }

  private codeBlocks(box: HTMLElement): void {
    for (const pre of box.querySelectorAll<HTMLElement>('pre:not([data-ready])')) {
      pre.dataset['ready'] = '';
      // A code block scrolls sideways inside itself, so it takes focus: a keyboard can scroll it too.
      pre.tabIndex = 0;
      let frame = pre.parentElement;
      if (!frame?.classList.contains('md-highlight')) {
        frame = document.createElement('div');
        frame.className = 'md-highlight';
        pre.replaceWith(frame);
        frame.append(pre);
      }
      const label = frame.querySelector(':scope > .md-highlight-source');
      const head = document.createElement('div');
      head.className = 'gh-code-head';
      const name = document.createElement('span');
      name.textContent = label?.textContent ?? '';
      label?.remove();
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'gh-copy';
      button.setAttribute('aria-label', name.textContent ? `Copy ${name.textContent}` : 'Copy the code');
      button.append(copyIcon());
      const said = document.createElement('span');
      said.className = 'gh-sr';
      said.setAttribute('role', 'status');
      button.addEventListener('click', async () => {
        const code = pre.textContent ?? '';
        let copied = false;
        try {
          await navigator.clipboard.writeText(code);
          copied = true;
        } catch {
          copied = false;
        }
        said.textContent = copied ? 'Copied' : 'Select the code and copy it';
        setTimeout(() => (said.textContent = ''), 2000);
      });
      head.append(name, button, said);
      frame.insertBefore(head, pre);
    }
  }

  private screenshots(box: HTMLElement): void {
    if (box.dataset['shots'] === this.html()) return;
    box.dataset['shots'] = this.html();
    const images = [...box.querySelectorAll<HTMLImageElement>('img')].filter((image) => !image.closest('pre'));
    const shots: LightboxImage[] = images.map((image) => ({ src: image.getAttribute('src') ?? '', alt: image.getAttribute('alt') ?? '' }));
    const open = (image: HTMLImageElement, alt: string): HTMLButtonElement => {
      const at = images.indexOf(image);
      const src = image.getAttribute('src') ?? '';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'gh-shot';
      button.setAttribute('aria-label', `Open screenshot ${at + 1} of ${images.length}${alt ? `: ${alt}` : ''}`);
      // Looked up when tapped: an image that failed to load has left the slides since.
      button.addEventListener('click', () => this.openAt.set(Math.max(0, this.shots().findIndex((shot) => shot.src === src))));
      return button;
    };
    // Paragraphs of images in a row become one grid, so a before and an after sit side by side.
    const rows: Element[][] = [];
    for (const child of [...box.children]) {
      if (onlyImages(child)) {
        const previous = rows.at(-1);
        if (previous && previous.at(-1)?.nextElementSibling === child) previous.push(child);
        else rows.push([child]);
      }
    }
    for (const row of rows) {
      const grid = document.createElement('div');
      grid.className = 'gh-shots';
      let count = 0;
      for (const paragraph of row) {
        for (const image of paragraph.querySelectorAll('img')) {
          const alt = image.getAttribute('alt') ?? '';
          const figure = document.createElement('figure');
          const button = open(image, alt);
          button.append(image);
          figure.append(button);
          if (alt) {
            const caption = document.createElement('figcaption');
            caption.textContent = alt;
            figure.append(caption);
          }
          grid.append(figure);
          count += 1;
        }
      }
      row[0].replaceWith(grid);
      for (const paragraph of row.slice(1)) paragraph.remove();
      const note = document.createElement('p');
      note.className = 'gh-shots-note';
      note.textContent = `${count} ${count === 1 ? 'screenshot' : 'screenshots'}. Tap one to see it full size.`;
      grid.after(note);
    }
    // An image inside running text opens the same way.
    for (const image of images.filter((candidate) => !candidate.closest('.gh-shot'))) {
      const link = image.parentElement?.tagName === 'A' && image.parentElement.children.length === 1 ? image.parentElement : null;
      const button = open(image, image.getAttribute('alt') ?? '');
      (link ?? image).replaceWith(button);
      button.append(image);
    }
    for (const image of images) this.fallback(image);
    this.shots.set(shots);
  }

  /** An image GitHub won't send becomes a tappable line that opens it on GitHub, so a table row is never left blank. */
  private fallback(image: HTMLImageElement): void {
    const swap = () => {
      const holder = image.closest('.gh-shot') ?? image;
      const figure = holder.parentElement?.tagName === 'FIGURE' ? holder.parentElement : null;
      const link = document.createElement('a');
      link.className = 'gh-shot-missing';
      link.href = imageOrigin(image.getAttribute('src') ?? '');
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const alt = image.getAttribute('alt') ?? '';
      link.textContent = `${alt || 'This image'} couldn’t load here. Open it on GitHub.`;
      // A caption would repeat the alt text the link now says.
      figure?.querySelector('figcaption')?.remove();
      holder.replaceWith(link);
      // The lightbox shows only images that loaded, so swiping never lands on an empty slide.
      const failed = image.getAttribute('src');
      this.shots.update((shots) => shots.filter((shot) => shot.src !== failed));
    };
    // An image that already failed (the browser tried a source and got no picture) won't fire error again.
    if (image.complete && image.naturalWidth === 0 && image.currentSrc) swap();
    else image.addEventListener('error', swap, { once: true });
  }
}
