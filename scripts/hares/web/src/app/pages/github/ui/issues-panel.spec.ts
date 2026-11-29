import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { GithubApi } from '../github-api';
import { githubApiState, issue } from '../testing';
import { IssuesPanel } from './issues-panel';

describe('IssuesPanel', () => {
  const api = {
    issues: vi.fn(async () => ({
      issues: [issue({ number: 19 }), issue({ number: 52, title: 'Price per m2', labels: [], session: { id: 'sess-1', title: 'x', state: 'working' as const } }), issue({ repo: 'my-repo', number: 91, title: 'Rename segwi', labels: [] })],
      repos: [
        { repo: 'thats-fair', status: 'ok' as const, open: 2, reason: null }, { repo: 'my-repo', status: 'ok' as const, open: 1, reason: null },
        { repo: 'atlas-ops', status: 'ok' as const, open: 0, reason: null }, { repo: 'vot.mt', status: 'ok' as const, open: 0, reason: null },
        { repo: 'household', status: 'unavailable' as const, open: 0, reason: 'GitHub answered 404.' },
      ],
    })),
    cached: () => null,
    ...githubApiState(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    TestBed.configureTestingModule({ imports: [IssuesPanel], providers: [provideRouter([]), { provide: GithubApi, useValue: api }] });
  });

  async function render(mode: 'page' | 'column' = 'page') {
    const fixture = TestBed.createComponent(IssuesPanel);
    fixture.componentRef.setInput('mode', mode);
    await fixture.whenStable();
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const settle = async () => { fixture.detectChanges(); await fixture.whenStable(); };
    return { element, settle };
  }

  // Break caught: an issue row opening github.com instead of the issue's own page in ħares.
  it('opens each issue on its own page in ħares', async () => {
    const { element } = await render();
    const links = [...element.querySelectorAll<HTMLAnchorElement>('a.item')].map((a) => a.getAttribute('href'));
    expect(links).toEqual(['/issues/thats-fair/19', '/issues/thats-fair/52', '/issues/my-repo/91']);
  });

  it('marks the issue a session is working on, and only that one', async () => {
    const { element } = await render();
    const running = [...element.querySelectorAll('a.item')].filter((a) => a.textContent?.includes('Session running')).map((a) => a.getAttribute('href'));
    expect(running).toEqual(['/issues/thats-fair/52']);
  });

  // Break caught: a configured repo with no issues, or one GitHub couldn't answer for, silently missing from the screen.
  it('names the repos with no open issues and the one that couldn’t be read', async () => {
    const { element } = await render();
    const quiet = element.querySelector('details.quiet')!;
    expect(quiet.querySelector('summary')?.textContent?.trim()).toBe('2 repos have no open issues, 1 couldn’t be read');
    expect(quiet.textContent).toContain('No open issues: atlas-ops and vot.mt.');
    expect(quiet.textContent).toContain('household couldn’t be read: GitHub answered 404.');
  });

  it('groups by repo on the page and lists flat, with the repo in each line, in the desktop column', async () => {
    const page = await render('page');
    expect([...page.element.querySelectorAll('.group h2')].map((h) => h.textContent)).toEqual(['thats-fair', 'my-repo']);
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ imports: [IssuesPanel], providers: [provideRouter([]), { provide: GithubApi, useValue: api }] });
    const column = await render('column');
    expect(column.element.querySelector('.group')).toBeNull();
    expect(column.element.textContent).toContain('my-repo #91');
  });

  it('narrows the list as you type in the search box', async () => {
    const { element, settle } = await render();
    const input = element.querySelector('input[type="search"]') as HTMLInputElement;
    input.value = 'segwi';
    input.dispatchEvent(new Event('input'));
    await settle();
    expect([...element.querySelectorAll('.item .name')].map((n) => n.textContent)).toEqual(['Rename segwi']);
  });
});
