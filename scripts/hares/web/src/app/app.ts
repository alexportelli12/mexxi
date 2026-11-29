import { ChangeDetectionStrategy, Component, HostListener, effect, inject, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { LiveService } from './core/live';
import { ScrollMemory } from './core/scroll-memory';
import { clockTime } from './core/session-view';
import { ThemeService } from './core/theme';
import { Viewport } from './core/viewport';
import { Icon, type IconName } from './ui/icon';
import { Lantern } from './ui/lantern';
import { brand, documentTitle } from './words';

interface NavItem {
  path: string;
  label: string;
  icon: IconName;
  exact: boolean;
}

/**
 * The screens the bottom bar belongs to on a phone: the four main tabs and nothing else. A session, Start,
 * Settings, an issue, a new issue and a pull request's detail (which has its own Review and Merge bar) use the
 * whole screen.
 */
export const NAV_PATHS = /^\/(?:prs|issues|ci)?\/?(?:$|[?#])/;

@Component({
  imports: [RouterOutlet, RouterLink, RouterLinkActive, Icon, Lantern],
  selector: 'hares-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-h-dvh flex-col' },
  template: `
    <a href="#main" class="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-xl focus:bg-amber focus:px-4 focus:py-3 focus:text-on-amber">Skip to content</a>

    @if (viewport.desktop()) {
      <header class="sticky top-0 z-30 border-b border-line bg-bg">
        <div class="mx-auto flex max-w-[1280px] items-center gap-10 px-8">
          <a routerLink="/" class="inline-flex min-h-11 items-center gap-2.5 text-text no-underline" [attr.aria-label]="brand + ', Now'">
            <hares-lantern [phase]="live.counts().waiting ? 'waiting' : live.counts().working ? 'working' : 'idle'" />
            <span class="text-xl font-bold tracking-[-0.025em]">{{ brand }}</span>
          </a>
          <nav class="flex gap-7" aria-label="Main">
            @for (item of nav; track item.path) {
              <a [routerLink]="item.path" routerLinkActive="font-semibold text-text shadow-[inset_0_-2px_0_var(--amber)]" [routerLinkActiveOptions]="{ exact: item.exact }" ariaCurrentWhenActive="page"
                class="-mx-1.5 inline-flex min-h-16 min-w-11 items-center justify-center px-1.5 text-[15px] font-medium text-muted no-underline hover:text-text">
                {{ item.label }}
                @if (item.path === '/prs' && live.boardCount(); as count) {
                  <span class="ml-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-amber px-1.5 text-xs leading-none font-bold whitespace-nowrap tabular-nums text-on-amber"><span aria-hidden="true">{{ shortCount(count) }}</span><span class="sr-only">{{ count }} to review</span></span>
                }
                @if (item.path === '/ci' && live.health()?.board?.mainRed) {
                  <span class="ml-2 inline-block size-1.75 rounded-full bg-red"></span><span class="sr-only"> main is red</span>
                }
              </a>
            }
          </nav>
          <span class="flex-1"></span>
          <span class="inline-flex items-center gap-1.5 text-[13px] font-medium" [class]="live.offline() ? 'text-red' : 'text-teal'">
            <span aria-hidden="true" class="size-1.5 rounded-full" [class]="live.offline() ? 'bg-red' : 'bg-teal'"></span>{{ host() }} {{ live.offline() ? 'offline' : 'live' }}
          </span>
          <a routerLink="/settings" aria-label="Settings" title="Settings" class="inline-flex size-11 items-center justify-center rounded-full text-muted no-underline hover:text-text"><hares-icon name="gear" [size]="22" /></a>
          <a routerLink="/start" aria-label="Start a session" title="Start a session (N)" class="inline-flex min-h-11 items-center gap-1.5 rounded-[14px] bg-amber pr-4 pl-3 text-[15px] font-semibold text-on-amber no-underline">
            <hares-icon name="plus" [size]="18" />Start<span class="ml-1 font-medium opacity-60" aria-hidden="true">N</span>
          </a>
        </div>
        @if (strip()) {
          <div role="status" class="flex h-7 items-center bg-red-soft text-[13px] font-medium text-text">
            <span class="mx-auto flex w-full max-w-[1280px] items-center gap-2 px-8"><span aria-hidden="true" class="size-1.5 rounded-full bg-red"></span>{{ strip() }}</span>
          </div>
        }
      </header>
    }

    <main id="main" tabindex="-1" class="flex w-full min-w-0 flex-1 flex-col outline-none lg:mx-auto lg:max-w-[1280px] lg:px-8 lg:pt-10 lg:pb-12" [class.pb-[calc(5.5rem+env(safe-area-inset-bottom))]]="showNav() && !viewport.desktop()">
      <router-outlet />
    </main>

    @if (showNav() && !viewport.desktop()) {
      <nav class="fixed inset-x-0 bottom-0 z-20 grid grid-cols-4 border-t border-line bg-bg px-1.5 pt-1 pb-[calc(1.375rem+env(safe-area-inset-bottom))]" aria-label="Main">
        @for (item of nav; track item.path) {
          <a [routerLink]="item.path" routerLinkActive="font-semibold text-text" #here="routerLinkActive" [routerLinkActiveOptions]="{ exact: item.exact }" ariaCurrentWhenActive="page"
            class="relative flex min-h-13.5 flex-col items-center justify-center gap-1 text-[12.5px] font-medium text-faint no-underline">
            <span class="relative inline-flex">
              <hares-icon [name]="item.icon" [size]="22" />
              @if (item.path === '/prs' && live.boardCount(); as count) {
                <!-- A pill that grows from a circle with the digits. It sits in the icon's narrow box, where the page's
                     overflow-wrap: anywhere would break "10" onto two lines, so it never wraps and sets its own line height. -->
                <span class="absolute -top-1 left-[calc(50%+6px)] box-border inline-flex h-5 min-w-5 items-center justify-center rounded-full border-2 border-bg bg-amber px-1 text-[11px] leading-none font-bold whitespace-nowrap tabular-nums text-on-amber"><span aria-hidden="true">{{ shortCount(count) }}</span><span class="sr-only">{{ count }} to review</span></span>
              }
              @if (item.path === '/ci' && live.health()?.board?.mainRed) {
                <span class="absolute -top-0.5 -right-1 size-2 rounded-full border-2 border-bg bg-red"></span><span class="sr-only"> main is red</span>
              }
            </span>
            {{ item.label }}
            @if (here.isActive) { <span aria-hidden="true" class="absolute top-0 h-0.75 w-5 rounded-b-[3px] bg-amber"></span> }
          </a>
        }
      </nav>
    }
  `,
})
export class App {
  protected readonly live = inject(LiveService);
  protected readonly viewport = inject(Viewport);
  protected readonly brand = brand;
  protected readonly nav: NavItem[] = [
    { path: '/', label: 'Now', icon: 'now', exact: true },
    { path: '/prs', label: 'Pull requests', icon: 'pr', exact: false },
    { path: '/issues', label: 'Issues', icon: 'issue', exact: false },
    { path: '/ci', label: 'CI', icon: 'ci', exact: false },
  ];
  private readonly router = inject(Router);
  protected readonly showNav = signal(NAV_PATHS.test(this.router.url));
  protected host = () => this.live.health()?.host ?? 'atlas';
  /** The count on the Pull requests tab: up to two digits, then 99+, so the badge stays a short pill. */
  protected shortCount = (count: number) => (count > 99 ? '99+' : String(count));
  /** The desktop header's thin strip while atlas can't be reached; on a phone each screen's top bar carries it. */
  protected readonly strip = () => {
    if (!this.live.offline() && this.live.connection() !== 'reconnecting') return '';
    const at = this.live.lastSeenLabel();
    return `Reconnecting to ${this.host()}.${at ? ` What you see is from ${clockTime(at)}.` : ''}`;
  };

  constructor() {
    inject(ThemeService);
    inject(ScrollMemory).start();
    const title = inject(Title);
    effect(() => title.setTitle(documentTitle(this.live.needsCount())));
    this.live.start();
    this.router.events.pipe(filter((event) => event instanceof NavigationEnd)).subscribe((event) => this.showNav.set(NAV_PATHS.test((event as NavigationEnd).urlAfterRedirects)));
  }

  /** N starts a session from anywhere on a desktop, unless the keys are going into a field. */
  @HostListener('document:keydown', ['$event'])
  protected onKey(event: KeyboardEvent): void {
    if (!this.viewport.desktop() || event.key.toLowerCase() !== 'n' || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
    void this.router.navigate(['/start']);
  }
}
