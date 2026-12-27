// @vitest-environment jsdom
import { allPermissions, type AiProvider, type AiSettings, type User } from '@dakiya/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiServicePage } from './AiAdmin';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const me = { permissions: allPermissions('edit') } as unknown as User;
const off: AiSettings = { provider: null, model: '', keySet: false, dailyLimit: 100, services: {} };
let root: Root | undefined;

/** One service's panel, as Integrations opens it, against settings as the server gives them; what it sends is kept. */
async function open(provider: AiProvider, settings: AiSettings) {
  const sent: { method: string; path: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    sent.push({ method: init?.method ?? 'GET', path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(path === '/api/admin/settings/ai' ? settings : { models: [], fromService: false }), { status: 200 });
  });
  document.body.innerHTML = '';
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(() => root!.render(<QueryClientProvider client={new QueryClient()}><AiServicePage me={me} provider={provider} /></QueryClientProvider>));
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  return sent;
}
const buttons = () => [...document.querySelectorAll('button')].map((b) => b.textContent);

afterEach(() => {
  act(() => root?.unmount());
  vi.unstubAllGlobals();
});

describe('Administration › Integrations › each AI service', () => {
  it('sets up each service on its own, Ollama asking for its server rather than a key, and keeps password managers out', async () => {
    await open('ollama', off);
    expect(document.body.textContent).toContain('Server address');
    expect(buttons()).toContain('Set up Ollama');
    // Not set up, it is not offered to answer yet.
    expect(document.body.textContent).not.toContain('In use');
    // No key or address field may look like a sign-in to a password manager.
    const inputs = [...document.querySelectorAll('input')].filter((i) => i.type !== 'number');
    expect(inputs.length).toBeGreaterThan(0);
    for (const input of inputs) {
      expect(input.type).not.toBe('password');
      expect(input.getAttribute('autocomplete')).toBe('off');
      expect(input.hasAttribute('data-1p-ignore')).toBe(true);
      expect(input.getAttribute('data-lpignore')).toBe('true');
    }
    for (const [provider, label] of [['anthropic', 'Claude'], ['openai', 'ChatGPT'], ['gemini', 'Gemini']] as const) {
      await open(provider, off);
      expect(buttons()).toContain(`Set up ${label}`);
      expect(document.body.textContent).not.toContain('Server address');
    }
  });

  it('says which service answers everyone, and makes another answer or turns AI help off', async () => {
    const both: AiSettings = {
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      keySet: true,
      keyHint: '6789',
      dailyLimit: 40,
      services: { anthropic: { model: 'claude-sonnet-5-5', keySet: true, keyHint: '6789' }, openai: { model: 'gpt-5-mini', keySet: true, keyHint: '0123' } },
    };
    // The one answering: its allowance, and a way to turn AI help off.
    let sent = await open('anthropic', both);
    expect(document.body.textContent).toContain('Claude answers everyone who has AI help.');
    expect(document.querySelector<HTMLInputElement>('input[type=number]')!.value).toBe('40');
    const turnOff = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Turn AI help off')!;
    await act(async () => turnOff.click());
    expect(sent.find((r) => r.method === 'PATCH')).toEqual({ method: 'PATCH', path: '/api/admin/settings/ai', body: { active: null } });

    // One set up but not answering: which does, and a way to make it answer instead; no allowance of its own.
    sent = await open('openai', both);
    expect(document.body.textContent).toContain('Claude answers everyone now.');
    expect(document.querySelector('input[type=number]')).toBeNull();
    const answer = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Answer with ChatGPT')!;
    await act(async () => answer.click());
    expect(sent.find((r) => r.method === 'PATCH')).toEqual({ method: 'PATCH', path: '/api/admin/settings/ai', body: { active: 'openai' } });

    // With AI help off, it says so.
    await open('openai', { ...both, provider: null });
    expect(document.body.textContent).toContain('AI help is off: no service answers.');
  });

  it('shows a saved key as saved, opens a field for another only when asked, and saves only what changed', async () => {
    const gemini: AiSettings = { provider: 'gemini', model: 'gemini-2.5-flash', keySet: true, keyHint: 'mndQ', dailyLimit: 100, services: { gemini: { model: 'gemini-2.5-flash', keySet: true, keyHint: 'mndQ' } } };
    const sent = await open('gemini', gemini);
    const button = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === name);
    const keyFields = () => [...document.querySelectorAll('input')].filter((i) => i.type !== 'number');
    // The key is shown as saved, with no empty field that would look like one is still needed.
    expect(document.body.textContent).toContain('•••• mndQ');
    expect(document.body.textContent).toContain('Saved');
    expect(keyFields()).toHaveLength(0);
    expect(document.body.textContent).toContain('Model Gemini answers with');
    // Nothing to save until something differs.
    expect(button('Save changes')!.disabled).toBe(true);
    expect(button('Undo changes')).toBeUndefined();

    // Replacing the key opens a field for the new one; keeping the saved one closes it again.
    await act(async () => button('Replace')!.click());
    expect(keyFields()).toHaveLength(1);
    expect(document.body.textContent).toContain('New API key');
    await act(async () => button('Keep the saved key')!.click());
    expect(keyFields()).toHaveLength(0);

    // Another model is something to save, or to undo.
    const select = document.querySelector('select')!;
    await act(async () => {
      const option = document.createElement('option');
      option.value = 'gemini-2.5-pro';
      select.appendChild(option);
      select.value = 'gemini-2.5-pro';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(button('Save changes')!.disabled).toBe(false);
    await act(async () => button('Undo changes')!.click());
    expect(select.value).toBe('gemini-2.5-flash');
    expect(button('Save changes')!.disabled).toBe(true);
    expect(sent.some((r) => r.method === 'PUT')).toBe(false);
  });
});
