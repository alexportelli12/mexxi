import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Button } from '../ui/button';
import { TopBar } from '../ui/top-bar';

@Component({
  imports: [RouterLink, Button, TopBar],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gap-4 lg:px-0' },
  template: `
    <hares-top-bar title="Not found" back="/" backLabel="Back to Now" [heading]="false" />
    <h1 class="mx-5 mt-8 text-[30px] lg:mx-0 leading-[1.1] font-semibold tracking-[-0.026em]">This page doesn’t exist</h1>
    <p class="mx-5 max-w-[32ch] lg:mx-0 text-base leading-[1.45] text-muted">The link may be from an older version. Everything that needs you is on Now.</p>
    <a hares-button variant="primary" class="mx-5 self-start lg:mx-0" routerLink="/">Go to Now</a>
  `,
})
export class NotFoundPage {}
