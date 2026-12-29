/** @jest-environment jsdom */
import { createElement } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Appearance } from '../ui/Appearance';

test('tracks the device, remembers explicit overrides and resumes following', () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => media,
  });
  const current = () => document.documentElement.dataset.appearance;
  const change = (value: string) =>
    fireEvent.change(screen.getByLabelText('Appearance'), {
      target: { value },
    });
  const first = render(createElement(Appearance));
  expect(current()).toBe('dark');
  media.matches = false;
  act(() => {
    media.dispatchEvent(new Event('change'));
  });
  expect(current()).toBe('light');
  change('dark');
  first.unmount();
  render(createElement(Appearance));
  expect(current()).toBe('dark');
  change('system');
  expect(current()).toBe('light');
  expect(localStorage.getItem('wayfinder-appearance')).toBeNull();
});
