import assert from "node:assert/strict";
import test from "node:test";
import { packPartition } from "../src/collect.js";
import { fields } from "../src/fields.js";
import { bdmepKey, packedKey } from "../src/packed.js";
import { handleRequest } from "../src/http.js";
import { collectMirror } from "../src/mirror.js";

const today = "2026-11-27";
const yesterday = "2026-11-26";
const params = { slot: today + "T13" };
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
  await assert.rejects(collectMirror(params, kv, step, limited), /em pausa por HTTP 429/);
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
  await assert.rejects(collectMirror(params, kv, step, upstream), /HTTP 403/);
  assert.deepEqual(files, ["A807"]);
  assert.equal((await kv.get(progress, "json")).cursor, "A807");
  await assert.rejects(collectMirror(params, kv, step, upstream), /em pausa por HTTP 403/);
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

test("a varredura diária percorre 645 CSVs em nove lotes horários sem repetir estações", async () => {
  const { kv } = setup();
  const stations = Array.from({ length: 645 }, (_, index) => {
    const code = "A" + String(index + 1).padStart(3, "0");
    return { code, entity: "INMET", type: "automaticas", csv_url: "csv/automaticas/" + code + ".csv",
      periods: { "7d": { observations: index < 505 ? 24 : 0 } } };
  });
  const visited = new Set();
  let catalogRequests = 0;
  const origin = async (url, options) => {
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
  for (let hour = 0; hour < 9; hour++) {
    const result = await collectMirror({ slot: today + "T" + String(hour).padStart(2, "0") }, kv, step, origin);
    assert.equal(result.stationFiles, hour < 8 ? 72 : 69);
    assert.equal(result.queue.csvAvailable, 645);
    assert.equal(result.errors.length, 0);
  }
  assert.equal(visited.size, 645);
  assert.equal(catalogRequests, 2);
  const done = await collectMirror({ slot: today + "T09" }, kv, step, origin);
  assert.equal(done.queue.settled, 645);
  assert.equal(done.stationFiles, 0);
  assert.equal(catalogRequests, 2);
});
