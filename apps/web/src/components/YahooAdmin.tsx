import type { User } from '@dakiya/shared';
import { OAuthAppSettings } from './OAuthAppSettings';
import { t, tn } from '../lib/i18n';

/** Administration › Yahoo: the Yahoo app people sign in with Yahoo through, to add their Yahoo mailboxes without an app password. */
export function YahooAdminPage({ me }: { me: User }) {
  return (
    <OAuthAppSettings
      me={me}
      service={t('Yahoo')}
      setting="yahoo"
      intro={t('With a Yahoo app set up here, people add a Yahoo mailbox by signing in with Yahoo rather than making an app password, and nothing they could sign in with is kept on this server. App passwords keep working either way.')}
      steps={(redirect) => (
        <>
          <li>At developer.yahoo.com, create an app (My Apps, then Create an App) of the type "Web Application", with this as its redirect URI: {redirect}</li>
          <li>Under API permissions, choose OpenID Connect (email) and Mail with read and write. Yahoo reviews apps that ask for mail before letting anyone else in.</li>
          <li>Give its client ID and client secret here.</li>
        </>
      )}
      placeholder={t('dj0yJmk9…')}
      removeQuestion={t('Remove it? Yahoo mailboxes added by signing in stop syncing until they are added again with an app password.')}
      counted={(n) => tn(n, 'One mailbox is signed in with Yahoo.', '{n} mailboxes are signed in with Yahoo.')}
    />
  );
}
