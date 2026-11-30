import assert from "node:assert/strict";
import test from "node:test";
import { packPartition } from "../src/collect.js";
import { fields } from "../src/fields.js";
import { bdmepKey, packedKey } from "../src/packed.js";
import { handleRequest } from "../src/http.js";
import { collectMirror } from "../src/mirror.js";
import { collectMirrorSweep, mirrorSweepKey } from "../src/mirror-sweep.js";

const today = "2026-11-27";
const yesterday = "2026-11-26";
const params = { slot: today + "T13" };
const limitError = "Too many subrequests by single Worker invocation. To configure this limit, refer to the docs.";
const step = { do: (_name, ...args) => args.at(-1)(), sleep: async () => {} };

function setup() {
  const data = new Map();
  const kv = {
    get: async (key, type) => !data.has(key) ? null : type === "json" ? JSON.parse(data.get(key)) : data.get(key),
    put: async (key, value) => data.set(key, value),
  };
  const read = (station, day) => handleRequest(new Request(
    `https://inmet.test/v1/observations?station=${station}&date=${day}&fields=all`
  ), { INMET_DAYS: kv });
  return { kv, read };
}

function catalog(tag = '"catalogue"') {
  const stations = ["A807", "A843", "B806", "F501", "S721"].map(code => ({
    code, entity: code === "S721" ? "PARCEIRO" : "INMET", type: "automaticas",
    csv_url: "csv/automaticas/" + code + ".csv", updated_at: today + "T12:00",
    current: { temperature: 16.4, wind: 0, humidity: 82 }, periods: { "7d": { observations: 100 } },
  }));
  return Response.json({
    schema: "agencia-sertao/estacoes-inmet@1", generated_at: today + "T12:41:00Z",
    count: stations.length, stations,
  }, { headers: { ETag: tag } });
}

function stationFile(code, focusHours = [23]) {
  const columns = fields.map(field => field.source);
  const values = columns.map(name => ({ TEM_INS: "16,40", VEN_VEL: "0", VEN_RAJ: "8,70" })[name] ?? "null");
  return new Response([
    "Codigo Estacao: " + code,
    ["Data Medicao", "Hora Medicao", ...columns].join(";"),
    ...focusHours.map(hour => [yesterday, String(hour).padStart(2, "0") + "00", ...values].join(";")),
    [today, "1200", ...values].join(";"),
    [today, "1300", ...columns.map(() => "null")].join(";"),
  ].join("\n"));
}

test("indexa o país pelo catálogo e completa a série horária pelo CSV da mesma estação", async () => {
  const { kv, read } = setup();
  const result = await collectMirror({ ...params, sample: ["A807"] }, kv, step, async url => {
    const file = new URL(url).searchParams.get("path");
    return file === "catalogo.json" ? catalog() : stationFile("A807");
  });
  assert.equal(result.catalogStations, 4);
  assert.equal(result.stationFiles, 1);
  const yesterdayResponse = await read("A807", yesterday);
  assert.equal(yesterdayResponse.headers.get("X-INMET-Source"), "agencia-sertao");
  assert.equal((await yesterdayResponse.json())[23].wind_gust_m_s, "8.70");
  const todayRows = await (await read("A807", today)).json();
  assert.equal(todayRows[12].temperature_c, "16.40");
  assert.equal(todayRows[12].wind_speed_m_s, "0");
  assert.equal(todayRows[13].recorded, false);
  assert.equal((await (await read("A843", today)).json())[12].temperature_c, "16.4");
  assert.equal((await read("S721", today)).status, 404);
});

test("atualiza o catálogo antigo e indexa B e F mantendo o cursor da rotação", async () => {
  const { kv, read } = setup();
  const key = "collect/mirror/v1/progress";
  await kv.put(key, JSON.stringify({ catalogVersion: 2, codes: ["A807", "A843"], cursor: "A807", etag: '"catalogue"' }));
  const sample = ["B806", "F501"];
  const first = await collectMirror({ ...params, sample }, kv, step, async (url, options) => {
    const file = new URL(url).searchParams.get("path");
    if (file === "catalogo.json") {
      assert.equal(options.headers["If-None-Match"], undefined);
      return catalog();
    }
    return stationFile(file.split("/").at(-1).slice(0, -4));
  });
  assert.equal(first.stationFiles, 2);
  assert.equal((await kv.get(key, "json")).cursor, "A807");
  for (const code of sample) {
    const records = await (await read(code, yesterday)).json();
    assert.equal(records[23].wind_gust_m_s, "8.70");
  }
  const next = await collectMirror({ ...params, sample: ["F501"] }, kv, step, async (url, options) => {
    if (new URL(url).searchParams.get("path") !== "catalogo.json") return stationFile("F501");
    assert.equal(options.headers["If-None-Match"], '"catalogue"');
    return new Response(null, { status: 304 });
  });
  assert.equal(next.catalogStations, 4);
  assert.equal(next.snapshotHours, 0);
});

test("limite do provedor interrompe a rodada e preserva a precisão recebida em CSV", async () => {
  const { kv, read } = setup();
  const first = async url => new URL(url).searchParams.get("path") === "catalogo.json" ? catalog() : stationFile("A807");
  await collectMirror({ ...params, sample: ["A807"] }, kv, step, first);
  let calls = 0;
  const limited = async (url, options) => {
    calls++;
    if (new URL(url).searchParams.get("path") === "catalogo.json") {
      assert.equal(options.headers["If-None-Match"], '"catalogue"');
      return catalog('"new"');
    }
    return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
  };
  const result = await collectMirror(params, kv, step, limited);
  assert.equal(result.status, "partial");
  assert.equal(calls, 2);
  assert.equal((await kv.get("collect/mirror/v1/progress", "json")).cursor, "");
  assert.equal((await (await read("A807", today)).json())[12].temperature_c, "16.40");
  const paused = await collectMirror(params, kv, step, limited);
  assert.equal(paused.paused, true);
  assert.match(paused.errors[0].error, /em pausa por HTTP 429/);
  assert.equal(calls, 2);
});

test("HTTP 403 pausa a origem e a rotação volta pelo próximo arquivo", async t => {
  const { kv, read } = setup();
  const progress = "collect/mirror/v1/progress";
  let now = Date.parse(today + "T13:00:00Z");
  t.mock.method(Date, "now", () => now);
  await collectMirror({ ...params, sample: ["A843"] }, kv, step, async url =>
    new URL(url).searchParams.get("path") === "catalogo.json" ? catalog() : stationFile("A843"));
  const files = [];
  const upstream = async url => {
    const path = new URL(url).searchParams.get("path");
    if (path === "catalogo.json") return new Response(null, { status: 304 });
    const code = path.split("/").at(-1).slice(0, -4);
    files.push(code);
    return code === "A807" ? new Response(null, { status: 403 }) : stationFile(code);
  };
  const refused = await collectMirror(params, kv, step, upstream);
  assert.equal(refused.paused, true);
  assert.deepEqual(refused.errors, [{ station: "A807", error: "HTTP 403" }]);
  assert.deepEqual(files, ["A807"]);
  assert.equal((await kv.get(progress, "json")).cursor, "A807");
  const paused = await collectMirror(params, kv, step, upstream);
  assert.equal(paused.paused, true);
  assert.match(paused.errors[0].error, /em pausa por HTTP 403/);
  assert.deepEqual(files, ["A807"]);
  now += 86_400_001;
  const resumed = await collectMirror({ slot: "2026-11-28T13" }, kv, step, upstream);
  assert.equal(resumed.stationFiles, 3);
  assert.deepEqual(files, ["A807", "A843", "B806", "F501", "A807"]);
  const rows = await (await read("B806", yesterday)).json();
  assert.equal(rows[23].wind_gust_m_s, "8.70");
});

test("acompanha todo o cadastro, dá vez a CSVs sem série recente e aproveita cobertura oficial", async () => {
  const { kv } = setup();
  const active = Array.from({ length: 30 }, (_, index) => "A" + String(index + 1).padStart(3, "0"));
  const quiet = ["B806", "F501", "F502"];
  const registryOnly = "Z999";
  const partner = "S721";
  const codes = [...active, ...quiet, registryOnly, partner];
  const stations = codes.map(code => ({
    code, entity: code === partner ? "PARCEIRO" : "INMET", type: "automaticas",
    csv_url: code === registryOnly ? null : "csv/automaticas/" + code + ".csv",
    periods: { "7d": { observations: active.includes(code) ? 24 : 0 } },
  }));
  const allHours = Array.from({ length: 24 }, (_, index) => index);
  const completeRows = code => allHours.map(hour => [code, hour, ...fields.map(() => "1")]);
  const incomplete = completeRows("A002");
  incomplete[0][2] = null;
  await kv.put(packedKey(yesterday), await packPartition(yesterday, incomplete));
  await kv.put(bdmepKey(yesterday), await packPartition(yesterday,
    [...completeRows("A001"), ...completeRows("A002")]));
  const visited = [];
  const origin = async (url, options) => {
    const file = new URL(url).searchParams.get("path");
    if (file === "catalogo.json") return options.headers["If-None-Match"]
      ? new Response(null, { status: 304 })
      : Response.json({ schema: "agencia-sertao/estacoes-inmet@1", generated_at: today + "T12:41:00Z",
        count: stations.length, stations }, { headers: { ETag: '"ampla"' } });
    const code = file.split("/").at(-1).slice(0, -4);
    visited.push(code);
    if (code === "A002") return new Response(null, { status: 404 });
    return stationFile(code, quiet.includes(code) ? [] : allHours);
  };

  const first = await collectMirror(params, kv, step, origin);
  assert.equal(first.catalogStations, active.length + quiet.length);
  assert.equal(first.queue.officialCovered, 1);
  assert.ok(first.queue.withoutCsv.includes(registryOnly));
  assert.ok(!first.queue.withoutCsv.includes(partner));
  assert.equal(first.queue.csvRecent, active.length);
  assert.equal(first.queue.planned, 32);
  assert.deepEqual(visited, [...active.slice(1), ...quiet]);
  assert.deepEqual(first.errors, [{ station: "A002", error: "HTTP 404" }]);
  const state = await kv.get("collect/mirror/v1/progress", "json");
  assert.equal(state.tasks.A002.retryAt, Date.parse("2026-11-28T13:00:00Z"));
  assert.equal(state.tasks.A003.hours, 24);
  assert.equal(state.tasks.A003.hoursByField[fields.findIndex(field => field.source === "VEN_VEL")], 24);
  assert.equal(state.tasks.A003.hoursByField[fields.findIndex(field => field.source === "PRE_INS")], 0);
  assert.equal(state.tasks.B806.hours, 0);

  visited.length = 0;
  const second = await collectMirror({ slot: today + "T14" }, kv, step, origin);
  assert.equal(second.queue.settled, 31);
  assert.equal(second.queue.deferred, 1);
  assert.equal(second.queue.officialCovered, 1);
  assert.deepEqual(visited, []);
});

test("uma única varredura percorre 645 CSVs em 15 lotes, dentro do limite e sem repetir estações", async () => {
  const { kv } = setup();
  const stations = Array.from({ length: 645 }, (_, index) => {
    const code = "A" + String(index + 1).padStart(3, "0");
    return { code, entity: "INMET", type: "automaticas", csv_url: "csv/automaticas/" + code + ".csv",
      periods: { "7d": { observations: index < 505 ? 24 : 0 } } };
  });
  const visited = new Set();
  let catalogRequests = 0;
  let batchRequests = 0;
  const origin = async (url, options) => {
    batchRequests++;
    const file = new URL(url).searchParams.get("path");
    if (file === "catalogo.json") {
      catalogRequests++;
      return options.headers["If-None-Match"] ? new Response(null, { status: 304 })
        : Response.json({ schema: "agencia-sertao/estacoes-inmet@1", generated_at: today + "T00:00:00Z",
          count: stations.length, stations }, { headers: { ETag: '"nacional"' } });
    }
    const code = file.split("/").at(-1).slice(0, -4);
    assert.ok(!visited.has(code), code + " foi consultada novamente no mesmo dia");
    visited.add(code);
    return stationFile(code);
  };
  const roundId = "inmet-varredura-" + today;
  const pending = [{ id: roundId, params }];
  const results = new Map();
  const collector = {
    async createBatch({ instances: [batch] }) {
      assert.ok(!results.has(batch.id));
      assert.equal(batch.params.slot, params.slot);
      assert.equal(batch.params.roundId, roundId);
      pending.push(batch);
      return { errors: [] };
    },
  };
  const stages = { ...step, sleepUntil: async () => {} };
  const env = { INMET_DAYS: kv, INMET_COLLECTOR: collector };
  while (pending.length) {
    const stage = pending.shift();
    batchRequests = 0;
    results.set(stage.id, await collectMirrorSweep({ instanceId: stage.id, payload: stage.params }, stages, env, origin));
    assert.ok(batchRequests <= 45);
  }
  const result = [...results.values()].at(-1);
  assert.equal(result.status, "indexed");
  assert.equal(result.filesRead, 645);
  assert.equal(result.stationsVisited, 645);
  assert.equal(result.batches, 15);
  assert.deepEqual([...results.values()].map(batch => batch.stationFiles), [...Array(14).fill(44), 29]);
  assert.ok([...results.values()].every(batch => batch.queue.csvAvailable === 645 && !batch.errors.length));
  assert.equal((await kv.get(mirrorSweepKey(roundId), "json")).status, "indexed");
  assert.equal(visited.size, 645);
  assert.equal(catalogRequests, 1);
});

test("a mesma varredura retoma os lotes após o Retry-After", async t => {
  const { kv } = setup();
  let now = Date.parse(today + "T13:00:00Z");
  t.mock.method(Date, "now", () => now);
  let rateLimit = true;
  const visited = [];
  const origin = async url => {
    const file = new URL(url).searchParams.get("path");
    if (file === "catalogo.json") return catalog();
    const code = file.split("/").at(-1).slice(0, -4);
    visited.push(code);
    if (rateLimit) {
      rateLimit = false;
      return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
    }
    return stationFile(code);
  };
  const roundId = "inmet-varredura-" + today;
  const env = { INMET_DAYS: kv, INMET_COLLECTOR: {
    async createBatch() { assert.fail("o lote não deve criar outro durante a pausa"); },
  } };
  const scheduler = { ...step, async sleepUntil(_name, until) { now = Math.max(now, until.getTime()); } };
  const first = await collectMirrorSweep({ instanceId: roundId, payload: params }, scheduler, env, origin);
  assert.equal(first.status, "waiting_origin");
  assert.equal(first.resumeAt, new Date(now + 60_000).toISOString());
  assert.deepEqual(visited, ["A807"]);
  const deferred = await kv.get(mirrorSweepKey(roundId), "json");
  now += 60_001;
  const result = await collectMirrorSweep({ instanceId: deferred.next.id, payload: deferred.next.params },
    scheduler, env, origin);
  assert.equal(result.status, "indexed");
  assert.equal(result.roundId, roundId);
  assert.deepEqual(visited, ["A807", "A807", "A843", "B806", "F501"]);
  assert.equal(result.batches, 2);
  assert.equal(result.filesRead, 4);
  assert.equal(result.errors.length, 0);
});

test("retoma a mesma rodada e prioriza requisições barradas pelo limite do Cloudflare", async () => {
  const { kv } = setup();
  const roundId = "inmet-varredura-" + today;
  const visits = [];
  let atLimit = true;
  const origin = async url => {
    const file = new URL(url).searchParams.get("path");
    if (file === "catalogo.json") return catalog();
    const code = file.split("/").at(-1).slice(0, -4);
    if (atLimit && code !== "A807") throw new Error(limitError);
    visits.push(code);
    return stationFile(code);
  };
  const first = await collectMirror(params, kv, step, origin);
  assert.equal(first.status, "partial");
  assert.equal(first.capacityDeferredStation, "A843");
  assert.deepEqual(first.attempted, ["A807"]);
  assert.deepEqual(first.errors, []);
  const key = "collect/mirror/v1/progress";
  const progress = await kv.get(key, "json");
  assert.equal(progress.tasks.A843, undefined);
  // Recreate the persisted output from the version that counted unsent requests.
  const now = Date.parse(params.slot + ":00:00Z");
  progress.cursor = "A843";
  progress.tasks.A843 = { attemptedAt: now, retryAt: now + 5 * 3_600_000, error: limitError };
  await kv.put(key, JSON.stringify(progress));
  first.attempted.push("A843");
  first.errors.push({ station: "A843", error: limitError });
  const previousId = roundId + "-lote-1";
  atLimit = false;
  const env = { INMET_DAYS: kv, INMET_COLLECTOR: {
    async get(id) {
      assert.equal(id, previousId);
      return { status: async () => ({ status: "complete", output: first }) };
    },
  } };
  const result = await collectMirrorSweep({
    instanceId: roundId + "-lote-2",
    payload: { ...params, roundId, batch: 2, previousId, after: Date.now() - 60_000 },
  }, step, env, origin);
  assert.equal(result.status, "indexed");
  assert.equal(result.filesRead, 4);
  assert.equal(result.stationsVisited, 4);
  assert.deepEqual(result.errorsInRound, []);
  assert.deepEqual(visits, ["A807", "A843", "B806", "F501"]);
});

test("conserva a próxima etapa se o Cloudflare barrar o encaminhamento", async () => {
  const { kv } = setup();
  const roundId = "inmet-varredura-" + today;
  const env = { INMET_DAYS: kv, INMET_COLLECTOR: {
    async createBatch() { throw new Error(limitError); },
  } };
  const result = await collectMirrorSweep({ instanceId: roundId, payload: params }, step, env, async url => {
    const file = new URL(url).searchParams.get("path");
    if (file === "catalogo.json") return catalog();
    if (file.endsWith("/A807.csv")) return stationFile("A807");
    throw new Error(limitError);
  });

  assert.equal(result.filesRead, 1);
  assert.equal(result.handoffError, limitError);
  const checkpoint = await kv.get(mirrorSweepKey(roundId), "json");
  assert.equal(checkpoint.next.id, roundId + "-lote-2");
  assert.equal(checkpoint.status, "in_progress");
});
