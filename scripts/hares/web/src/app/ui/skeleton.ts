import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

export type SkeletonShape = 'heading' | 'sessions' | 'prs' | 'issues' | 'ci' | 'detail' | 'transcript';

/**
 * Grey shapes where the rows will be, drawn like the real rows (a session row, a pull request row with its
 * button), so nothing moves when the data lands. They shimmer slowly and hold still under reduced motion
 * (.sk in styles.css). Classes only: the GitHub screens' policy refuses inline styles.
 */
@Component({
  selector: 'hares-skeleton',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex flex-col', role: 'status', 'aria-label': 'Loading', 'aria-busy': 'true' },
  template: `
    @switch (shape()) {
      @case ('heading') {
        <div class="flex flex-col gap-3 pt-2 pb-2">
          <span class="sk h-8.5 w-[82%] rounded-[10px]"></span><span class="sk h-8.5 w-[58%] rounded-[10px]"></span>
          <span class="sk h-4 w-[74%]"></span><span class="sk mt-3 h-11 w-full rounded-[14px]"></span>
        </div>
      }
      @case ('sessions') {
        <div class="border-b border-line pb-2"><span class="sk h-5 w-24"></span></div>
        @for (row of rows(); track row) {
          <div class="flex gap-3.5 border-b border-line py-4.5">
            <span class="sk mt-1.25 size-2.5 flex-none rounded-full"></span>
            <div class="flex flex-1 flex-col gap-2"><span class="sk h-4.25 w-[70%]"></span><span class="sk h-3.5 w-[88%]"></span><span class="sk h-3.25 w-[40%]"></span></div>
          </div>
        }
      }
      @case ('prs') {
        @for (row of rows(); track row) {
          <div class="flex items-center gap-4 border-b border-line py-4.5">
            <div class="flex flex-1 flex-col gap-2"><span class="sk h-3.25 w-[46%]"></span><span class="sk h-4.25 w-[86%]"></span><span class="sk h-4.25 w-[62%]"></span><span class="sk h-3.25 w-[52%]"></span></div>
            <span class="sk h-11 w-21 flex-none rounded-[14px]"></span>
          </div>
        }
      }
      @case ('issues') {
        @for (row of rows(); track row) {
          <div class="flex items-center gap-4 border-b border-line py-4">
            <div class="flex flex-1 flex-col gap-2"><span class="sk h-4.25 w-[84%]"></span><span class="sk h-4.25 w-[56%]"></span><span class="sk h-3.25 w-[30%]"></span></div>
          </div>
        }
      }
      @case ('ci') {
        @for (row of rows(); track row) {
          <div class="flex items-center gap-4 border-b border-line py-4">
            <div class="flex flex-1 flex-col gap-2"><span class="sk h-4.25 w-[44%]"></span><span class="sk h-3.5 w-[30%]"></span></div>
            <span class="sk h-3.5 w-26 flex-none"></span>
          </div>
        }
      }
      @case ('detail') {
        <div class="flex flex-col gap-3 py-3">
          <span class="sk h-3.5 w-[55%]"></span><span class="sk h-7 w-[90%] rounded-[10px]"></span><span class="sk h-7 w-[64%] rounded-[10px]"></span>
          <span class="sk mt-2 h-3.5 w-[40%]"></span>
          @for (row of rows(); track row) { <span class="sk mt-2 h-4 w-full"></span><span class="sk h-4 w-[92%]"></span><span class="sk h-4 w-[70%]"></span> }
        </div>
      }
      @case ('transcript') {
        <div class="flex flex-col gap-4 py-2">
          @for (row of rows(); track row) {
            <span class="sk h-11 w-[70%] self-end rounded-[20px]"></span>
            <div class="flex flex-col gap-2"><span class="sk h-4 w-[94%]"></span><span class="sk h-4 w-[88%]"></span><span class="sk h-4 w-[60%]"></span></div>
          }
        </div>
      }
    }
  `,
})
export class Skeleton {
  readonly shape = input<SkeletonShape>('sessions');
  readonly count = input(3);
  protected readonly rows = computed(() => Array.from({ length: this.count() }, (_, index) => index));
}
