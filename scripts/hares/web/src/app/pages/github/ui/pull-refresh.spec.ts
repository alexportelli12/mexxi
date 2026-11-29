import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { GithubApi } from '../github-api';
import { PULL_PX, PullRefresh } from './pull-refresh';

@Component({ imports: [PullRefresh], template: '<div haresPullRefresh>list</div>' })
class Host {}

/** A touch event at a height on the page; jsdom has no Touch, so the touches are plain objects. */
const touch = (type: string, clientY: number | null) => {
  const event = new Event(type);
  Object.defineProperty(event, 'touches', { value: clientY === null ? [] : [{ clientY }] });
  return event;
};

describe('PullRefresh', () => {
  const api = { refresh: vi.fn(async () => undefined) };

  function pull(distance: number, scrollY = 0) {
    TestBed.configureTestingModule({ imports: [Host], providers: [{ provide: GithubApi, useValue: api }] });
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    Object.defineProperty(window, 'scrollY', { value: scrollY, configurable: true });
    const target = (fixture.nativeElement as HTMLElement).querySelector('div')!;
    target.dispatchEvent(touch('touchstart', 100));
    target.dispatchEvent(touch('touchmove', 100 + distance));
    target.dispatchEvent(touch('touchend', null));
  }

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => Object.defineProperty(window, 'scrollY', { value: 0, configurable: true }));

  // Break caught: pull to refresh not reading GitHub, or reading it on every small drag.
  it('refreshes when pulled down far enough from the top of the page', () => {
    pull(PULL_PX + 8);
    expect(api.refresh).toHaveBeenCalledTimes(1);
  });

  it('leaves a short drag alone', () => {
    pull(PULL_PX - 30);
    expect(api.refresh).not.toHaveBeenCalled();
  });

  it('leaves a pull alone while the page is scrolled down, where it only scrolls', () => {
    pull(PULL_PX + 8, 240);
    expect(api.refresh).not.toHaveBeenCalled();
  });
});
