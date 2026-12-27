import { isAdministrative } from '@dakiya/shared';
import { ChoosePassword, SplitAdministrator } from './components/AccountGate';
import { AdminConsole } from './components/AdminConsole';
import { AuthScreen, ResetPassword } from './components/AuthScreen';
import { MailApp } from './components/MailApp';
import { SetUpTwoStep } from './components/SecuritySettings';
import { UpdateNotice } from './components/UpdateNotice';
import { useEffect } from 'react';
import { useMe, useUpdateMe } from './lib/api';
import { language } from './lib/i18n';

/** The app, with a note on every screen when Dakiya was updated while it was open. */
export function App() {
  return (
    <>
      <Screens />
      <UpdateNotice />
    </>
  );
}

function Screens() {
  const me = useMe();
  const update = useUpdateMe();
  // The server writes its mail (reminders, a new password link) in the language this app is in, so it is told.
  const said = me.data?.language;
  useEffect(() => {
    if (me.data && said !== language()) update.mutate({ language: language() });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me.data?.id, said]);

  if (me.isPending) return <div className="min-h-screen bg-bg" />;
  if (me.isError) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg px-6 text-center text-fg-3" role="alert">
        {me.error.message}
      </div>
    );
  }
  const user = me.data;
  // The link in a password reset email opens here, signed out.
  const resetToken = location.pathname === '/reset' ? new URLSearchParams(location.search).get('token') : null;
  if (!user) return resetToken ? <ResetPassword token={resetToken} /> : <AuthScreen />;
  // A password given by someone else has to be replaced before anything opens.
  if (user.mustChangePassword) return <ChoosePassword user={user} />;
  // An administrator from before administrators stopped holding mail is asked, once, to become two sign-ins.
  if (user.needsSplit) return <SplitAdministrator user={user} />;
  // Required by an administrator and not set up yet: that comes first.
  if (user.mustSetUpTwoStep) return <SetUpTwoStep user={user} />;
  // Adding another sign-in beside this one (an administrator adding their mail, say): the sign-in page, then back.
  // Back from Google while adding (its two-step code, or what went wrong) lands there too.
  const params = new URLSearchParams(location.search);
  if (params.get('add') === '1' || params.has('google')) return <AuthScreen add={user.email} />;
  // Whoever runs Dakiya gets the console and no mail; everyone else gets their mail.
  return isAdministrative(user.permissions) ? <AdminConsole user={user} /> : <MailApp user={user} />;
}
