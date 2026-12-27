/** The time comes first, as a narrow queue cuts the end off. */
export function pausedLabel({ message, retryAtMs }: { message: string; retryAtMs: number }): string {
  const until = new Date(retryAtMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `Paused until ${until}: ${message}`;
}
