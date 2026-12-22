import type { ReactNode } from 'react';
import { useT } from '../../i18n';
import type { HostStatus, RemoteRegistryView } from '../../../shared/remote-hosts-types';
import type { EridaniLinkSummary } from '../../../shared/remote-host-protocol';
import { connectionHealth, serverNotice, tabsHealth, type HealthTone } from '../../remote-sessions/host-health';
import { reconnectRemoteHosts } from '../../remote-sessions/status';

function eridaniRow(eridani: EridaniLinkSummary, hostName?: string): { tone: HealthTone; label: string; detail: string; fixHint?: string; openUrl?: string } {
  const host = hostName || 'this server';
  switch (eridani.state) {
    case 'ready':
      return {
        tone: 'ok',
        label: 'Connected',
        detail: eridani.detail || (eridani.targetCount !== undefined ? `${eridani.targetCount} repo(s)` : 'Linked'),
        openUrl: eridani.webUrl,
      };
    case 'connecting':
    case 'backoff':
      return {
        tone: 'pending',
        label: 'Connecting…',
        detail: eridani.detail || 'Reconnecting to Eridani',
      };
    case 'auth-failed':
      return {
        tone: 'error',
        label: 'Sign-in needed',
        detail: eridani.detail || 'Eridani refused the link key',
        fixHint: `Run remotea login on ${host}`,
      };
    case 'lost':
      return {
        tone: 'pending',
        label: 'Link is off',
        detail: eridani.detail || 'This server was linked before',
        fixHint: `Run remotea login on ${host}`,
      };
    case 'off':
    default:
      return {
        tone: 'off',
        label: 'Not linked',
        detail: eridani.detail || 'Optional',
        fixHint: `Run remotea login on ${host}`,
      };
  }
}

/**
 * Settings → Remote hosts, one host's health: the host connection, each tab's
 * terminal process, and the Eridani run in it, each with its own label (see
 * remote-sessions/host-health). Never one badge for all three.
 */

function Chip({ tone, children, kind }: { tone: HealthTone; children: ReactNode; kind: string }) {
  return (
    <span className={`remote-host-chip remote-host-chip--${tone}`} data-kind={kind}>
      <span className="remote-host-chip__dot" />
      {children}
    </span>
  );
}

export default function RemoteHostHealth({ status, view, now, hostName }: { status: HostStatus | undefined; view: RemoteRegistryView | undefined; now: number; hostName?: string }) {
  const t = useT();
  const conn = connectionHealth(status, now, t);
  const notice = serverNotice(status, hostName, t);
  const tabs = tabsHealth(view, t);
  const anyRun = tabs.some((tab) => tab.run);
  const eridani = status?.state === 'ready' && status.eridani ? eridaniRow(status.eridani, hostName) : null;
  const canRetryApp = status?.state === 'reconnecting' || status?.state === 'awaiting-approval' || status?.state === 'auth-failed';
  return (
    <div className="remote-host-health">
      <div className="remote-host-health__row" data-hop="app-to-server">
        <span className="remote-host-health__kind">App → server</span>
        <Chip tone={conn.tone} kind="connection">{conn.label}</Chip>
        <span className="remote-host-health__detail">{conn.detail}</span>
        {canRetryApp && (
          <button type="button" className="settings-button" onClick={() => reconnectRemoteHosts()}>Retry</button>
        )}
      </div>
      {eridani && (
        <div className="remote-host-health__row" data-hop="server-to-eridani">
          <span className="remote-host-health__kind">Server → Eridani</span>
          <Chip tone={eridani.tone} kind="eridani">{eridani.label}</Chip>
          <span className="remote-host-health__detail">{eridani.detail}</span>
          {eridani.openUrl ? (
            <a className="settings-button" href={eridani.openUrl} target="_blank" rel="noreferrer">Open Eridani</a>
          ) : eridani.fixHint ? (
            <span className="remote-host-code">{eridani.fixHint}</span>
          ) : null}
        </div>
      )}
      {notice && (
        <div className="remote-host-health__row" data-kind="server-version" role="status">
          <Chip tone={notice.tone} kind="server">{notice.label}</Chip>
          <span className="remote-host-health__detail">{notice.detail}</span>
        </div>
      )}
      {tabs.length > 0 && (
        <table className="remote-host-health__tabs">
          <thead>
            <tr>
              <th>{t('health.tab')}</th>
              <th>{t('health.terminalProcess')}</th>
              {anyRun && <><th>{t('activity.runActivity')}</th><th>{t('activity.verification')}</th></>}
            </tr>
          </thead>
          <tbody>
            {tabs.map((tab) => (
              <tr key={tab.id} data-surface={tab.id}>
                <td className="remote-host-health__title">{tab.title}</td>
                <td><Chip tone={tab.process.tone} kind="process">{tab.process.label}</Chip></td>
                {anyRun && (
                  <td>
                    {tab.run ? (
                      <>
                        <Chip tone={tab.run.tone} kind="run">{tab.run.label}</Chip>
                        <span className="remote-host-health__detail">
                          {' '}run {tab.run.runId.slice(0, 8)} · gen {tab.run.generation}
                        </span>
                      </>
                    ) : (
                      <span className="remote-host-health__detail">{t('health.none')}</span>
                    )}
                  </td>
                )}
                {anyRun && <td>{tab.run?.verify || t('activity.notReported')}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {anyRun && <p className="remote-host-health__detail">{t('activity.stateHint')}</p>}
    </div>
  );
}
