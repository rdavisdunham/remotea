// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
const mounted = vi.hoisted(() => ({ phone: vi.fn(), changelog: vi.fn(), tea: vi.fn() }));
vi.mock('../../src/renderer/components/Settings/RemoteConsoleSettings', () => ({ default: () => { mounted.phone(); return createElement('div', null, 'Phone controls'); } }));
vi.mock('../../src/renderer/components/Settings/ChangelogSettings', () => ({ default: () => { mounted.changelog(); return createElement('div', null, 'Release history'); } }));
vi.mock('../../src/renderer/components/Settings/GeneralSettings', () => ({ default: () => createElement('div', null, 'Appearance controls') }));
vi.mock('../../src/renderer/components/Settings/TeaAssistantSettings', () => ({default:(props:{initialHostId?:string})=>{mounted.tea(props);return createElement('div',null,'Tea API key controls')}}));
import SettingsWindow from '../../src/renderer/components/Settings/SettingsWindow';
let cleanup: (() => void) | undefined;
afterEach(() => { cleanup?.(); cleanup = undefined; vi.clearAllMocks(); });
it('preserves old initialTab links and mounts operational sections only when selected', async () => {
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  cleanup = () => { act(() => root.unmount()); container.remove(); };
  await act(async () => root.render(createElement(SettingsWindow, { initialTab: 'General', onClose: vi.fn() })));
  expect(container.textContent).toContain('Appearance controls');
  expect(mounted.phone).not.toHaveBeenCalled();
  expect(mounted.changelog).not.toHaveBeenCalled();
  const buttons = [...container.querySelectorAll('button')];
  expect(buttons.map(button => button.textContent)).not.toContain('Agent integration');
  const phone = buttons.find(button => button.textContent === 'Phone access');
  expect(phone).toBeDefined();
  await act(async () => phone!.click());
  expect(mounted.phone).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('Phone controls');
  expect(container.textContent).not.toContain('Appearance controls');
  expect(mounted.changelog).not.toHaveBeenCalled();
});

it('shows section-owned snapshots and separates host and phone ownership', async () => {
  const { default: SettingsScope } = await import('../../src/renderer/components/Settings/SettingsScope');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  cleanup = () => { act(() => root.unmount()); container.remove(); };

  await act(async () => root.render(createElement(SettingsScope, { section: 'Terminal' })));
  const snapshot = JSON.parse(container.querySelector('pre')!.textContent!);
  expect(Object.keys(snapshot)).toEqual(['terminalPrefs']);
  expect(container.textContent).toContain('cannot identify whether an individual value');

  await act(async () => root.render(createElement(SettingsScope, { section: 'Hosts' })));
  expect(container.querySelector('pre')).toBeNull();
  expect(container.textContent).toContain('connection definitions and credentials');
  expect(container.textContent).not.toContain('Ordinary preferences save immediately');

  await act(async () => root.render(createElement(SettingsScope, { section: 'Remote' })));
  expect(container.querySelector('pre')).toBeNull();
  expect(container.textContent).toContain('paired-device store');
});

it('opens the dedicated Dani tab (section ID Tea) and forwards its host deep link', async () => {
  const container=document.createElement('div');document.body.append(container);
  const root=createRoot(container);
  cleanup=()=>{act(()=>root.unmount());container.remove();};
  await act(async()=>root.render(createElement(SettingsWindow,{initialTab:'Tea',initialHostId:'selected-host',onClose:vi.fn()})));
  expect(container.querySelector('.settings-tab--active')?.textContent).toBe('Dani');
  expect(container.textContent).toContain('Tea API key controls');
  expect(mounted.tea).toHaveBeenCalledWith(expect.objectContaining({initialHostId:'selected-host'}));
});
