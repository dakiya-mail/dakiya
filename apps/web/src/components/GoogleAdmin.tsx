import type { User } from '@dakiya/shared';
import { OAuthAppSettings } from './OAuthAppSettings';
import { t } from '../lib/i18n';

/** Administration › Google: the OAuth client people sign in with Google through, to keep their Google contacts and calendars in step and to sign in to Dakiya. */
export function GoogleAdminPage({ me }: { me: User }) {
  return (
    <OAuthAppSettings
      me={me}
      service={t('Google')}
      setting="google"
      intro={t('With a Google OAuth client set up here, people can sign in with Google from their Contacts page or their calendar\'s accounts, and their Google contacts and calendars are kept in step with Dakiya both ways. Google does not let either be reached with an app password, so this is the only way. It also lets people who link their Google account under Security sign in to Dakiya with it.')}
      steps={(redirect) => (
        <>
          <li>In console.cloud.google.com, make a project (or choose one) and turn on the "Google Contacts CardDAV API" and, for calendars, the "CalDAV API".</li>
          <li>Under Google Auth Platform, set up the consent screen. While it is in testing, add the people who will connect as test users; for everyone, publish it, which for contacts needs Google's review.</li>
          <li>Make an OAuth client of the type "Web application", with this as its authorised redirect URI: {redirect}</li>
          <li>Give its client ID and client secret here.</li>
        </>
      )}
      placeholder="1234-abc.apps.googleusercontent.com"
      removeQuestion={t('Remove it? Google contacts and calendars already connected stop syncing, and no one can sign in with Google.')}
    />
  );
}
