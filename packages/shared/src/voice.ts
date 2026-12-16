/** Voice presets: effects applied to the creator's own recorded voice. No voice cloning. */
export const VOICE_PRESETS = [
  { id: 'natural', label: 'Natural', hint: 'Your voice, cleaned up' },
  { id: 'deep', label: 'Deep', hint: 'Lower and fuller' },
  { id: 'squeaky', label: 'Squeaky', hint: 'High and tiny' },
  { id: 'kid', label: 'Kid', hint: 'Younger and brighter' },
  { id: 'old_man', label: 'Old man', hint: 'Lower with a wobble' },
  { id: 'robot', label: 'Robot', hint: 'Flat, metallic' },
] as const;
export type VoicePresetId = (typeof VOICE_PRESETS)[number]['id'];

export interface VoiceEffect {
  preset: VoicePresetId;
  /** Extra semitones, -12..12. */
  pitch?: number;
  /** -1 younger .. +1 older. */
  age?: number;
}

export const ACTING_INTENSITIES = ['subtle', 'normal', 'exaggerated', 'extreme'] as const;
export type ActingIntensity = (typeof ACTING_INTENSITIES)[number];

/** Listener reactions the auto-reactions job writes as action clips. */
export const REACTIONS = ['look_at', 'nod', 'smile', 'laugh', 'flinch', 'eye_roll', 'sympathetic', 'worried', 'surprised', 'think'] as const;
