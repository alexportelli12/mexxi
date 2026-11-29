import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { titles } from '../words';
import { Icon } from './icon';

/**
 * The phone header's main action: a compact amber button that starts a session. It stands out by colour, not
 * size: a 40 pixel circle inside the 56 pixel header row, with the 44 pixel tap area around it.
 */
@Component({
  selector: 'hares-start-button',
  imports: [Icon, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'inline-flex' },
  template: `
    <a routerLink="/start" [attr.aria-label]="label" class="inline-flex size-11 items-center justify-center rounded-full no-underline">
      <span class="inline-flex size-10 items-center justify-center rounded-full bg-amber text-on-amber"><hares-icon name="plus" [size]="20" /></span>
    </a>
  `,
})
export class StartButton {
  protected readonly label = titles.start;
}
