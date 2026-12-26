import { useEffect, useState } from 'react';
import { useT } from '../../i18n';
import { startRemoteHostStatus } from '../../remote-sessions/status';
import '../../styles/connect-screen.css';

interface ConnectScreenProps {
  /** Open Settings on the hosts page: the Eridani sign-in state, the hosts it found and the form that adds one. */
  onOpenHosts: () => void;
  /** Put the screen away. Left out when no workspace is open behind it. */
  onClose?: () => void;
}

type SignIn = (origin?: string) => Promise<{ ok: boolean; error?: string }>;

/**
 * Shown in place of the terminals while there is no host to open one on. It
 * adds nothing of its own: both ways in lead to Settings → Hosts. The screen
 * goes away by itself once a host is the default (remote-sessions/status.ts).
 */
export default function ConnectScreen({ onOpenHosts, onClose }: ConnectScreenProps) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A host found by the sign-in arrives as a status push; listen even when
  // nothing else on screen does (no pane, sidebar hidden).
  useEffect(() => startRemoteHostStatus(), []);

  const signIn = async () => {
    const start = (window as unknown as { remotea?: { remoteHosts?: { eridaniStartSignIn?: SignIn } } }).remotea?.remoteHosts?.eridaniStartSignIn;
    if (!start) {
      onOpenHosts();
      return;
    }
    setBusy(true);
    setError(null);
    const res = await start();
    setBusy(false);
    // The code to approve in the browser, and Cancel, are on the hosts page.
    if (res.ok) onOpenHosts();
    else setError(res.error ?? t('connect.signInFailed'));
  };

  return (
    <div className="connect-screen">
      <div className="connect-screen__card" role="region" aria-labelledby="connect-screen-title">
        <h2 className="connect-screen__title" id="connect-screen-title">{t('remote.host.emptyTitle')}</h2>
        <p className="connect-screen__body">{t('connect.body')}</p>
        <div className="connect-screen__actions">
          <button type="button" className="connect-screen__button connect-screen__button--primary" disabled={busy} onClick={() => void signIn()}>
            {t('connect.signIn')}
          </button>
          <button type="button" className="connect-screen__button" onClick={onOpenHosts}>
            {t('remote.host.add')}
          </button>
          {onClose && (
            <button type="button" className="connect-screen__button connect-screen__button--quiet" onClick={onClose}>
              {t('connect.notNow')}
            </button>
          )}
        </div>
        {error && <p className="connect-screen__error" role="alert">{error}</p>}
      </div>
    </div>
  );
}
