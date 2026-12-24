/**
 * Read-only wording for the demo's feedback controls: each control is a disclosure that explains
 * what it would do in the reader's own edition, and never votes or posts.
 */
export function feedbackExplanation(label: string): string {
  const text = label.trim().toLowerCase().replace(/\s+/g, ' ');
  if (text === 'like') return 'In your own edition, this tells the ranker you want more stories like this.';
  if (text === 'less like this') return 'In your own edition, this tells the ranker you want fewer stories like this.';
  if (text === 'more') return 'In your own edition, this tells the ranker you want more stories with this theme.';
  if (text === 'less') return 'In your own edition, this tells the ranker you want fewer stories with this theme.';
  if (text === 'mute this topic') return 'In your own edition, this hides future topics like this one.';
  return 'In your own edition, this changes what the ranker shows you next time.';
}
