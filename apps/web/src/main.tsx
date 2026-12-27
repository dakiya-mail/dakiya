import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './lib/sign-ins';
import './lib/prefs';
import { loadLanguage } from './lib/i18n';
import { restore, startOffline } from './lib/offline';
import { registerWorker } from './lib/push';
import { ConfirmPassword } from './components/ConfirmPassword';
import './styles.css';

registerWorker();

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 10_000, refetchOnWindowFocus: true } },
});

// The words of the reader's language come first: the app's modules read them as they load, so it is imported after.
// Mail kept on this device is put back next, so it shows at once, and with no connection at all.
void Promise.all([loadLanguage().then(() => import('./App')), restore(queryClient).catch(() => {})]).then(([{ App }]) => {
  // With a connection, everything put back is fetched fresh, starting with who is signed in.
  if (navigator.onLine) void queryClient.invalidateQueries();
  startOffline(queryClient);
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <App />
        <ConfirmPassword />
      </QueryClientProvider>
    </StrictMode>,
  );
});
