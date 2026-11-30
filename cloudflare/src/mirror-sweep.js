const batchLimit = 30;
const checksPerBatch = 30;
const terminal = new Set(["complete", "errored", "terminated"]);
const originPauseKey = "collect/http/v1/pause/agenciasertao.com";

async function waitForBatch(id, collector, step) {
  for (let check = 1; check <= checksPerBatch; check++) {
    const state = await step.do("conferir " + id + " tentativa " + check, async () => {
      const batch = await collector.get(id);
      return batch.status();
    });
    if (terminal.has(state.status)) return state;
    await step.sleep("aguardar " + id + " tentativa " + check, check <= 3 ? "2 seconds" : "2 minutes");
  }
  throw new Error("O lote do espelho permanece em execução: " + id);
}

export async function collectMirrorSweep(event, step, env) {
  const { INMET_COLLECTOR: collector, INMET_DAYS: kv } = env;
  const { slot } = event.payload;
  const visited = new Set();
  const indexed = new Set();
  const failed = new Map();
  let coverage;
  for (let batch = 1; batch <= batchLimit; batch++) {
    const pause = await step.do("conferir pausa da origem " + batch, async () => {
      const state = await kv.get(originPauseKey, "json");
      return state?.until > Date.now() ? state : null;
    });
    if (pause) {
      await step.sleepUntil("aguardar pausa da origem " + batch, new Date(pause.until));
    }
    const id = event.instanceId + "-lote-" + batch;
    await step.do("agendar " + id, async () => {
      const { errors } = await collector.createBatch({ instances: [
        { id, params: { mode: "mirror", slot } },
      ] });
      const error = errors.find(entry => entry.code !== 10405);
      if (error) throw new Error("Falha ao agendar lote do espelho: " + error.code);
    });
    const state = await waitForBatch(id, collector, step);
    const output = state.output;
    if (state.status === "complete" && !output?.queue) throw new Error("Lote sem resultado de coleta: " + id);
    if (output?.queue) {
      coverage = output.queue;
      for (const code of output.attempted) visited.add(code);
      for (const code of output.successful) {
        indexed.add(code);
        failed.delete(code);
      }
      for (const item of output.errors) failed.set(item.station, item.error);
      if (!output.paused && output.queue.pendingAtStart <= output.attempted.length) {
        return { status: failed.size || coverage.deferred ? "partial" : "indexed", slot,
          batches: batch, stationsVisited: visited.size, filesRead: indexed.size,
          networkStations: coverage.totalStations, csvAvailable: coverage.csvAvailable,
          checkedBeforeLastBatch: coverage.settled, officialCovered: coverage.officialCovered,
          withoutCsv: coverage.withoutCsv, deferred: coverage.deferred,
          errors: [...failed].map(([station, error]) => ({ station, error })) };
      }
    }
    if (state.status !== "complete") {
      const sourcePaused = await step.do("verificar origem após falha " + batch, async () => {
        const source = await kv.get(originPauseKey, "json");
        return source?.until > Date.now();
      });
      const message = state.error?.message ?? state.status;
      if (!sourcePaused && !/em pausa por HTTP (401|403|429)|Catálogo da Agência Sertão retornou HTTP (401|403|429)/.test(message)) {
        throw new Error("Lote " + id + ": " + message);
      }
    }
    // A new instance can read KV from another location. Let the published index
    // and station checkpoint become visible before starting the next one.
    await step.sleep("propagar índice do lote " + batch, "90 seconds");
  }
  throw new Error("A varredura ficou com pendências após " + batchLimit + " lotes.");
}
