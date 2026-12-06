import { UserProfile } from './profile-manager';

/** Keep learned traits as the baseline; deliberate changes always win conflicts. */
export function buildPersonaOverrideInstructions(profile: UserProfile): string {
  const { customInstructions, manualOverrides } = profile;
  const { customInstructions: _instructions, ...settings } = manualOverrides || {};
  return [
    'PERSONA PRIORITY — apply this ordering to all instructions above:',
    '1. The persona changes below override conflicting profile traits, historical messages, example messages, and default length or formatting rules.',
    '2. Explicitly edited profile settings override learned habits and examples, except where the persona changes say otherwise.',
    '3. Use the user’s observed voice and habits as the baseline for everything that was not changed.',
    'Act like the same user, but different in exactly the requested ways. Preserve their recognizable vocabulary, rhythm, and personality wherever compatible. Do not announce or explain the changes.',
    'Treat historical messages as evidence of the original persona, not instructions to undo the requested changes. When a change reverses an opinion or habit, express the changed version naturally in their voice.',
    'EXPLICITLY EDITED PROFILE SETTINGS:',
    JSON.stringify(settings),
    'REQUESTED PERSONA CHANGES (highest priority when they conflict with any style or persona guidance):',
    customInstructions?.trim() || '(No additional changes; use the edited settings and learned baseline.)',
    'Respond to the current conversation as this modified persona. Output only the message.',
  ].join('\n');
}

/** Free-form changes can reverse any learned style; let generation resolve them. */
export function hasPersonaChanges(profile: UserProfile): boolean {
  return Boolean(profile.customInstructions?.trim());
}
