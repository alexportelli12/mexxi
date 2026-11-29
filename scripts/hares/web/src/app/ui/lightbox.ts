import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, input, output, signal, viewChild } from '@angular/core';
import { Icon } from './icon';

export interface LightboxImage {
  src: string;
  alt: string;
}

const SWIPE_PX = 50;
const MAX_ZOOM = 4;

/**
 * A screenshot at full size, over everything: swipe for the next, pinch or double-tap to zoom, Esc or the cross to
 * close. It is a native dialog, so focus stays inside and returns to the preview that opened it. The zoom moves the
 * image with a transform set from script, which the page's policy allows.
 */
@Component({
  selector: 'hares-lightbox',
  imports: [Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dialog #dialog aria-label="Screenshot" (close)="closed.emit()" (keydown)="onKey($event)"
      class="m-0 h-dvh max-h-none w-screen max-w-none overflow-hidden border-0 bg-bg p-0 text-text backdrop:bg-bg">
      <div class="flex h-full flex-col">
        <div class="flex h-14 flex-none items-center justify-between pr-1.5 pl-5">
          <span class="tnum text-[15px] font-semibold" aria-live="polite">{{ index() + 1 }} of {{ images().length }}</span>
          <button type="button" class="inline-flex size-11 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-text" aria-label="Close" (click)="close()"><hares-icon name="x" [size]="22" /></button>
        </div>
        <div class="relative min-h-0 flex-1 touch-none select-none" (pointerdown)="down($event)" (pointermove)="move($event)" (pointerup)="up($event)" (pointercancel)="up($event)" (dblclick)="toggleZoom()">
          @if (current(); as image) {
            <img #picture class="absolute inset-0 m-auto max-h-full max-w-full object-contain px-5" [src]="image.src" [alt]="image.alt" draggable="false" />
          }
        </div>
        <div class="flex min-h-14 flex-none items-center justify-between gap-4 px-5 pb-[env(safe-area-inset-bottom)] text-[13.5px] text-muted">
          <span class="min-w-0 truncate">{{ current()?.alt }}</span>
          @if (images().length > 1) {
            <span class="flex flex-none items-center gap-1">
              <button type="button" class="inline-flex size-11 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-text disabled:opacity-40" aria-label="Previous screenshot" [disabled]="index() === 0" (click)="go(-1)"><hares-icon name="back" /></button>
              <button type="button" class="inline-flex size-11 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-text disabled:opacity-40" aria-label="Next screenshot" [disabled]="index() === images().length - 1" (click)="go(1)"><hares-icon name="chevron" /></button>
            </span>
          } @else { <span class="flex-none">Pinch to zoom</span> }
        </div>
      </div>
    </dialog>
  `,
})
export class Lightbox {
  readonly images = input.required<LightboxImage[]>();
  /** The image to show; null keeps the lightbox closed. */
  readonly start = input<number | null>(null);
  readonly closed = output<void>();
  protected readonly index = signal(0);
  protected readonly current = computed(() => this.images()[this.index()] ?? null);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');
  private readonly picture = viewChild<ElementRef<HTMLImageElement>>('picture');
  private readonly pointers = new Map<number, { x: number; y: number }>();
  private zoom = 1;
  private pan = { x: 0, y: 0 };
  private startDistance = 0;
  private startZoom = 1;
  private swipeFrom: { x: number; y: number } | null = null;

  constructor() {
    effect(() => {
      const at = this.start();
      const dialog = this.dialog().nativeElement;
      if (at !== null && !dialog.open) {
        this.index.set(at);
        this.reset();
        dialog.showModal();
      } else if (at === null && dialog.open) dialog.close();
    });
  }

  protected close(): void {
    this.dialog().nativeElement.close();
  }

  protected go(by: number): void {
    const next = Math.min(this.images().length - 1, Math.max(0, this.index() + by));
    if (next === this.index()) return;
    this.index.set(next);
    this.reset();
  }

  protected onKey(event: KeyboardEvent): void {
    if (event.key === 'ArrowRight') this.go(1);
    else if (event.key === 'ArrowLeft') this.go(-1);
  }

  protected toggleZoom(): void {
    this.zoom = this.zoom > 1 ? 1 : 2;
    this.pan = { x: 0, y: 0 };
    this.apply();
  }

  protected down(event: PointerEvent): void {
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (this.pointers.size === 2) {
      this.startDistance = this.distance();
      this.startZoom = this.zoom;
      this.swipeFrom = null;
    } else if (this.pointers.size === 1) this.swipeFrom = { x: event.clientX, y: event.clientY };
  }

  protected move(event: PointerEvent): void {
    const last = this.pointers.get(event.pointerId);
    if (!last) return;
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (this.pointers.size === 2 && this.startDistance > 0) {
      this.zoom = Math.min(MAX_ZOOM, Math.max(1, (this.startZoom * this.distance()) / this.startDistance));
      if (this.zoom === 1) this.pan = { x: 0, y: 0 };
      this.apply();
    } else if (this.pointers.size === 1 && this.zoom > 1) {
      this.pan = { x: this.pan.x + event.clientX - last.x, y: this.pan.y + event.clientY - last.y };
      this.apply();
    }
  }

  protected up(event: PointerEvent): void {
    this.pointers.delete(event.pointerId);
    // A swipe turns the page only when the image isn't zoomed in; zoomed, a drag pans it.
    if (this.swipeFrom && this.zoom === 1 && this.pointers.size === 0) {
      const dx = event.clientX - this.swipeFrom.x;
      const dy = event.clientY - this.swipeFrom.y;
      if (Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(dy)) this.go(dx < 0 ? 1 : -1);
    }
    if (this.pointers.size === 0) this.swipeFrom = null;
  }

  private distance(): number {
    const [a, b] = [...this.pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  private reset(): void {
    this.zoom = 1;
    this.pan = { x: 0, y: 0 };
    this.pointers.clear();
    queueMicrotask(() => this.apply());
  }

  private apply(): void {
    const image = this.picture()?.nativeElement;
    if (image) image.style.transform = this.zoom === 1 ? '' : `translate(${this.pan.x}px, ${this.pan.y}px) scale(${this.zoom})`;
  }
}
