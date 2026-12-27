import type { AiAnswer, AiProvider, AiRewrite, AiSettings, AiSortSuggestion, AiStatus, AiTranslation, RuleInput } from '@dakiya/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request } from './api';
import { usePrefs } from './prefs';
import { language, locale, t } from './i18n';

/** Whether AI help is set up on the server and wanted on this device. */
export function useAi(): AiStatus & { on: boolean } {
  const prefs = usePrefs();
  const status = useQuery({ queryKey: ['ai'], queryFn: () => request<AiStatus>('GET', '/api/ai'), staleTime: 5 * 60_000 }).data;
  return { ...(status ?? { available: false }), on: Boolean(status?.available && prefs.aiHelp) };
}

/** Requests count against the day's allowance, so the count shown is refreshed after each. */
function useAiRequest<T, R>(path: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: T) => request<R>('POST', path, body),
    onSettled: () => client.invalidateQueries({ queryKey: ['ai'] }),
  });
}

/** `language` is the one to write the summary in: the reader's own. */
export const useSummary = () => useAiRequest<{ emailId: string; language?: string }, { summary: string }>('/api/ai/summary');
/** One message put into another language. */
export const useTranslate = () => useAiRequest<{ emailId: string; language: string }, AiTranslation>('/api/ai/translate');

/** Languages offered to translate into, by their English names, as the service is asked for them. */
export const LANGUAGES = [
  'Arabic', 'Bengali', 'Chinese (Simplified)', 'Chinese (Traditional)', 'Dutch', 'English', 'French', 'German', 'Greek', 'Gujarati', 'Hebrew', 'Hindi',
  'Indonesian', 'Italian', 'Japanese', 'Korean', 'Persian', 'Polish', 'Portuguese', 'Punjabi', 'Russian', 'Spanish', 'Swedish', 'Tagalog', 'Tamil',
  'Thai', 'Turkish', 'Ukrainian', 'Urdu', 'Vietnamese',
];

/** A language's English name as the reader reads it, in Dakiya's language; one not listed, as it is. */
export function languageLabel(name: string): string {
  const labels: Record<string, string> = {
    'Arabic': t('Arabic'),
    'Bengali': t('Bengali'),
    'Chinese (Simplified)': t('Chinese (Simplified)'),
    'Chinese (Traditional)': t('Chinese (Traditional)'),
    'Dutch': t('Dutch'),
    'English': t('English'),
    'French': t('French'),
    'German': t('German'),
    'Greek': t('Greek'),
    'Gujarati': t('Gujarati'),
    'Hebrew': t('Hebrew'),
    'Hindi': t('Hindi'),
    'Indonesian': t('Indonesian'),
    'Italian': t('Italian'),
    'Japanese': t('Japanese'),
    'Korean': t('Korean'),
    'Persian': t('Persian'),
    'Polish': t('Polish'),
    'Portuguese': t('Portuguese'),
    'Punjabi': t('Punjabi'),
    'Russian': t('Russian'),
    'Spanish': t('Spanish'),
    'Swedish': t('Swedish'),
    'Tagalog': t('Tagalog'),
    'Tamil': t('Tamil'),
    'Thai': t('Thai'),
    'Turkish': t('Turkish'),
    'Ukrainian': t('Ukrainian'),
    'Urdu': t('Urdu'),
    'Vietnamese': t('Vietnamese'),
  };
  return labels[name] ?? name;
}

/**
 * The reader's language, by its English name: Dakiya's own when one is chosen other than English, else the browser's.
 * What summaries are written in and mail is translated into.
 */
export function readerLanguage(tag = language() === 'en' ? navigator.language : locale()): string {
  try {
    const [base] = tag.split('-');
    if (base === 'zh') return /TW|HK|MO|Hant/i.test(tag) ? 'Chinese (Traditional)' : 'Chinese (Simplified)';
    if (!base || !/^[a-z]{2,3}$/i.test(base) || base.toLowerCase() === 'und') return 'English';
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(base);
    // One it cannot name comes back as its code.
    return name && name.toLowerCase() !== base.toLowerCase() ? name : 'English';
  } catch {
    return 'English';
  }
}
export const useDraftReply = () => useAiRequest<{ emailId: string; instructions?: string; name?: string }, { text: string }>('/api/ai/reply');
/** A question about the reader's mail, answered from the messages it finds. */
export const useAsk = () => useAiRequest<{ question: string }, AiAnswer>('/api/ai/ask');
/** Folders suggested for messages; nothing is moved until the reader says so. */
export const useAiSort = () => useAiRequest<{ ids: string[] }, { suggestions: AiSortSuggestion[] }>('/api/ai/sort');
/** A rule described in plain words, made into one to look over before saving. */
export const useAiRule = () => useAiRequest<{ description: string }, { rule: Omit<RuleInput, 'accountId'> }>('/api/ai/rule');
/** A new message written from what the person says it should say. */
/** With `suggestSubject`, for a message with no subject yet, a subject comes back with the text. */
export const useWrite = () => useAiRequest<{ instructions: string; subject?: string; to?: string[]; name?: string; suggestSubject?: boolean }, { text: string; subject?: string }>('/api/ai/write');
/** A subject for the message from what it says: a new one, or the one typed (`subject`) made better. */
export const useSubject = () => useAiRequest<{ text: string; subject?: string }, { subject: string }>('/api/ai/subject');
/** With `subject`, the typed subject is rewritten the same way and comes back with the text. */
export const useRewrite = () => useAiRequest<{ text: string; how?: AiRewrite; instructions?: string; suggestSubject?: boolean; subject?: string }, { text: string; subject?: string }>('/api/ai/rewrite');

export function useAiSettings() {
  return useQuery({ queryKey: ['admin', 'ai'], queryFn: () => request<AiSettings>('GET', '/api/admin/settings/ai') });
}

/** `url` is Ollama's server. */
type SettingsInput = { provider: AiProvider; model: string; apiKey?: string; url?: string; dailyLimit: number };

export function useAiSettingsMutations() {
  const client = useQueryClient();
  const done = (settings: AiSettings) => {
    client.setQueryData(['admin', 'ai'], settings);
    void client.invalidateQueries({ queryKey: ['ai'] });
  };
  return {
    save: useMutation({ mutationFn: (body: SettingsInput) => request<AiSettings>('PUT', '/api/admin/settings/ai', body), onSuccess: done }),
    remove: useMutation({ mutationFn: () => request<AiSettings>('DELETE', '/api/admin/settings/ai'), onSuccess: done }),
    check: useMutation({ mutationFn: (body: SettingsInput) => request<{ ok: boolean; message?: string }>('POST', '/api/admin/settings/ai/check', body) }),
    /** Sets up one service, its model and key, without changing which one answers. */
    saveService: useMutation({
      mutationFn: ({ provider, ...body }: { provider: AiProvider; model: string; apiKey?: string; url?: string }) => request<AiSettings>('PUT', `/api/admin/settings/ai/services/${provider}`, body),
      onSuccess: done,
    }),
    removeService: useMutation({ mutationFn: (provider: AiProvider) => request<AiSettings>('DELETE', `/api/admin/settings/ai/services/${provider}`), onSuccess: done }),
    /** Chooses which service answers, and the day's allowance. */
    choose: useMutation({ mutationFn: (body: { active?: AiProvider | null; dailyLimit?: number }) => request<AiSettings>('PATCH', '/api/admin/settings/ai', body), onSuccess: done }),
  };
}

/** The models a service offers: its own list with the key given or saved, else a short list of current ones. */
export function useAiModels() {
  return useMutation({
    mutationFn: (body: { provider: AiProvider; apiKey?: string; url?: string }) =>
      request<{ models: { id: string; name: string }[]; fromService: boolean; problem?: string }>('POST', '/api/admin/settings/ai/models', body),
  });
}
