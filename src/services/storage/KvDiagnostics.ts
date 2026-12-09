import { milestone, registerStatus } from "../Diagnostics";

let sequence = 0;
const batches = new Map<
  number,
  { process: string; stage: string; started: number }
>();

registerStatus(() =>
  Array.from(batches, ([id, { process, stage, started }]) => ({
    process,
    stage,
    id,
    elapsedMs: Math.round(performance.now() - started),
  })),
);

/** Count backend batches, never their keys, values or authentication data. */
export async function kvBatch<T>(
  backend: "local" | "cvm",
  namespace: string,
  operation: string,
  run: () => Promise<T>,
): Promise<T> {
  const id = ++sequence;
  const started = performance.now();
  const process = `${backend} ${namespace}`;
  batches.set(id, { process, stage: operation, started });
  let failed = false;
  try {
    return await run();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    batches.delete(id);
    const ms = Math.round(performance.now() - started);
    milestone(
      "kv",
      `#${id} ${process} · ${operation} · ${failed ? "failed" : "done"} in ${ms}ms`,
      failed ? "warn" : "log",
    );
  }
}
