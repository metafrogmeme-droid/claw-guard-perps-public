// One error type for the host guard files, so the day log and the guard store can share it.

export class GuardStateError extends Error {
  constructor(
    readonly code: 'missing' | 'corrupt' | 'locked' | 'future-day' | 'stop' | 'cap' | 'unreadable' | 'paused',
    message: string,
  ) {
    super(message);
    this.name = 'GuardStateError';
  }
}
