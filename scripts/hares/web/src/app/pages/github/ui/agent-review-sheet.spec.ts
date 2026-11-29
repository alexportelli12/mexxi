import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { workflowName } from '../../../words';
import { GithubApi } from '../github-api';
import type { ReviewAgent } from '../models';
import { AgentReviewSheet } from './agent-review-sheet';

@Component({
  imports: [AgentReviewSheet],
  template: `<hares-gh-agent-review-sheet [open]="open()" repo="eduline-ai-shop" [number]="231" (dismissed)="open.set(false)" />`,
})
class Host {
  readonly open = signal(true);
}

const AGENTS: ReviewAgent[] = [
  { id: 'claude', name: 'Claude Code', installed: false, available: false, reason: 'Not installed on this machine.' },
  { id: 'codex', name: 'Codex', installed: true, available: true, reason: null },
  { id: 'opencode', name: 'OpenCode', installed: true, available: true, reason: null },
  { id: 'agy', name: 'Antigravity', installed: true, available: false, reason: `Not a ${workflowName} host, so the guard can’t enforce comment-only reviews.` },
];

describe('AgentReviewSheet', () => {
  const api = { reviewAgents: vi.fn(async () => AGENTS), startAgentReview: vi.fn(async () => 'sess-9') };

  beforeAll(() => {
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
  });
  beforeEach(() => {
    vi.clearAllMocks();
    TestBed.configureTestingModule({ imports: [Host], providers: [provideRouter([]), { provide: GithubApi, useValue: api }] });
  });

  async function render() {
    const fixture = TestBed.createComponent(Host);
    const settle = async () => { fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges(); };
    await settle();
    const element = fixture.nativeElement as HTMLElement;
    const radio = (name: string) => [...element.querySelectorAll('label.agent')].find((label) => label.textContent?.includes(name))!.querySelector('input') as HTMLInputElement;
    const start = () => [...element.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Start review') as HTMLButtonElement;
    return { element, settle, radio, start };
  }

  // Break caught: an agent that isn't installed, or Antigravity, can be chosen; or the reason it can't is hidden.
  it('lets only available agents be chosen and shows why each other one can’t review', async () => {
    const { element, radio } = await render();
    expect(radio('Claude Code').disabled).toBe(true);
    expect(radio('Antigravity').disabled).toBe(true);
    expect(radio('Codex').disabled).toBe(false);
    expect(radio('Codex').checked).toBe(true);
    expect(element.textContent).toContain('Not installed on this machine.');
    expect(element.textContent).toContain(AGENTS[3].reason);
  });

  // Break caught: Start review sends the preselected agent instead of the one chosen, drops the note, or stays on the PR.
  it('starts the chosen agent with the focus note, then opens its session', async () => {
    const { element, settle, radio, start } = await render();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    radio('OpenCode').click();
    const note = element.querySelector('#agent-review-note') as HTMLTextAreaElement;
    note.value = '  The migration  ';
    note.dispatchEvent(new Event('input'));
    await settle();
    start().click();
    await settle();
    expect(api.startAgentReview).toHaveBeenCalledExactlyOnceWith('eduline-ai-shop', 231, expect.objectContaining({ agent: 'opencode', note: 'The migration', clientId: expect.any(String) }));
    expect(navigate).toHaveBeenCalledWith(['/s', 'sess-9']);
  });

  // Break caught: with no agent able to review, Start review still sends a request the server must refuse.
  it('offers no start when no agent here can review', async () => {
    api.reviewAgents.mockResolvedValueOnce(AGENTS.map((agent) => ({ ...agent, available: false, reason: agent.reason ?? 'Not installed on this machine.' })));
    const { element, start } = await render();
    expect(start().disabled).toBe(true);
    expect(element.textContent).toContain('No agent here can review.');
  });
});
