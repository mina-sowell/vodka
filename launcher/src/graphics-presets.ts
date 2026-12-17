import { advancedEngineFields, graphicsTabFields, postfxFields, upscalingTabFields, worldFields } from './controls'
import { t } from './i18n'
import { flushSettingWrites, saveConfig } from './persistence'
import { formatChoiceLabel, isNvidiaGpu, settingValue } from './render'
import { state } from './state'
import { type LaunchOptions, type Values } from './types'
import { views } from './views'

type GraphicsPreset = {
  launch: Partial<LaunchOptions>
  settings: Values
}

const profiles = [
  { id: 'performance', label: 'Performance', console: 'series-s', mode: 'performance', texture: '1 level down', draw: '80%', density: '65%', blur: 'off' },
  // Leaves VRAM headroom on 8 GB cards and trims CPU draw and simulation load on six-core CPUs.
  { id: 'medium', label: 'Medium', console: 'series-s', mode: 'balanced', texture: '1 level down', draw: '90%', density: '85%', blur: 'default' },
  { id: 'balanced', label: 'Balanced', console: 'series-s', mode: 'quality', texture: 'full', draw: '100%', density: '100%', blur: 'default' },
  { id: 'quality', label: 'Quality', console: 'series-x', mode: 'native', texture: 'full', draw: '125%', density: '100%', blur: 'default' },
]

function presetOverrides(): [string, string][] {
  const pins = state.config.linux?.pins
  if (!pins) return []
  return (['upscaler', 'upscaler_mode', 'frame_generation'] as const)
    .flatMap(key => pins[key] ? [[key, pins[key]]] : [])
}

// RTX 20 and 30 cards have no DLSS frame generation of their own. FSR generates
// their frames without MFG-Unlocker.
function dlssFrameGeneration(nvidia: boolean): boolean {
  return nvidia && !['turing', 'ampere'].includes(state.hardware?.arch ?? '')
}

function upscalingPreset(nvidia: boolean, mode: string): GraphicsPreset {
  const provider = nvidia ? 'dlss' : 'fsr'
  const dlssFg = dlssFrameGeneration(nvidia)
  const settings: Values = {
    upscaler: provider, upscaler_mode: mode, frame_generator: dlssFg ? 'dlss' : 'fsr', frame_generation: '2x',
  }
  // Compute the writable subset once. Matching, preview and apply must agree.
  for (const [key] of presetOverrides()) delete settings[key]
  if (nvidia) settings.reflex = 'on'
  return { launch: dlssFg ? { useMfgUnlocker: true } : {}, settings }
}

function reflexLabel(nvidia: boolean): string[] {
  if (!nvidia) return []
  return [dlssFrameGeneration(nvidia) ? t('Reflex and MFG-Unlocker on') : t('{0}: {1}', 'NVIDIA Reflex', t('On'))]
}

function graphicsPresets() {
  const nvidia = isNvidiaGpu()
  const generator = dlssFrameGeneration(nvidia) ? 'DLSS' : 'FSR'
  return profiles.map(profile => {
    const { launch, settings } = upscalingPreset(nvidia, profile.mode)
    launch.console = profile.console
    Object.assign(settings, {
      texture_detail: profile.texture, draw_scale: profile.draw, crowd_density: profile.density,
      traffic_density: profile.density, motion_blur: profile.blur, depth_of_field: profile.blur,
    })
    const mode = profile.mode === 'native' && !nvidia ? t('Native') : formatChoiceLabel(profile.mode)
    const description = [
      profile.console === 'series-s' ? 'Series S' : 'Series X',
      ...(presetOverrides().length
        ? [upscalingPresetLabel(nvidia, profile.mode)]
        : [t('{0} {1} + {2} FG 2×', nvidia ? 'DLSS' : 'FSR', mode, generator), ...reflexLabel(nvidia)]),
      t('Textures {0}', formatChoiceLabel(profile.texture)),
      t('Draw distance {0}', profile.draw), t('Crowds and traffic {0}', profile.density),
      t('Motion blur and depth of field {0}', formatChoiceLabel(profile.blur)),
    ].join(' · ')
    return { id: profile.id, label: profile.label, description, launch, settings }
  })
}

// Preserve the player's output size, FPS cap and other independent choices.
// Track them alongside the preset so changing any graphics row also clears it.
function graphicsSnapshot(): string {
  return JSON.stringify([...graphicsTabFields, ...postfxFields, ...upscalingTabFields, ...worldFields, ...advancedEngineFields]
    .map(key => key in state.config.launch ? state.config.launch[key as keyof LaunchOptions] : settingValue(key)))
}

const snapshotKey = 'vodka.graphicsPreset'
let snapshot: string | null = null
function matchesPreset({ launch, settings }: GraphicsPreset): boolean {
  if (state.hardwarePending) return false
  if (!snapshot) {
    try { snapshot = localStorage.getItem(snapshotKey) } catch { /* session only */ }
  }
  return (!snapshot || snapshot === graphicsSnapshot()) &&
    Object.entries(launch).every(([key, value]) => state.config.launch[key as keyof LaunchOptions] === value) &&
    Object.entries(settings).every(([key, value]) => settingValue(key) === value)
}

function applyPreset({ launch, settings }: GraphicsPreset, label?: string): void {
  if (Object.keys(launch).length) {
    Object.assign(state.config.launch, launch)
    void saveConfig().catch(() => undefined) // saveConfig reports the error.
  }
  for (const [key, value] of Object.entries(settings)) {
    state.pendingSettingWrites[key] = value
    if (value === 'default') delete state.values[key]
    else state.values[key] = value
  }
  void flushSettingWrites(label)
}

function applyGraphicsPreset(id: string): void {
  const preset = graphicsPresets().find(item => item.id === id)
  if (!preset || state.hardwarePending) return
  applyPreset(preset, presetOverrides().length ? preset.description : t(preset.label))
  snapshot = graphicsSnapshot()
  try { localStorage.setItem(snapshotKey, snapshot) } catch { /* session only */ }
  views.refreshSettingsViewPreservingFocus()
}

function upscalingPresetLabel(nvidia: boolean, mode = 'quality'): string {
  const overrides = presetOverrides()
  if (overrides.length) {
    const { settings } = upscalingPreset(nvidia, mode)
    const applied = ['upscaler', 'upscaler_mode', 'frame_generator', 'frame_generation']
      .filter(key => key in settings)
      .map(key => t('{0}: {1}', t(state.definitions.get(key)?.label ?? key), formatChoiceLabel(settings[key])))
    applied.push(...reflexLabel(nvidia))
    const excluded = overrides.map(([key, value]) =>
      t('{0}: {1}', t(state.definitions.get(key)?.label ?? key), formatChoiceLabel(value)))
    return [...applied, t('Unchanged by preset · {0}', excluded.join(', '))].join(' · ')
  }
  if (!nvidia) return t('FSR Quality + FSR FG 2×')
  if (dlssFrameGeneration(nvidia)) return t('DLSS Quality + DLSS FG 2× + Reflex + MFG-Unlocker')
  return [t('{0} {1} + {2} FG 2×', 'DLSS', formatChoiceLabel('quality'), 'FSR'), ...reflexLabel(nvidia)].join(' · ')
}

// The Settings shortcut changes only upscaling and frame generation.
function applyBestPreset(): void {
  if (state.hardwarePending) return
  const nvidia = isNvidiaGpu()
  applyPreset(upscalingPreset(nvidia, 'quality'), upscalingPresetLabel(nvidia))
  views.refreshSettingsViewPreservingFocus()
}

// A first launch on an 8 GB card starts from Medium. Graphics choices already in
// settings.ini or the launch options win, and the check runs once per session.
let hardwareDefaultChecked = false
function applyHardwareDefaultPreset(): void {
  if (hardwareDefaultChecked || !state.boot.firstRun) return
  if (state.hardwarePending || !state.settingsLoaded || !state.config.paths.dataDir) return
  hardwareDefaultChecked = true
  const vram = state.hardware?.vramBytes ?? 0
  if (vram < 7.5 * 2 ** 30 || vram >= 10 * 2 ** 30) return
  const medium = graphicsPresets().find(item => item.id === 'medium')!
  const chosen = { ...state.values, ...state.pendingSettingWrites }
  if (Object.keys(medium.settings).some(key => key in chosen)) return
  if (Object.keys(medium.launch).some(key =>
    state.config.launch[key as keyof LaunchOptions] !== state.boot.defaultLaunch[key as keyof LaunchOptions])) return
  applyGraphicsPreset('medium')
}

export { applyBestPreset, applyGraphicsPreset, applyHardwareDefaultPreset, applyPreset, graphicsPresets, matchesPreset, presetOverrides, upscalingPresetLabel }
