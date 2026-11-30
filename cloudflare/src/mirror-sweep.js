import { isSubrequestLimit } from "./mirror-queue.js";
import { collectMirror } from "./mirror.js";

const maximumBatches = 40;
const propagationDelay = 90_000;
export const mirrorPauseKey = "collect/http/v1/pause/agenciasertao.com";
export const mirrorSweepKey = id => "collect/mirror/v1/sweep/" + id;
const storageOptions = { expirationTtl: 14 * 86400 };

function mergeResult(previous, output, id, batch, slot) {
  const unsent = new Set(output.errors.filter(item => isSubrequestLimit(item.error)).map(item => item.station));
  const currentAttempts = new Set((output.attempted ?? []).filter(code => !unsent.has(code)));
  const attempted = new Set([...(previous?.attempted ?? []), ...currentAttempts]);
  const successful = new Set([...(previous?.successful ?? []), ...(output.successful ?? [])]);
  const failures = new Map((previous?.errors ?? []).map(item => [item.station, item.error]));
  for (const code of output.successful ?? []) failures.delete(code);
  for (const item of output.errors) if (currentAttempts.has(item.station)) failures.set(item.station, item.error);
  const queue = output.queue ?? previous?.queue;
  return { id, slot, batches: batch, attempted: [...attempted], successful: [...successful],
    stationsVisited: attempted.size, filesRead: successful.size,
    queue, errors: [...failures].map(([station, error]) => ({ station, error })) };
}

export async function collectMirrorSweep(event, step, env, fetcher = fetch) {
  const { INMET_COLLECTOR: collector, INMET_DAYS: kv } = env;
  const { slot, roundId = event.instanceId, batch = 1, after, previousId } = event.payload;
  if (!/^inmet-varredura-\d{4}-\d{2}-\d{2}$/.test(roundId) || !Number.isInteger(batch)
      || batch < 1 || batch > maximumBatches || (after !== undefined && !Number.isFinite(after))) {
    throw new Error("Parâmetros inválidos da rodada do espelho.");
  }
  const delay = (after ?? 0) - Date.now();
  if (delay > 0) await step.sleep("aguardar índice anterior", delay);
  const key = mirrorSweepKey(roundId);
  const previous = await step.do("recuperar progresso da rodada", async () => {
    const checkpoint = await kv.get(key, "json");
    if (checkpoint || batch === 1) return checkpoint;
    // A running round from the preceding version has its first result in Workflows.
    const parentStage = batch === 2 ? roundId : roundId + "-lote-" + (batch - 1);
    const prior = await collector.get(previousId ?? parentStage);
    const status = await prior.status();
    if (status.status !== "complete" || !status.output?.queue) {
      throw new Error("O lote anterior da rodada ainda não publicou o índice.");
    }
    return status.output.roundProgress ?? mergeResult(null, status.output, roundId, batch - 1, slot);
  });
  let output;
  let catalogError;
  try {
    output = await collectMirror({ slot }, kv, step, fetcher);
  } catch (error) {
    if (!/em pausa por HTTP (401|403|429)|Catálogo da Agência Sertão retornou HTTP (401|403|429)/.test(error.message)) throw error;
    catalogError = error.message;
    output = { paused: true, errors: [] };
  }
  const clock = await step.do("conferir prazo da origem", async () => ({
    now: Date.now(), pause: await kv.get(mirrorPauseKey, "json"),
  }));
  const run = mergeResult(previous, output, roundId, batch, slot);
  const more = output.paused || output.queue.pendingAtStart > output.attempted.length;
  const pauseUntil = clock.pause?.until > clock.now ? clock.pause.until : null;
  if (more && batch < maximumBatches) {
    const index = batch + 1;
    run.next = { id: roundId + "-lote-" + index,
      params: { mode: "mirror-sweep", slot, roundId, batch: index, previousId: event.instanceId,
        after: clock.now + propagationDelay } };
  }
  run.status = run.next ? pauseUntil ? "waiting_origin" : "in_progress"
    : more || run.errors.length || run.queue?.deferred ? "partial" : "indexed";
  if (pauseUntil) run.resumeAt = new Date(pauseUntil).toISOString();
  if (catalogError) run.catalogError = catalogError;
  await step.do("publicar progresso da rodada", () => kv.put(key, JSON.stringify(run), storageOptions));
  let handoffError;
  if (run.next && !pauseUntil) {
    handoffError = await step.do("entregar lote seguinte", async () => {
      try {
        const { errors } = await collector.createBatch({ instances: [run.next] });
        const problem = errors.find(error => error.code !== 10405);
        if (problem) throw new Error("Falha ao encadear lote do espelho: " + problem.code);
      } catch (error) {
        if (!isSubrequestLimit(error.message)) throw error;
        // The hourly scheduler can dispatch the saved continuation with a fresh budget.
        return error.message;
      }
    });
  }
  return { ...output, roundId, status: run.status, batches: run.batches, stationsVisited: run.stationsVisited,
    filesRead: run.filesRead, errorsInRound: run.errors, nextId: run.next?.id, resumeAt: run.resumeAt,
    roundProgress: run, ...(handoffError && { handoffError }) };
}
