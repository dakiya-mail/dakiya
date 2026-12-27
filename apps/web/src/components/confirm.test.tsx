// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { useConfirm } from './ConfirmDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Blocker({ onBlock }: { onBlock: () => void }) {
  const confirm = useConfirm();
  return (
    <>
      {confirm.dialog}
      <button type="button" onClick={() => confirm.ask({ title: 'Block ads@example.com?', detail: 'Their new mail goes to Spam.', yes: 'Block', onYes: onBlock })}>
        Block this sender
      </button>
    </>
  );
}

const button = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === name)!;

describe('asking before blocking or trusting a sender', () => {
  it('blocks only on yes, and no, Escape or a click outside leave things as they were', async () => {
    let blocked = 0;
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(() => root.render(<Blocker onBlock={() => blocked++} />));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    await act(() => button('Block this sender').click());
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Block ads@example.com?');
    await act(() => button('No').click());
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    await act(() => button('Block this sender').click());
    await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    await act(() => button('Block this sender').click());
    const backdrop = document.querySelector('[role="alertdialog"]')!.parentElement!;
    await act(() => backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(blocked).toBe(0);

    await act(() => button('Block this sender').click());
    await act(() => button('Block').click());
    expect(blocked).toBe(1);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    act(() => root.unmount());
  });
});
