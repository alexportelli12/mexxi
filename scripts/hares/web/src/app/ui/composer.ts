import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, input, model, output, signal, viewChild } from '@angular/core';
import { Button } from './button';
import { Icon } from './icon';

/** How many lines the box grows to before it scrolls; past that, the full-screen editor is the place to write. */
export const MAX_LINES = 7;

/** "6 lines. Pasted text keeps its line breaks." under a message of more than one line; nothing for one line. */
export function linesHint(text: string): string {
  const lines = text.replace(/\n+$/, '').split('\n').length;
  return lines > 1 ? `${lines} lines. Pasted text keeps its line breaks.` : '';
}

/**
 * The box for a message to a session. It grows with the text up to seven lines, keeps every line break (Enter is a
 * new line; the Send button or Ctrl or Cmd and Enter sends), and opens a full-screen editor for longer text. The
 * text is the parent's (a model), so a failed send keeps it.
 */
@Component({
  selector: 'hares-composer',
  imports: [Button, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <form class="flex items-end gap-2" (submit)="submit($event)">
      <div class="relative min-w-0 flex-1 rounded-2xl border bg-surface" [class]="text().includes('\n') ? 'border-amber' : 'border-strong'">
        <label [for]="fieldId()" class="sr-only">{{ label() }}</label>
        <textarea #box [id]="fieldId()" [name]="fieldId()" rows="1" class="block max-h-[calc(7*1.5rem+1.5rem)] min-h-13 w-full resize-none border-0 bg-transparent py-3 pr-11 pl-4 text-base leading-6 text-text outline-none"
          [placeholder]="placeholder()" autocomplete="off" [value]="text()" (input)="typed($event)" (keydown)="key($event)"></textarea>
        <button type="button" class="absolute top-1 right-0.5 inline-flex size-11 cursor-pointer items-center justify-center rounded-xl border-0 bg-transparent text-faint hover:text-text" aria-label="Write in a bigger editor" (click)="full.set(true)"><hares-icon name="expand" [size]="18" /></button>
      </div>
      <button hares-button type="submit" [variant]="text().trim() ? 'primary' : 'quiet'" [disabled]="!text().trim() || busy()">{{ sendLabel() }}</button>
    </form>
    @if (hint()) { <p class="mt-2 px-1 text-[13px] text-faint" aria-live="polite">{{ hint() }}</p> }

    <dialog #editor [attr.aria-labelledby]="fieldId() + '-editor'" (close)="full.set(false)" class="m-0 h-dvh max-h-none w-screen max-w-none border-0 bg-bg p-0 text-text backdrop:bg-bg">
      <form class="flex h-full flex-col pb-[env(safe-area-inset-bottom)]" (submit)="submit($event)">
        <div class="flex h-14 flex-none items-center justify-between border-b border-line px-1.5">
          <button hares-button variant="ghost" size="sm" type="button" (click)="full.set(false)">Done</button>
          <h2 [id]="fieldId() + '-editor'" class="text-[17px] font-semibold">{{ label() }}</h2>
          <button hares-button variant="primary" size="sm" type="submit" [disabled]="!text().trim() || busy()">{{ sendLabel() }}</button>
        </div>
        <label [for]="fieldId() + '-full'" class="sr-only">{{ label() }}</label>
        <textarea #big [id]="fieldId() + '-full'" class="min-h-0 w-full flex-1 resize-none border-0 bg-bg px-5 py-4 text-base leading-6 text-text outline-none" [placeholder]="placeholder()" [value]="text()" (input)="typed($event)" (keydown)="key($event)"></textarea>
        @if (hint()) { <p class="flex-none px-5 py-3 text-[13px] text-faint">{{ hint() }}</p> }
      </form>
    </dialog>
  `,
})
export class Composer {
  readonly text = model('');
  /** The field's id (not `id`, which would also land on this element and take the label's `for` away from the field). */
  readonly fieldId = input('message');
  readonly label = input('Message the session');
  readonly placeholder = input('Message the session');
  readonly sendLabel = input('Send');
  readonly busy = input(false);
  readonly send = output<void>();
  protected readonly full = signal(false);
  protected readonly hint = computed(() => linesHint(this.text()));
  private readonly box = viewChild.required<ElementRef<HTMLTextAreaElement>>('box');
  private readonly editor = viewChild.required<ElementRef<HTMLDialogElement>>('editor');
  private readonly big = viewChild.required<ElementRef<HTMLTextAreaElement>>('big');

  constructor() {
    // The box follows its text: grown to fit, up to seven lines, and back to one when the text is sent.
    effect(() => {
      this.text();
      queueMicrotask(() => this.fit());
    });
    effect(() => {
      const dialog = this.editor().nativeElement;
      if (this.full() && !dialog.open) {
        dialog.showModal();
        const field = this.big().nativeElement;
        field.focus();
        field.setSelectionRange(field.value.length, field.value.length);
      } else if (!this.full() && dialog.open) dialog.close();
    });
  }

  protected typed(event: Event): void {
    this.text.set((event.target as HTMLTextAreaElement).value);
  }

  protected key(event: KeyboardEvent): void {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      this.submit(event);
    }
  }

  protected submit(event: Event): void {
    event.preventDefault();
    if (!this.text().trim() || this.busy()) return;
    this.full.set(false);
    this.send.emit();
  }

  private fit(): void {
    const field = this.box().nativeElement;
    field.style.height = 'auto';
    field.style.height = `${field.scrollHeight + 2}px`;
  }
}
