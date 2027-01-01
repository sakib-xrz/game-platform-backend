// Coalesce concurrent requests only. Settled values and errors are discarded.
// Only use for identical public reads with no player-specific input.
export function shareRead<T>(read: () => PromiseLike<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    pending ??= Promise.resolve(read()).finally(() => { pending = undefined; });
    return pending;
  };
}
