import * as fs from 'fs';
import * as path from 'path';
import { ThemeConfig } from '../shared/types';
import { parseThemeFileContent, loadBundledThemes } from './theme-loader';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Ghostty's `background-opacity` as a 0..1 number.
 *
 * Not `parseFloat(raw) || 1`: parseFloat('0') is 0, which is falsy, so the one
 * value a user could only have set deliberately — fully transparent — was the
 * single value silently replaced by fully opaque. The WT path already avoids
 * this by testing `typeof === 'number'` instead of truthiness.
 */
function parseOpacity(raw: string | undefined, fallback: number | undefined): number {
  const parsed = raw === undefined ? NaN : parseFloat(raw);
  if (Number.isFinite(parsed)) return clamp01(parsed);
  return typeof fallback === 'number' && Number.isFinite(fallback) ? fallback : 1;
}

/** A 0..1 opacity fraction, whatever the config file claimed. */
function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function normalizeColor(color: string): string {
  if (!color) return '';
  const c = color.trim();
  if (c.startsWith('#')) return c;
  if (/^[0-9a-fA-F]{6}$/.test(c)) return `#${c}`;
  return c;
}

// ---------------------------------------------------------------------------
// Windows Terminal config parser
// ---------------------------------------------------------------------------

interface WTProfile {
  guid?: string;
  name?: string;
  font?: { face?: string; size?: number };
  fontSize?: number;
  fontFace?: string;
  colorScheme?: string;
  /** WT 1.12+ background opacity, 0-100. */
  opacity?: number;
  /** Pre-1.12 acrylic transparency, 0.0-1.0. Only meaningful with useAcrylic. */
  useAcrylic?: boolean;
  acrylicOpacity?: number;
}

interface WTColorScheme {
  name?: string;
  background?: string;
  foreground?: string;
  cursorColor?: string;
  selectionBackground?: string;
  selectionForeground?: string;
  // ANSI colors — named style
  black?: string;
  red?: string;
  green?: string;
  yellow?: string;
  blue?: string;
  purple?: string;
  cyan?: string;
  white?: string;
  brightBlack?: string;
  brightRed?: string;
  brightGreen?: string;
  brightYellow?: string;
  brightBlue?: string;
  brightPurple?: string;
  brightCyan?: string;
  brightWhite?: string;
  // Numbered style (color0 … color15)
  [key: string]: string | undefined;
}

interface WTSettings {
  defaultProfile?: string;
  profiles?: { defaults?: WTProfile; list?: WTProfile[] } | WTProfile[];
  schemes?: WTColorScheme[];
}

/**
 * Fold `profiles.defaults` into a profile, the way Windows Terminal itself
 * does: every key in `defaults` is inherited by every profile in `list`, and
 * the profile's own keys win.
 *
 * This is not an edge case — it is where the WT UI writes anything set under
 * "Defaults", so a settings.json whose colour scheme, font and opacity are all
 * global (a very ordinary one) carries NONE of them on the profile itself. Read
 * without this merge, such a config imports as bare defaults: stock font, 100%
 * opacity, and whichever scheme the `schemes[0]` fallback happened to land on.
 *
 * `font` merges one level deeper because WT inherits its sub-keys
 * independently — a profile overriding only `font.size` keeps the global face.
 */
function mergeProfileDefaults(defaults: WTProfile | undefined, profile: WTProfile): WTProfile {
  if (!defaults) return profile;
  const merged: WTProfile = { ...defaults, ...profile };
  if (defaults.font || profile.font) {
    merged.font = { ...defaults.font, ...profile.font };
  }
  return merged;
}

/**
 * A Windows Terminal profile's background opacity, as a 0..1 fraction.
 *
 * WT spells this two ways. `opacity` (0-100) is the modern key and applies
 * whether or not acrylic is on — `useAcrylic` only decides whether the backdrop
 * is blurred. `acrylicOpacity` (0.0-1.0) is the pre-1.12 key and meant nothing
 * unless `useAcrylic` was set, which is why it is only consulted in that case.
 * A profile carrying both is a config that predates the rename and has been
 * half-migrated, so the modern key wins.
 */
function profileOpacity(profile: WTProfile): number {
  if (typeof profile.opacity === 'number' && Number.isFinite(profile.opacity)) {
    return clamp01(profile.opacity / 100);
  }
  if (profile.useAcrylic && typeof profile.acrylicOpacity === 'number'
      && Number.isFinite(profile.acrylicOpacity)) {
    return clamp01(profile.acrylicOpacity);
  }
  return 1.0;
}

function schemeToTheme(profile: WTProfile, scheme: WTColorScheme): ThemeConfig {
  const palette: string[] = [
    normalizeColor(scheme.black || scheme['color0'] || ''),
    normalizeColor(scheme.red || scheme['color1'] || ''),
    normalizeColor(scheme.green || scheme['color2'] || ''),
    normalizeColor(scheme.yellow || scheme['color3'] || ''),
    normalizeColor(scheme.blue || scheme['color4'] || ''),
    normalizeColor(scheme.purple || scheme['color5'] || ''),
    normalizeColor(scheme.cyan || scheme['color6'] || ''),
    normalizeColor(scheme.white || scheme['color7'] || ''),
    normalizeColor(scheme.brightBlack || scheme['color8'] || ''),
    normalizeColor(scheme.brightRed || scheme['color9'] || ''),
    normalizeColor(scheme.brightGreen || scheme['color10'] || ''),
    normalizeColor(scheme.brightYellow || scheme['color11'] || ''),
    normalizeColor(scheme.brightBlue || scheme['color12'] || ''),
    normalizeColor(scheme.brightPurple || scheme['color13'] || ''),
    normalizeColor(scheme.brightCyan || scheme['color14'] || ''),
    normalizeColor(scheme.brightWhite || scheme['color15'] || ''),
  ];

  const fontFace =
    (profile.font?.face) ||
    profile.fontFace ||
    'Cascadia Mono';
  const fontSize =
    profile.font?.size ||
    profile.fontSize ||
    13;

  return {
    name: scheme.name || 'Windows Terminal',
    background: normalizeColor(scheme.background || ''),
    foreground: normalizeColor(scheme.foreground || ''),
    cursor: normalizeColor(scheme.cursorColor || ''),
    cursorText: '',
    selectionBackground: normalizeColor(scheme.selectionBackground || ''),
    selectionForeground: normalizeColor(scheme.selectionForeground || ''),
    palette,
    fontFamily: fontFace,
    fontSize,
    backgroundOpacity: profileOpacity(profile),
  };
}

/**
 * Parse a Windows Terminal settings JSON object directly.
 * Exposed as a named export so tests can call it without hitting the filesystem.
 */
export function parseWindowsTerminalSettingsJson(settings: WTSettings): ThemeConfig | null {
  try {
    const defaultGuid = settings.defaultProfile;

    // Normalise profiles list (can be object with .list or plain array)
    let profiles: WTProfile[] = [];
    let profileDefaults: WTProfile | undefined;
    if (Array.isArray(settings.profiles)) {
      profiles = settings.profiles;
    } else if (settings.profiles) {
      if (Array.isArray(settings.profiles.list)) profiles = settings.profiles.list;
      profileDefaults = settings.profiles.defaults;
    }

    // Find default profile
    let defaultProfile: WTProfile | undefined;
    if (defaultGuid) {
      defaultProfile = profiles.find(
        (p) => p.guid?.toLowerCase() === defaultGuid.toLowerCase(),
      );
    }
    if (!defaultProfile && profiles.length > 0) {
      defaultProfile = profiles[0];
    }
    if (!defaultProfile) defaultProfile = {};

    // Everything downstream reads the INHERITED profile, never the raw entry.
    const effective = mergeProfileDefaults(profileDefaults, defaultProfile);

    const schemes: WTColorScheme[] = settings.schemes || [];

    // Find matching color scheme
    let scheme: WTColorScheme | undefined;
    if (effective.colorScheme) {
      scheme = schemes.find((s) => s.name === effective.colorScheme);
    }
    if (!scheme && schemes.length > 0) {
      scheme = schemes[0];
    }
    if (!scheme) scheme = {};

    return schemeToTheme(effective, scheme);
  } catch {
    return null;
  }
}

/**
 * Reads Windows Terminal settings.json from %LOCALAPPDATA% and returns a ThemeConfig.
 */
export function parseWindowsTerminalConfig(): ThemeConfig | null {
  try {
    const localAppData = process.env.LOCALAPPDATA;
    if (!localAppData) return null;

    const settingsPath = path.join(
      localAppData,
      'Packages',
      'Microsoft.WindowsTerminal_8wekyb3d8bbwe',
      'LocalState',
      'settings.json',
    );

    if (!fs.existsSync(settingsPath)) return null;

    const raw = fs.readFileSync(settingsPath, 'utf-8');
    const settings: WTSettings = JSON.parse(raw);
    return parseWindowsTerminalSettingsJson(settings);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Ghostty config parser
// ---------------------------------------------------------------------------

/**
 * Parse a Ghostty config string (not file) and return a ThemeConfig.
 * Exposed as a named export so tests can call it without touching the filesystem.
 */
export function parseGhosttyConfigString(
  text: string,
  themeMap?: Map<string, ThemeConfig>,
): ThemeConfig | null {
  try {
    const values: Record<string, string> = {};
    const palette: string[] = new Array(16).fill('');

    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim();
      const value = line.slice(eqIdx + 1).trim();

      if (key === 'palette') {
        const innerEq = value.indexOf('=');
        if (innerEq !== -1) {
          const idx = parseInt(value.slice(0, innerEq).trim(), 10);
          const color = value.slice(innerEq + 1).trim();
          if (!isNaN(idx) && idx >= 0 && idx <= 15) {
            palette[idx] = normalizeColor(color);
          }
        }
      } else {
        values[key] = value;
      }
    }

    // If a theme is specified, try to load it and merge (config values override theme)
    let base: ThemeConfig | null = null;
    if (values['theme'] && themeMap) {
      base = themeMap.get(values['theme']) || null;
    }

    const background = normalizeColor(values['background'] || base?.background || '');
    const foreground = normalizeColor(values['foreground'] || base?.foreground || '');

    // Merge palette: config entries override theme palette
    const mergedPalette = base
      ? base.palette.map((c, i) => palette[i] || c)
      : palette;

    return {
      name: values['theme'] || 'Ghostty',
      background: background || '#000000',
      foreground: foreground || '#ffffff',
      cursor: normalizeColor(values['cursor-color'] || base?.cursor || ''),
      cursorText: '',
      selectionBackground: normalizeColor(
        values['selection-background'] || base?.selectionBackground || '',
      ),
      selectionForeground: normalizeColor(
        values['selection-foreground'] || base?.selectionForeground || '',
      ),
      palette: mergedPalette,
      fontFamily: values['font-family'] || base?.fontFamily || 'Cascadia Mono',
      fontSize: parseFloat(values['font-size'] || String(base?.fontSize ?? 13)) || 13,
      backgroundOpacity: parseOpacity(values['background-opacity'], base?.backgroundOpacity),
    };
  } catch {
    return null;
  }
}

/**
 * Reads ~/.config/ghostty/config and returns a ThemeConfig.
 */
export function parseGhosttyConfig(): ThemeConfig | null {
  try {
    const userProfile = process.env.USERPROFILE || process.env.HOME;
    if (!userProfile) return null;

    const configPath = path.join(userProfile, '.config', 'ghostty', 'config');
    if (!fs.existsSync(configPath)) return null;

    const text = fs.readFileSync(configPath, 'utf-8');

    // Load bundled themes so that a `theme = XYZ` directive can be resolved
    const themeMap = loadBundledThemes();
    return parseGhosttyConfigString(text, themeMap);
  } catch {
    return null;
  }
}

/**
 * Parse a Ghostty-format theme file string into a ThemeConfig.
 * Re-exported from theme-loader for convenience.
 */
export { parseThemeFileContent };
