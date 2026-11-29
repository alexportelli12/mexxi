import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { clockTime } from '../core/session-view';
import type { RunStep, RunTrack } from '../models';
import { workflowName, workspaceToolName } from '../words';
import { Icon } from './icon';
import { Sheet } from './sheet';

const BAR: Record<RunStep['state'], string> = { done: 'bg-teal', current: 'bg-amber', failed: 'bg-red', pending: 'bg-strong' };

/** "checking, step 4 of 6", "built failed", "done, PR 12 is green" (with its number sign): where a run stands, in words. */
export function runLine(track: RunTrack): string {
  const failed = track.steps.find((step) => step.state === 'failed');
  if (failed) return `${failed.label.toLowerCase()} failed`;
  const index = track.steps.findIndex((step) => step.state === 'current');
  if (index < 0) return track.pr ? `done, PR #${track.pr.number} is green` : 'done';
  return `${track.steps[index].label.toLowerCase()}, step ${index + 1} of ${track.steps.length}`;
}

/**
 * A workflow run's six steps, read from the workspace tool's own record: as a line of bars with a caption on a Now
 * card, or under a session's header. Either opens the details: each step with its time, and the branch, worktree,
 * port, last verify, evidence commit, pull request and CI.
 */
@Component({
  selector: 'hares-run-track',
  imports: [Icon, Sheet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (variant() === 'header') {
      <button type="button" class="flex min-h-11 w-full cursor-pointer flex-col gap-1.5 border-0 bg-transparent px-5 pt-1 pb-3 text-left text-text" [attr.aria-label]="label()" (click)="open.set(true)">
        <span class="flex min-h-6 items-center justify-between gap-3 text-[13.5px]">
          <span class="truncate"><b class="font-semibold">{{ workflow }} run</b><span class="text-muted">&nbsp;{{ line() }}</span></span>
          <span class="inline-flex flex-none items-center text-faint">Details<hares-icon name="chevron" [size]="16" /></span>
        </span>
        <span aria-hidden="true" class="flex gap-0.75">@for (step of track().steps; track step.key) { <span class="h-1 flex-1 rounded-sm" [class]="bar(step)"></span> }</span>
      </button>
    } @else {
      <button type="button" class="flex min-h-11 w-full cursor-pointer flex-col justify-center gap-1.5 border-0 bg-transparent py-1 text-left" [attr.aria-label]="label()" (click)="open.set(true)">
        <span aria-hidden="true" class="flex w-full gap-0.75">@for (step of track().steps; track step.key) { <span class="h-1 flex-1 rounded-sm" [class]="bar(step)"></span> }</span>
        <span class="text-[13px] text-faint">{{ workflow }} run: {{ line() }}</span>
      </button>
    }

    <hares-sheet [open]="open()" [heading]="workflow + ' run'" (closed)="open.set(false)">
      <p class="mx-3 -mt-1 mb-2 text-sm text-muted">From {{ tool }}’s own record of the run.</p>
      <ol class="mx-3 flex flex-col">
        @for (step of track().steps; track step.key) {
          <li class="flex gap-3 py-2.5">
            <span aria-hidden="true" class="mt-0.5 inline-flex size-5 flex-none items-center justify-center rounded-full" [class]="dot(step)">
              @if (step.state === 'done') { <hares-icon name="check" [size]="13" /> } @else if (step.state === 'failed') { <hares-icon name="x" [size]="13" /> }
            </span>
            <span class="flex min-w-0 flex-1 flex-col gap-0.5">
              <span class="flex justify-between gap-3">
                <span class="text-[15.5px] font-semibold" [class.text-muted]="step.state === 'pending'">{{ step.label }}<span class="sr-only">, {{ stateWord(step) }}</span></span>
                <span class="tnum flex-none text-[13px] text-faint">{{ step.state === 'current' ? 'now' : step.at ? time(step.at) : '' }}</span>
              </span>
              @if (step.detail) { <span class="text-[13.5px] text-faint">{{ step.detail }}</span> }
            </span>
          </li>
        }
      </ol>
      <dl class="mx-3 mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2.5 border-t border-line pt-4 text-[14.5px]">
        @if (track().branch) { <dt class="text-faint">Branch</dt><dd class="font-mono text-[13px] break-all">{{ track().branch }}</dd> }
        @if (track().worktree) { <dt class="text-faint">Worktree</dt><dd class="font-mono text-[13px] break-all">{{ track().worktree }}</dd> }
        @if (track().port) { <dt class="text-faint">Dev server</dt><dd>Port {{ track().port }}</dd> }
        <dt class="text-faint">Last verify</dt>
        <dd>@if (track().lastVerify; as verify) { <span [class]="verify.passed ? 'text-teal' : 'text-red'">{{ verify.passed ? 'Green' : 'Red' }}</span>{{ verify.headSha ? ' on ' + verify.headSha : '' }}{{ verify.durationMs ? ', ' + duration(verify.durationMs) : '' }} } @else { Not run yet }</dd>
        <dt class="text-faint">Evidence</dt><dd>{{ track().evidenceCommit ? 'Recorded for ' + track().evidenceCommit : 'Not recorded yet' }}</dd>
        <dt class="text-faint">PR</dt>
        <dd>@if (track().pr; as pr) { <a class="text-text underline underline-offset-3" [href]="pr.url" target="_blank" rel="noopener noreferrer">#{{ pr.number }}</a> } @else { Not opened yet }</dd>
        <dt class="text-faint">CI</dt><dd>{{ ciWord() }}</dd>
      </dl>
    </hares-sheet>
  `,
})
export class RunTrackView {
  readonly track = input.required<RunTrack>();
  readonly variant = input<'row' | 'header'>('row');
  protected readonly workflow = workflowName;
  protected readonly tool = workspaceToolName;
  protected readonly open = signal(false);
  protected readonly line = computed(() => runLine(this.track()));
  protected readonly label = computed(() => `${workflowName} run: ${this.line()}. Show the run's details`);
  protected readonly ciWord = computed(() => ({ green: 'Green', failed: 'A check failed', pending: 'Running' } as Record<string, string>)[this.track().ci ?? ''] ?? 'Not waited for yet');
  protected bar = (step: RunStep): string => BAR[step.state];
  protected dot = (step: RunStep): string =>
    step.state === 'done' ? 'bg-teal-soft text-teal' : step.state === 'failed' ? 'bg-red-soft text-red' : step.state === 'current' ? 'border-2 border-amber' : 'border-2 border-strong';
  protected stateWord = (step: RunStep): string => ({ done: 'done', current: 'in progress', failed: 'failed', pending: 'not yet' })[step.state];
  protected time = (iso: string): string => clockTime(iso);
  protected duration = (ms: number): string => {
    const seconds = Math.round(ms / 1000);
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
  };
}
