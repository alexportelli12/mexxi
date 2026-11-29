import { TestBed } from '@angular/core/testing';
import { Prose } from './prose';

async function render(body: string): Promise<HTMLElement> {
  const fixture = TestBed.createComponent(Prose);
  fixture.componentRef.setInput('body', body);
  await fixture.whenStable();
  return fixture.nativeElement as HTMLElement;
}

describe('Prose', () => {
  it('strips a script and an inline handler even when the server let them through, because Angular sanitises what we bind', async () => {
    const element = await render('<p onclick="alert(1)">Hello</p><script>alert(2)</script><img src="x" onerror="alert(3)">');
    expect(element.querySelector('script')).toBeNull();
    expect(element.querySelector('[onclick]')).toBeNull();
    expect(element.querySelector('[onerror]')).toBeNull();
    expect(element.textContent).toContain('Hello');
  });

  it('keeps the rendered structure: headings one level down, a table, code, a quote and an image', async () => {
    const element = await render('<h1>Title</h1><table><tbody><tr><td>a</td></tr></tbody></table><pre><code>x = 1</code></pre><blockquote>q</blockquote><img src="https://camo.example/x.png" alt="shot">');
    expect(element.querySelector('h2')?.textContent).toBe('Title');
    expect(element.querySelector('h1')).toBeNull();
    expect(element.querySelector('table td')?.textContent).toBe('a');
    expect(element.querySelector('pre code')?.textContent).toBe('x = 1');
    expect(element.querySelector('blockquote')?.textContent).toBe('q');
    expect(element.querySelector('img')?.getAttribute('alt')).toBe('shot');
  });

  it('turns an image GitHub would not send into a link that opens it on GitHub, so a table cell is never left blank', async () => {
    const src = 'https://github.com/o/r/blob/abc1234/screens/a.png?raw=true';
    const element = await render(`<table><tbody><tr><td><a href="${src}"><img src="${src}" alt="Admin header"></a></td></tr></tbody></table>`);
    const image = element.querySelector('td img');
    expect(image).not.toBeNull();
    image!.dispatchEvent(new Event('error'));
    const link = element.querySelector<HTMLAnchorElement>('td a.gh-shot-missing');
    expect(link?.getAttribute('href')).toBe(src);
    expect(link?.textContent).toBe('Admin header couldn’t load here. Open it on GitHub.');
    expect(element.querySelector('td img')).toBeNull();
  });

  // Break caught: a failed image kept as a lightbox slide, or the remaining images opening the wrong slide once it left.
  it('leaves an image that failed out of the lightbox, and opens the others at their own slide', async () => {
    // jsdom has no modal dialogs; the other page specs stub showModal the same way.
    HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute('open', ''); };
    const fixture = TestBed.createComponent(Prose);
    fixture.componentRef.setInput('body', '<p><img src="https://camo.githubusercontent.com/a.png" alt="A"> <img src="https://camo.githubusercontent.com/b.png" alt="B"></p>');
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    element.querySelector<HTMLImageElement>('img[alt="A"]')!.dispatchEvent(new Event('error'));
    element.querySelector<HTMLButtonElement>('button.gh-shot')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(element.querySelector('dialog [aria-live="polite"]')?.textContent?.trim()).toBe('1 of 1');
    expect(element.querySelector('dialog img')?.getAttribute('alt')).toBe('B');
  });

  it('shows which task boxes are ticked after sanitising, not just the text beside them', async () => {
    const element = await render('<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" checked disabled> Done thing</li><li class="task-list-item"><input type="checkbox" disabled> Open thing</li></ul>');
    const boxes = [...element.querySelectorAll('.gh-task')];
    expect(boxes.map((b) => b.getAttribute('aria-label'))).toEqual(['Done', 'Not done']);
    expect(element.querySelectorAll('.gh-task-on')).toHaveLength(1);
  });
});
