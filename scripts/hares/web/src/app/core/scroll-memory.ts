import { Injectable, inject } from '@angular/core';
import { NavigationEnd, NavigationStart, Router } from '@angular/router';

/** The four screens of the bottom bar: each keeps its own place, whichever way it is reached. */
export const MAIN_TABS = ['/', '/prs', '/issues', '/ci'] as const;

const pathOf = (url: string): string => url.split(/[?#]/)[0] || '/';

/** Where a scroll position is kept: a main tab under its own path, any other screen under its whole URL. */
export function scrollKey(url: string): string {
  const path = pathOf(url);
  return (MAIN_TABS as readonly string[]).includes(path) ? path : url;
}

/**
 * Where a screen opens. Back and forward return to where it was; a main tab returns to its own place; a newly
 * opened screen starts at the top. A session keeps its own scroll (it opens at the latest message), so 'own'.
 */
export function scrollTarget(url: string, trigger: 'imperative' | 'popstate' | 'hashchange', saved: ReadonlyMap<string, number>): number | 'own' {
  if (/^\/s\/[^/]+\/?$/.test(pathOf(url))) return 'own';
  const key = scrollKey(url);
  if (trigger === 'popstate' || key !== url || (MAIN_TABS as readonly string[]).includes(key)) return saved.get(key) ?? 0;
  return 0;
}

/** How long a restore keeps trying while the screen's content loads in under it. */
const RESTORE_MS = 1500;
/** A restored place must hold this many frames in a row before the restore stops. */
const HOLD_FRAMES = 4;

/**
 * Keeps each screen's scroll position and puts it back, instead of the browser's single guess. A position is
 * restored as soon as the page is tall enough for it: skeletons reserve the room, so that is usually at once.
 * Any touch, wheel or key from the person stops a restore that is still waiting.
 */
@Injectable({ providedIn: 'root' })
export class ScrollMemory {
  private readonly router = inject(Router);
  private readonly saved = new Map<string, number>();
  private trigger: 'imperative' | 'popstate' | 'hashchange' = 'imperative';
  private cancel: (() => void) | null = null;

  start(): void {
    if (typeof window === 'undefined') return;
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
    this.router.events.subscribe((event) => {
      if (event instanceof NavigationStart) {
        this.saved.set(scrollKey(this.router.url), window.scrollY);
        this.trigger = event.navigationTrigger ?? 'imperative';
      } else if (event instanceof NavigationEnd) {
        const target = scrollTarget(event.urlAfterRedirects, this.trigger, this.saved);
        if (target !== 'own') this.restore(target);
      }
    });
  }

  private restore(y: number): void {
    this.cancel?.();
    const started = performance.now();
    let frame = 0;
    const stop = () => {
      cancelAnimationFrame(frame);
      for (const type of ['touchstart', 'wheel', 'keydown'] as const) window.removeEventListener(type, stop);
      this.cancel = null;
    };
    for (const type of ['touchstart', 'wheel', 'keydown'] as const) window.addEventListener(type, stop, { passive: true, once: true });
    this.cancel = stop;
    // The screen being left can still be in the page for a frame or two, tall enough to take the position at once;
    // so the place counts as restored only once it has held for a few frames after the new screen drew.
    let held = 0;
    const step = () => {
      window.scrollTo({ top: y, behavior: 'instant' as ScrollBehavior });
      held = Math.abs(window.scrollY - y) < 2 ? held + 1 : 0;
      if (held >= HOLD_FRAMES || performance.now() - started > RESTORE_MS) stop();
      else frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  }
}
