// Measure the lock from the committed betting barrier. Work after that barrier
// may run during the lock, but the draw cannot start until the deadline.
export function lockElapsed(lockedAt: Date | null, durationMs: number, now: Date) {
  return lockedAt !== null && now.getTime() >= lockedAt.getTime() + durationMs;
}

// A late reveal must not shorten the winning window. Before reveal (and for
// older records without an actual timestamp), use the scheduled deadline.
export function resultEndsAt(scheduled: Date, revealed: Date | null | undefined, durationMs: number) {
  return new Date((revealed ?? scheduled).getTime() + durationMs);
}
