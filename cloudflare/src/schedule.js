import { previousUtcDay } from "./index.js";
import { mirrorPauseKey, mirrorSweepKey } from "./mirror-sweep.js";
import { bdmepPrefix, packedPrefix, stagedBdmepKey } from "./packed.js";

export const mailboxState = "bdmep/v1/pending";
export const resumableBdmepSteps = {
  confirmar_pedido: "confirmar o pedido no BDMEP",
  baixar_arquivo: "receber arquivo oficial no KV",
};
const recoveryWindowDays = 30;
const millisecondsPerDay = 86_400_000;
const millisecondsPerHour = 3_600_000;
const collectionInterval = 5 * millisecondsPerHour;
const firstCollection = Date.UTC(2026, 10, 25, 13);
const previousDayRelease = 8 * millisecondsPerHour;

function collectionSlot(scheduledTime) {
  // The Cron trigger runs on the hour. Use the same slot for nearby timestamps.
  const slotTime = Math.round(scheduledTime / millisecondsPerHour) * millisecondsPerHour;
  if (slotTime < firstCollection || (slotTime - firstCollection) % collectionInterval !== 0) {
    return null;
  }
  return new Date(slotTime).toISOString().slice(0, 13);
}

export async function scheduleCollection(scheduledTime, kv, collector) {
  const slot = collectionSlot(scheduledTime);
  if (!slot) return null;
  const slotTime = Date.parse(slot + ":00:00Z");
  const pending = await kv.get(mailboxState, "json");
  if (pending) {
    if (pending.id && Object.values(resumableBdmepSteps).includes(pending.resumeFrom)
        && pending.restartedSlot !== slot && pending.expires > Date.now() / 1000 + 60) {
      const instance = await collector.get(pending.id);
      if ((await instance.status()).status === "errored") {
        await kv.put(mailboxState, JSON.stringify({ ...pending, restartedSlot: slot }), { expiration: pending.expires });
        await instance.restart({ from: { name: pending.resumeFrom } });
        return { slot, day: pending.day, id: pending.id, status: "resumed" };
      }
    }
    return { slot, status: "awaiting_portal" };
  }
  const today = slot.slice(0, 10);
  const eligibleTime = slotTime - previousDayRelease;
  const days = Array.from({ length: recoveryWindowDays }, (_, offset) =>
    previousUtcDay(eligibleTime - offset * millisecondsPerDay)
  );
  const published = await publishedDays(kv, [today, ...days]);

  const [latest, previous, ...older] = days;
  const candidates = [latest];
  if (slotTime % millisecondsPerDay >= previousDayRelease) candidates.push(today);
  candidates.push(previous, ...older.reverse());
  const day = candidates.find(date => date === today ? !published.has(date) : published.get(date) !== true);
  if (!day) return { slot, status: "up_to_date" };

  const provisional = day === today;
  const staged = await kv.getWithMetadata(stagedBdmepKey(day), "stream");
  const indexOnly = !!staged.value && (provisional || !staged.metadata?.provisional);
  await staged.value?.cancel();
  // The ID belongs to the slot, even if another invocation sees a different pending day.
  const id = "bdmep-janela-" + slot;
  const { created, errors } = await collector.createBatch({
    instances: [{ id, params: { day, provisional, indexOnly, slot } }],
  });
  const failure = errors.find(error => error.code !== 10405);
  if (failure) throw new Error("Falha ao agendar BDMEP: " + failure.code);
  return { slot, day, provisional, indexOnly, id, status: created.length ? "scheduled" : "already_scheduled" };
}

export async function publishedDays(kv, days) {
  const months = new Set(days.map(day => day.slice(0, 7)));
  const published = new Map();
  const prefixes = [...months].flatMap(month => [packedPrefix + month + "-", bdmepPrefix + month + "-"]);
  await Promise.all(prefixes.map(async prefix => {
    let cursor;
    do {
      const page = await kv.list({ prefix, cursor });
      for (const { name, metadata } of page.keys) {
        if (!name.endsWith(".bin")) continue;
        const day = name.slice(-14, -4);
        const closed = prefix.startsWith(packedPrefix) || !metadata?.provisional;
        published.set(day, published.get(day) === true || closed);
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }));
  return published;
}

export async function scheduleDirectCollection(scheduledTime, kv, collector) {
  const slot = collectionSlot(scheduledTime);
  if (!slot) return null;
  const time = Date.parse(slot + ":00:00Z");
  const sequence = (time - firstCollection) / collectionInterval;
  if (sequence % 5 !== 0) return null;
  const days = Array.from({ length: recoveryWindowDays }, (_, offset) =>
    previousUtcDay(time - previousDayRelease - offset * millisecondsPerDay)
  );
  const published = await publishedDays(kv, days);
  const [recent, ...earlier] = days;
  const round = sequence / 5;
  const missing = earlier.filter(day => published.get(day) !== true);
  const older = missing.length ? missing[Math.floor(round / 2) % missing.length] : undefined;
  const latest = published.get(recent) === true ? undefined : recent;
  const day = (round % 2 ? older ?? latest : latest ?? older);
  if (!day) return { slot, status: "up_to_date" };
  return dispatchCollection(collector, "inmet-http-" + slot, { mode: "direct", day, slot });
}

const mirrorDispatchKey = "collect/mirror/v1/dispatch";

export async function scheduleMirrorCollection(scheduledTime, kv, collector) {
  const time = Math.round(scheduledTime / millisecondsPerHour) * millisecondsPerHour;
  if (time < firstCollection) return null;
  const slot = new Date(time).toISOString().slice(0, 13);
  const day = slot.slice(0, 10);
  const id = "inmet-varredura-" + day;
  const mode = "mirror-sweep";
  const [pause, previous] = await Promise.all([kv.get(mirrorPauseKey, "json"), kv.get(mirrorDispatchKey, "json")]);
  const active = previous?.id ? await kv.get(mirrorSweepKey(previous.id), "json") : null;
  if (active?.next) {
    if (previous.day !== day) {
      await kv.put(mirrorDispatchKey, JSON.stringify({ id: previous.id, day }), { expirationTtl: 2 * 86400 });
    }
    if (pause?.until > Date.now()) {
      return { mode, slot, id: previous.id, status: "waiting_origin", httpStatus: pause.status,
        resumeAt: new Date(pause.until).toISOString() };
    }
    const result = await dispatchCollection(collector, active.next.id, active.next.params);
    if (result.status === "already_scheduled") {
      const instance = await collector.get(active.next.id);
      const { status, error } = await instance.status();
      return { ...result, status, ...(error && { error: error.message }) };
    }
    return result;
  }
  if (previous?.id === id) return { mode, slot, id, status: "already_scheduled" };
  if (previous?.id && !active) {
    const instance = await collector.get(previous.id);
    const { status } = await instance.status();
    if (!["complete", "errored", "terminated", "unknown"].includes(status)) {
      if (previous.day !== day) {
        await kv.put(mirrorDispatchKey, JSON.stringify({ id: previous.id, day }), { expirationTtl: 2 * 86400 });
      }
      return { mode, slot, id: previous.id, status };
    }
  }
  if (pause?.until > Date.now()) {
    return { mode, slot, status: "waiting_origin", httpStatus: pause.status, resumeAt: new Date(pause.until).toISOString() };
  }
  const result = await dispatchCollection(collector, id, { mode, slot });
  await kv.put(mirrorDispatchKey, JSON.stringify({ id, day }), { expirationTtl: 2 * 86400 });
  return result;
}

export async function scheduleWis2Check(scheduledTime, collector) {
  const slot = collectionSlot(scheduledTime);
  if (!slot) return null;
  return dispatchCollection(collector, "inmet-checagem-" + slot, { mode: "wis2-check", slot });
}

async function dispatchCollection(collector, id, params) {
  const { created, errors } = await collector.createBatch({
    instances: [{ id, params }],
  });
  const failure = errors.find(error => error.code !== 10405);
  if (failure) throw new Error("Falha ao agendar coleta HTTP do INMET: " + failure.code);
  return { ...params, id, status: created.length ? "scheduled" : "already_scheduled" };
}

const surveyDispatchKey = "portal/survey/v1/dispatch";
const surveyStateKey = "portal/survey/v1/active";

export async function scheduleStationTables(scheduledTime, kv, collector) {
  const slot = collectionSlot(scheduledTime);
  if (!slot) return null;
  const today = slot.slice(0, 10);
  const [active, dispatch] = await Promise.all([
    kv.get(surveyStateKey, "json"), kv.get(surveyDispatchKey, "json"),
  ]);
  // A dispatch may already be queued while another job occupies the Workflow.
  const knownId = dispatch?.id || active?.id;
  const terminal = active?.id === knownId && ["complete", "partial"].includes(active?.status);
  if (knownId && !terminal) {
    const instance = await collector.get(knownId);
    const { status } = await instance.status();
    if (!["complete", "errored", "terminated"].includes(status)) {
      return { slot, id: knownId, status };
    }
  }
  const id = "tabelas-" + slot;
  const slotIndex = Math.round((Date.parse(slot + ":00:00Z") - firstCollection) / collectionInterval);
  let day = today;
  let previousId;
  // Reserve one in three slots for a previous UTC day with unfinished stations.
  if (slotIndex % 3 === 0) {
    const yesterday = previousUtcDay(Date.parse(slot + ":00:00Z"));
    const previous = await kv.get("portal/survey/v1/days/" + yesterday, "json");
    if (previous?.status === "partial" && previous.id &&
        (previous.pendingStations?.length || previous.authoritative === false)) {
      const packed = await kv.list({ prefix: packedPrefix + yesterday + ".bin", limit: 1 });
      const bulk = await kv.list({ prefix: bdmepPrefix + yesterday + ".bin", limit: 1 });
      if (!packed.keys.length && !bulk.keys.some(entry => !entry.metadata?.provisional)) {
        day = yesterday;
        previousId = previous.id;
      }
    }
  } else if (slotIndex % 3 === 1 && active?.day === today && active.status === "partial"
      && active.pendingStations?.length && active.id !== id) {
    previousId = active.id;
  }
  const params = { mode: "station-tables", day };
  if (previousId) params.previousId = previousId;
  if (active?.resumeAt && Date.parse(active.resumeAt) > Date.now()) params.notBefore = active.resumeAt;
  const { created, errors } = await collector.createBatch({ instances: [{ id, params }] });
  const error = errors.find(entry => entry.code !== 10405);
  if (error) throw new Error("Falha ao agendar tabelas: " + error.code);
  if (dispatch?.id !== id) {
    await kv.put(surveyDispatchKey, JSON.stringify({ id }), { expirationTtl: 2 * 86400 });
  }
  return { slot, id, day, status: created.length ? "scheduled" : "already_scheduled" };
}
