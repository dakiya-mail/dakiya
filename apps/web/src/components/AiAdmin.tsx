import { allows, type AiProvider, type AiSettings, type User } from '@dakiya/shared';
import { useEffect, useState } from 'react';
import { useAiModels, useAiSettings, useAiSettingsMutations } from '../lib/ai';
import { Badge, Card, Confirm, GroupHeading, QuietButton } from './settings-ui';
import { ErrorNote, Field, GhostButton, PrimaryButton, masked, notForPasswordManagers } from './ui';
import { serverText, t } from '../lib/i18n';

const SERVICES: { id: AiProvider; label: string; by: string; model: string; keys: string; url: string; placeholder: string }[] = [
  { id: 'openai', label: t('ChatGPT'), by: 'OpenAI', model: 'gpt-5-mini', keys: 'platform.openai.com', url: 'https://platform.openai.com/api-keys', placeholder: t('sk-…') },
  { id: 'anthropic', label: t('Claude'), by: t('Anthropic'), model: 'claude-sonnet-5-5', keys: 'console.anthropic.com', url: 'https://console.anthropic.com/settings/keys', placeholder: t('sk-ant-…') },
  { id: 'gemini', label: t('Gemini'), by: t('Google'), model: 'gemini-2.5-flash', keys: 'aistudio.google.com', url: 'https://aistudio.google.com/apikey', placeholder: t('AIza…') },
  // Models run on a server of the organisation's own: mail goes nowhere else, and nothing is billed.
  { id: 'ollama', label: t('Ollama'), by: t('your Ollama server'), model: 'llama3.1', keys: 'ollama.com', url: 'https://ollama.com/download', placeholder: t('Only if the server asks for one') },
];

const select = 'h-11 min-w-0 rounded-[10px] border border-line-strong bg-panel-2 px-3 text-[14px] text-fg outline-none focus:border-fg-3 disabled:opacity-60';

/** One service: its key, and its model chosen from the list the service itself gives once it has a key. */
function ServiceForm({ service, saved, canEdit }: { service: (typeof SERVICES)[number]; saved: AiSettings; canEdit: boolean }) {
  const { saveService, removeService, check } = useAiSettingsMutations();
  const models = useAiModels();
  const setup = saved.services[service.id];
  // Ollama is reached at an address of the organisation's own, and needs a key only behind something that asks for one.
  const local = service.id === 'ollama';
  const [address, setAddress] = useState(setup?.url ?? '');
  const typedUrl = /^https?:\/\/\S+$/i.test(address.trim()) ? address.trim().replace(/\/+$/, '') : undefined;
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState(setup?.model ?? service.model);
  const [removing, setRemoving] = useState(false);
  // A saved key is shown as saved; a field for another opens only when asked for.
  const [replacing, setReplacing] = useState(false);
  const typedKey = apiKey.trim().length >= 10 ? apiKey.trim() : undefined;
  // The models are asked for with the saved key at first, and again with a new key once it is typed in full.
  useEffect(() => {
    models.mutate({ provider: service.id, ...(local && typedUrl ? { url: typedUrl } : {}) });
    // Once, when the section first shows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const offered = models.data?.models ?? [];
  // The chosen model stays a choice even when the service no longer lists it.
  const choices = offered.some((m) => m.id === model) ? offered : [{ id: model, name: model }, ...offered];
  const complete = model.trim() !== '' && (local ? Boolean(typedUrl) : Boolean(setup?.keySet) || Boolean(typedKey));
  // Set up, there is something to save only once something differs from what is saved.
  const changed = !setup || model !== setup.model || Boolean(typedKey) || (local && typedUrl !== setup.url);
  const values = { provider: service.id, model, ...(typedKey ? { apiKey: typedKey } : {}), ...(local && typedUrl ? { url: typedUrl } : {}) };
  const error = saveService.error ?? removeService.error ?? check.error;
  const keepSaved = () => {
    setApiKey('');
    setReplacing(false);
    check.reset();
  };
  const undo = () => {
    keepSaved();
    setModel(setup?.model ?? service.model);
    setAddress(setup?.url ?? '');
    saveService.reset();
  };
  const showKey = !setup?.keySet || replacing;

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        check.reset();
        if (complete && changed) saveService.mutate(values, { onSuccess: keepSaved });
      }}
    >
      {local && (
        <>
          <Field
            label={t('Server address')}
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
              check.reset();
            }}
            onBlur={() => typedUrl && models.mutate({ provider: service.id, url: typedUrl, ...(typedKey ? { apiKey: typedKey } : {}) })}
            placeholder="http://localhost:11434"
            disabled={!canEdit}
            {...notForPasswordManagers}
          />
          <p className="-mt-2 text-[13px] text-fg-3">
            {t('Where this Dakiya server reaches Ollama: on the same machine, http://localhost:11434. Mail asked about goes there and nowhere else, and nothing is billed. The models are those pulled onto it (ollama pull llama3.1). A small model on a modest machine can take a minute to answer.')}
          </p>
        </>
      )}
      {!showKey && setup?.keyHint && (
        <div className="flex min-w-0 flex-col gap-[7px]">
          <span className="text-[13px] text-fg-2">{t('API key')}</span>
          <div className="flex h-11 items-center gap-3 rounded-[10px] border border-line px-3">
            <span className="font-mono text-[14px] text-fg" aria-label={t('Ends in {keyHint}', { keyHint: setup.keyHint })}>
              •••• {setup.keyHint}
            </span>
            <span className="text-[13px] text-fg-3">{t('Saved')}</span>
            {canEdit && (
              <span className="ml-auto">
                <QuietButton onClick={() => setReplacing(true)}>{t('Replace')}</QuietButton>
              </span>
            )}
          </div>
        </div>
      )}
      {showKey && (
      <Field
        label={replacing ? t('New API key') : local ? t('API key (optional)') : t('API key')}
        autoFocus={replacing}
        mono
        className={apiKey ? masked : ''}
        spellCheck={false}
        value={apiKey}
        onChange={(e) => {
          setApiKey(e.target.value);
          check.reset();
        }}
        onBlur={() => typedKey && models.mutate({ provider: service.id, apiKey: typedKey, ...(local && typedUrl ? { url: typedUrl } : {}) })}
        placeholder={service.placeholder}
        disabled={!canEdit}
        {...notForPasswordManagers}
      />
      )}
      {replacing && (
        <div className="-mt-2">
          <QuietButton onClick={keepSaved}>{t('Keep the saved key')}</QuietButton>
        </div>
      )}
      {!local && showKey && (
      <p className="-mt-2 text-[13px] text-fg-3">
        {t('Create one at {site}. Use is billed to that account. The key is kept encrypted on this server and never shown again.', {
          site: (
            <a href={service.url} target="_blank" rel="noreferrer" className="underline underline-offset-4 hover:text-fg">
              {service.keys}
            </a>
          ),
        })}
      </p>
      )}
      <label className="flex min-w-0 flex-col gap-[7px]">
        <span className="text-[13px] text-fg-2">{t('Model {label} answers with', { label: service.label })}</span>
        <select value={model} disabled={!canEdit || models.isPending} onChange={(e) => setModel(e.target.value)} className={select}>
          {choices.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name === m.id ? m.id : `${m.name} (${m.id})`}
            </option>
          ))}
        </select>
        <span className="text-[13px] text-fg-3">
          {models.isPending
            ? local ? t('Asking the Ollama server which models it has.') : t('Asking {by} which models the key may use.', { by: service.by })
            : models.data?.fromService
              ? local ? t('The models pulled onto the Ollama server.') : t('The models this key may use, from {by}.', { by: service.by })
              : models.data?.problem
                ? local ? t('The Ollama server would not list the models: {problem}', { problem: serverText(models.data.problem) }) : t('{by} would not list the models: {problem}', { by: service.by, problem: serverText(models.data.problem) })
                : local ? t('Common models. With the server\'s address, the ones it has are listed.') : t('Current models. With a key, {by}\'s own list is shown.', { by: service.by })}
        </span>
      </label>
      {check.data && (check.data.ok ? <p className="text-[13px] text-fg-2">{t('{label} answered. It will work with these settings.', { label: service.label })}</p> : <ErrorNote>{check.data.message && serverText(check.data.message)}</ErrorNote>)}
      {error && <ErrorNote>{error.message}</ErrorNote>}
      {canEdit && (
        <div className="flex flex-wrap items-center gap-2">
          <PrimaryButton type="submit" disabled={!complete || !changed || saveService.isPending}>
            {saveService.isPending ? t('Saving') : setup ? t('Save changes') : t('Set up {label}', { label: service.label })}
          </PrimaryButton>
          {setup && changed && !saveService.isPending && <QuietButton onClick={undo}>{t('Undo changes')}</QuietButton>}
          {setup && !changed && saveService.isSuccess && (
            <span role="status" className="text-[13px] text-fg-3">
              {t('Saved.')}
            </span>
          )}
          <GhostButton type="button" disabled={!complete || check.isPending} onClick={() => check.mutate({ ...values, dailyLimit: saved.dailyLimit })}>
            {check.isPending ? t('Asking {label}', { label: service.label }) : t('Try it')}
          </GhostButton>
          {setup && (
            <span className="ml-auto">
              {removing ? (
                <Confirm
                  question={t('Forget {label} and its key?', { label: service.label })}
                  yes={t('Forget')}
                  busy={removeService.isPending}
                  onYes={() => removeService.mutate(service.id, { onSuccess: () => setRemoving(false) })}
                  onNo={() => setRemoving(false)}
                />
              ) : (
                <QuietButton onClick={() => setRemoving(true)}>{t('Remove')}</QuietButton>
              )}
            </span>
          )}
        </div>
      )}
    </form>
  );
}

/** The services as cards under Integrations, each with an address of its own (#claude). */
export const AI_INTEGRATIONS: { id: string; provider: AiProvider; mark: string }[] = [
  { id: 'claude', provider: 'anthropic', mark: 'Cl' },
  { id: 'chatgpt', provider: 'openai', mark: 'Gp' },
  { id: 'gemini', provider: 'gemini', mark: 'Ge' },
  { id: 'ollama', provider: 'ollama', mark: 'Ol' },
];

/** A service's name and maker, as its card shows them. */
export const aiService = (provider: AiProvider) => SERVICES.find((s) => s.id === provider)!;

/**
 * Whether this service answers everyone: made the one that does, or AI help turned off; and, while it answers, how
 * much each person may ask a day.
 */
function Answering({ service, saved, canEdit }: { service: (typeof SERVICES)[number]; saved: AiSettings; canEdit: boolean }) {
  const { choose } = useAiSettingsMutations();
  const [dailyLimit, setDailyLimit] = useState(saved.dailyLimit);
  const answering = saved.provider === service.id;
  const other = saved.provider && saved.provider !== service.id ? aiService(saved.provider) : undefined;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-[13px] text-fg-2">
        {answering
          ? t('{label} answers everyone who has AI help. A role can be given another service, or none, under Roles.', { label: service.label })
          : other
            ? t('{other} answers everyone now.', { other: other.label })
            : t('AI help is off: no service answers.')}
      </p>
      {answering && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (dailyLimit >= 1) choose.mutate({ dailyLimit });
          }}
        >
          <div className="w-[min(320px,100%)]">
            <Field label={t('Requests each person may make a day')} type="number" min={1} max={10000} value={dailyLimit} onChange={(e) => setDailyLimit(Number(e.target.value))} disabled={!canEdit} />
          </div>
          {canEdit && dailyLimit !== saved.dailyLimit && (
            <PrimaryButton type="submit" disabled={choose.isPending || dailyLimit < 1}>
              {t('Save')}
            </PrimaryButton>
          )}
        </form>
      )}
      {choose.error && <ErrorNote>{choose.error.message}</ErrorNote>}
      {canEdit && (
        <div>
          {answering ? (
            <QuietButton onClick={() => choose.mutate({ active: null })}>{t('Turn AI help off')}</QuietButton>
          ) : (
            <PrimaryButton type="button" disabled={choose.isPending} onClick={() => choose.mutate({ active: service.id })}>
              {t('Answer with {label}', { label: service.label })}
            </PrimaryButton>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Administration › Integrations › Claude (or ChatGPT, Gemini, Ollama): the service set up with its own key (or
 * server) and model, and whether it is the one that answers everyone.
 */
export function AiServicePage({ me, provider }: { me: User; provider: AiProvider }) {
  const query = useAiSettings();
  const saved = query.data;
  const canEdit = allows(me.permissions, 'roles', 'edit');
  const service = aiService(provider);
  const setup = saved?.services[provider];
  return (
    <div className="flex flex-col gap-7">
      <p className="text-fg-3">
        {t('With AI help on, people can have a conversation summarised, a reply drafted for them to edit, and what they wrote made shorter, more formal or corrected. Mail is sent to {label} only when someone asks for help with it, and anyone can turn the help off for themselves in their settings.', { label: service.label })}
      </p>
      {query.isError && <ErrorNote>{query.error.message}</ErrorNote>}
      {saved && (
        <>
          {setup && (
            <section className="flex flex-col gap-3">
              <GroupHeading aside={saved.provider === provider ? <Badge strong>{t('Answering')}</Badge> : undefined}>{t('In use')}</GroupHeading>
              <Card>
                <div className="p-4">
                  <Answering key={`${saved.provider}/${saved.dailyLimit}`} service={service} saved={saved} canEdit={canEdit} />
                </div>
              </Card>
            </section>
          )}
          <section className="flex flex-col gap-3">
            <GroupHeading>
              {t('Settings')} <span className="text-fg-3">· {service.by}</span>
            </GroupHeading>
            <Card>
              <div className="p-4">
                <ServiceForm key={`${provider}/${setup ? 'set up' : 'new'}`} service={service} saved={saved} canEdit={canEdit} />
              </div>
            </Card>
          </section>
        </>
      )}
    </div>
  );
}
