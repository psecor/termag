// Settings › Account, redesigned: who you are and
// Sign out, the laptops the termag CLI is signed in on, first-time setup
// again, and (for admins) the way to the Admin page's organization settings.
import React, { useEffect, useState } from 'react';
import { Button, LinkButton } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { useAuth } from '../../../contexts/AuthContext';
import { cliDevicesApi, type CliDeviceInfo } from '../../../services/api';
import { accountInitials } from '../../chat/SidebarChrome';
import { apiError } from '../AppearanceSection';
import { ConfirmModal } from './ConfirmModal';
import { SettingsCard, SettingsGroup, SettingsRow, Tag } from './ui';
import { PersonAvatar } from '../../../components/PersonAvatar';

const dayFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const timeFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function AccountPanel() {
  const { user, logout } = useAuth();
  const name = user?.displayName || user?.email || '';
  const admin = user?.role === 'admin';
  return (
    <>
      <SettingsGroup>
        <SettingsCard>
          <SettingsRow
            lead={<PersonAvatar userId={user?.id} size="large" className="sr-account-avatar" initials={accountInitials(name)} />}
            title={<span className="sr-account-name">{name}</span>}
            meta={<>
              {user?.displayName && user.email && <>{user.email} · </>}
              unix user <code>{user?.unixUsername}</code>
              {admin && <> · <Tag>admin</Tag></>}
            </>}
            actions={<Button onPress={logout}>Sign out</Button>}
          />
        </SettingsCard>
      </SettingsGroup>
      <CliSignIns />
      <SettingsGroup title="Setup">
        <SettingsCard>
          <SettingsRow
            title="Run first-time setup again"
            meta="Walks through an SSH key, GitHub, dotfiles, a box and a first project."
            actions={<LinkButton href="/welcome" size="small">Start setup</LinkButton>}
          />
          {admin && (
            <SettingsRow
              title="Organization settings"
              meta="Users, segments, spend and org defaults, on the Admin page. Admins only."
              actions={<LinkButton href="/admin" size="small" variant="minimal">Open Admin <Icon name="arrow-right-thin" size="medium" aria-hidden="true" /></LinkButton>}
            />
          )}
        </SettingsCard>
      </SettingsGroup>
    </>
  );
}

/** The CLI sign-ins, as rows with Sign out; the same API and confirm as today's CliDevicesSection. */
function CliSignIns() {
  const [devices, setDevices] = useState<CliDeviceInfo[] | null>(null);
  const [error, setError] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);
  const [confirming, setConfirming] = useState<CliDeviceInfo | null>(null);

  useEffect(() => {
    cliDevicesApi.list().then(setDevices).catch(err => { setDevices([]); setLoadFailed(true); setError(apiError(err, 'Failed to load CLI sign-ins')); });
  }, []);

  async function signOut(device: CliDeviceInfo) {
    setError('');
    try {
      await cliDevicesApi.revoke(device.id);
      setDevices(prev => (prev ?? []).filter(d => d.id !== device.id));
    } catch (err) {
      setError(apiError(err, 'Failed to sign the device out'));
    }
  }

  return (
    <SettingsGroup
      title="CLI sign-ins"
      id="cli-devices"
      count={devices && devices.length > 0 ? devices.length : undefined}
      note={<>Laptops signed in with <code>termag login</code>. A sign-in lapses after 7 days unused, and after 30 days regardless. Boxes use their own credentials, so they aren't listed.</>}
    >
      {error && <p className="sr-error" role="alert">{error}</p>}
      {devices && devices.length > 0 && (
        <SettingsCard>
          {devices.map(d => (
            <SettingsRow
              key={d.id}
              lead={<Icon name="device-desktop" size="medium" />}
              title={d.deviceName}
              meta={<>Last used {timeFmt.format(new Date(d.lastUsedAt))} · lapses {dayFmt.format(new Date(d.expiresAt))} unless used · <code>{d.tokenPrefix}</code></>}
              actions={<Button size="small" onPress={() => setConfirming(d)}>Sign out</Button>}
            />
          ))}
        </SettingsCard>
      )}
      {devices?.length === 0 && !loadFailed && (
        <SettingsCard><SettingsRow title="No laptops signed in" meta={<>To add one, run <code>termag login</code> on it.</>} /></SettingsCard>
      )}
      {confirming && (
        <ConfirmModal
          title={<>Sign out the CLI on {confirming.deviceName}?</>}
          detail={<>It will need <code>termag login</code> again.</>}
          confirmLabel="Sign out"
          onConfirm={() => { const d = confirming; setConfirming(null); void signOut(d); }}
          onCancel={() => setConfirming(null)}
        />
      )}
    </SettingsGroup>
  );
}
