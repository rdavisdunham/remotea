import { useT } from '../../i18n';
import { executionLocationText, executionWarningText } from '../../utils/execution-location-text';
import { useEffect } from 'react';
import { decodeLaunch, encodeLaunch, launchWarnings } from '../../../shared/execution-location';
import { startRemoteHostStatus, useRemoteHosts } from '../../remote-sessions/status';

/**
 * Picks the host a launch runs on, and the command it starts there. Terminals
 * open on remote hosts only, so the choices are the hosts, plus "inherit" for
 * a profile that follows its workspace. A launch saved for this computer names
 * no host: a profile shows it as inheriting, and picking a host replaces it.
 */
export default function LaunchLocationEditor({ shell, cwd, inherit = false, onChange }: { shell?: string; cwd?: string; inherit?: boolean; onChange: (shell: string) => void }) {
  const t = useT();
  useEffect(() => startRemoteHostStatus(), []);
  const { hosts, loaded, loadError } = useRemoteHosts();
  const { location, command } = decodeLaunch(shell);
  const hostId = location.kind === 'remote' ? location.hostId : '';
  const value = hostId || (inherit ? '__inherit' : '');
  return <>
    <label>{t('execution.location')} <select className="settings-select" value={value} onChange={(e) => onChange(e.target.value === '__inherit' ? '' : encodeLaunch({ kind: 'remote', hostId: e.target.value }, ''))}>
      {inherit && <option value="__inherit">{t('execution.inherit')}</option>}
      {hostId && !hosts[hostId] && <option value={hostId}>{t(loaded && !loadError ? 'execution.missingHost' : 'execution.savedHost').replace('{host}', hostId)}</option>}
      {Object.values(hosts).map((host) => <option key={host.id} value={host.id}>{host.name}</option>)}
    </select></label>
    {location.kind === 'remote' && <>
      <label>{t('execution.command')} <input className="settings-input" value={command} onChange={(e) => onChange(encodeLaunch(location, e.target.value))} /></label>
      <p className="settings-hint">{t('execution.directoryScope').replace('{location}', executionLocationText(t, location, hosts))}</p>
      <p className="settings-hint">{t('execution.hostReadiness')}</p>
    </>}
    {value === '__inherit' && <p className="settings-hint">{t('execution.inheritHint')}</p>}
    {launchWarnings(shell, cwd, hosts, loaded && !loadError).map((warning) => <p role="status" className="settings-hint" key={warning}>{executionWarningText(t, warning, location)}</p>)}
  </>;
}
