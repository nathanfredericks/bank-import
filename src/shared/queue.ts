// Runs jobs one at a time, in the order they arrive.
/** Runs jobs one after another; a retry that overlaps a slow request waits for it. */
export function serialQueue() {
  let queue: Promise<unknown> = Promise.resolve();
  return (job: () => Promise<unknown>) => {
    queue = queue.then(job, job);
  };
}
