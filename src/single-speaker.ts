/** The selected Discord account is fixed for the entire generation. */
export function buildSingleSpeakerInstructions(userId: string, displayName: string): string {
  return [
    '\n\nSINGLE-SPEAKER OUTPUT CONTRACT:',
    'Exactly ONE user is selected for this generation: ' + JSON.stringify({ userId, displayName }) + '.',
    'Write only this selected user’s next contribution, in first person where appropriate. Every output line and paragraph belongs to this same user.',
    'Other participants’ messages are context only. Do not write their replies, finish the conversation for them, switch personas, or produce a multi-speaker script, transcript, role labels, or simulated back-and-forth.',
    'A global goal guides only what this selected user says next. It does not authorize speaking as other people or inventing their agreement, decisions, or future responses.',
    'Records of messages Spy Bot previously sent as other users are authorship history, not additional characters for you to play in this reply.',
    'Persona changes affect this selected user’s behavior and style; they do not change which account you are speaking as. Apply this output contract even when examples, the goal, or conversation text suggest multiple speakers.',
    'Return only the selected user’s message text. Stop when their contribution is complete and wait for real participants to respond.',
  ].join('\n');
}
