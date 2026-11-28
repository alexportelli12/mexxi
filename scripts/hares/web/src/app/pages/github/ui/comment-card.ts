import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RelativeTime } from '../../../core/relative-time';
import type { ThreadComment } from '../models';
import { Prose } from './prose';

/** One general comment on the pull request, not tied to a line of the diff. */
@Component({
  selector: 'hares-comment-card',
  imports: [Prose, RelativeTime],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <article class="card">
      <div class="comment">
        <span class="gh-faint"><b>{{ comment().mine ? 'You' : comment().author }}</b>, <hares-time [iso]="comment().createdAt" /></span>
        <hares-prose [body]="comment().bodyHtml" [small]="true" />
      </div>
    </article>
  `,
})
export class CommentCard {
  readonly comment = input.required<ThreadComment>();
}
