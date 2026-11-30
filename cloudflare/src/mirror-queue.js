import { fields } from "./fields.js";
import { bdmepKey, checkPackedDay, compressedStations, packedKey, readPackedStation } from "./packed.js";

const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
const coverageBatch = 10;

export function isSubrequestLimit(error) {
  return typeof error === "string" && error.startsWith("Too many subrequests by single Worker invocation");
}

async function coveredByOfficial(kv, step, day, codes) {
  if (!codes.length) return new Set();
  let loads;
  const load = () => loads ??= Promise.all([packedKey(day), bdmepKey(day)].map(async key => {
    try {
      const buffer = await kv.get(key, "arrayBuffer");
      if (buffer) checkPackedDay(buffer, day);
      return buffer;
    } catch (error) {
      console.warn("Lote oficial indisponível para planejar o espelho", key, error.message);
      return null;
    }
  }));
  const candidates = await step.do("localizar cobertura oficial em " + day, async () => {
    const indexed = new Set();
    for (const buffer of await load()) {
      if (buffer) for (const [code] of compressedStations(buffer, day)) indexed.add(code);
    }
    return codes.filter(code => indexed.has(code));
  });
  const complete = new Set();
  for (let offset = 0; offset < candidates.length; offset += coverageBatch) {
    const group = candidates.slice(offset, offset + coverageBatch);
    const covered = await step.do("conferir cobertura oficial em " + day + " grupo " + offset, async () => {
      const [direct, bdmep] = await load();
      const found = [];
      for (const code of group) {
        try {
          const primary = direct && await readPackedStation(direct, day, code);
          const hours = primary?.size ? primary : bdmep && await readPackedStation(bdmep, day, code);
          if (hours?.size === 24 && [...hours.values()].every(row => row.every(value => value !== null))) {
            found.push(code);
          }
        } catch (error) {
          console.warn("Falha ao ler cobertura oficial", day, code, error.message);
        }
      }
      return found;
    });
    for (const code of covered) complete.add(code);
  }
  return complete;
}

export async function planStationFiles(snapshot, tasks, cursor, day, now, budget, kv, step) {
  const recent = new Set(snapshot.recent);
  let start = snapshot.codes.findIndex(code => code > cursor);
  if (start < 0) start = 0;
  const ordered = [...snapshot.codes.slice(start), ...snapshot.codes.slice(0, start)];
  // An older version persisted the platform error before the request reached the origin.
  const unsent = new Set(ordered.filter(code => isSubrequestLimit(tasks[code]?.error)));
  ordered.sort((left, right) => Number(unsent.has(right)) - Number(unsent.has(left))
    || (tasks[left]?.attemptedAt ?? 0) - (tasks[right]?.attemptedAt ?? 0)
    || Number(recent.has(right)) - Number(recent.has(left)));

  const settled = ordered.filter(code => tasks[code]?.day === day);
  const settledSet = new Set(settled);
  const eligible = ordered.filter(code => {
    if (settledSet.has(code)) return false;
    return unsent.has(code) || (tasks[code]?.retryAt ?? 0) <= now;
  });
  const official = await coveredByOfficial(kv, step, day, eligible);
  const pending = eligible.filter(code => !official.has(code));
  return { codes: pending.slice(0, budget), settled: settled.length, officialCovered: official.size, pending: pending.length,
    deferred: ordered.length - settled.length - eligible.length };
}

export function recordStationAttempt(previous, file, day, now) {
  if (file.error) {
    const delay = [403, 404].includes(file.status) ? dayMs : 5 * hourMs;
    return { ...previous, attemptedAt: now, retryAt: now + delay, error: file.error.slice(0, 180) };
  }
  const rows = file.days.find(([date]) => date === day)?.[1] ?? [];
  const hoursByField = fields.map((_, index) => rows.filter(row => row[index + 2] !== null).length);
  return { attemptedAt: now, day, hours: rows.length, hoursByField };
}
