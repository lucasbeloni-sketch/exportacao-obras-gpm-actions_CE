const { test } = require("node:test");
const assert = require("node:assert");
const { anoMesVigente, mesAnoVigente, intervaloObras, periodosObras, fmtBR, contarLinhasDados } = require("../src/util");

test("anoMesVigente: junho/2026 em America/Sao_Paulo", () => {
  const now = new Date("2026-06-15T12:00:00Z");
  assert.deepStrictEqual(anoMesVigente("America/Sao_Paulo", now), { ano: 2026, mes: 6 });
});

test("mesAnoVigente: formata mm.aaaa com zero a esquerda", () => {
  assert.strictEqual(mesAnoVigente("America/Sao_Paulo", new Date("2026-01-09T12:00:00Z")), "01.2026");
});

test("intervaloObras: dia normal -> inicial=01, final=D-1 mesmo mes", () => {
  // 22/06/2026 12:00 BRT -> inicial 01/06, final 21/06
  const r = intervaloObras("America/Sao_Paulo", new Date("2026-06-22T15:00:00Z"));
  assert.deepStrictEqual(r.inicial, { ano: 2026, mes: 6, dia: 1 });
  assert.deepStrictEqual(r.final, { ano: 2026, mes: 6, dia: 21 });
});

test("intervaloObras: dia 1 (virada) -> inicial==final==01 (nao invertido)", () => {
  // 01/06/2026 -> inicial 01/06, final 01/06
  const r = intervaloObras("America/Sao_Paulo", new Date("2026-06-01T15:00:00Z"));
  assert.deepStrictEqual(r.inicial, { ano: 2026, mes: 6, dia: 1 });
  assert.deepStrictEqual(r.final, { ano: 2026, mes: 6, dia: 1 });
});

test("intervaloObras: dia 2 -> final=01", () => {
  const r = intervaloObras("America/Sao_Paulo", new Date("2026-06-02T15:00:00Z"));
  assert.deepStrictEqual(r.final, { ano: 2026, mes: 6, dia: 1 });
});

test("fmtBR: dd/mm/aaaa com zero a esquerda", () => {
  assert.strictEqual(fmtBR({ ano: 2026, mes: 6, dia: 1 }), "01/06/2026");
});

test("contarLinhasDados: ignora cabecalho, BOM e linhas vazias", () => {
  assert.strictEqual(contarLinhasDados(Buffer.from("﻿a;b;c\n1;2;3\n4;5;6\n", "utf8")), 2);
  assert.strictEqual(contarLinhasDados(Buffer.from("﻿a;b\n", "utf8")), 0); // so cabecalho
  assert.strictEqual(contarLinhasDados(Buffer.from("a;b\n1;2\n\n\n", "utf8")), 1);
});

test("periodosObras: 11/12/2026 -> novembro 01-30 + dezembro 01-10", () => {
  const r = periodosObras("America/Sao_Paulo", true, new Date("2026-12-11T15:00:00Z"));
  assert.deepStrictEqual(r.map((p) => [p.mesAno, fmtBR(p.inicial), fmtBR(p.final)]),
    [["11.2026", "01/11/2026", "30/11/2026"], ["12.2026", "01/12/2026", "10/12/2026"]]);
});

test("periodosObras: dia 1 -> mes anterior inteiro (fecha o ultimo dia) + vigente 01-01", () => {
  const r = periodosObras("America/Sao_Paulo", true, new Date("2027-01-01T15:00:00Z"));
  assert.deepStrictEqual(r.map((p) => [p.mesAno, fmtBR(p.inicial), fmtBR(p.final)]),
    [["12.2026", "01/12/2026", "31/12/2026"], ["01.2027", "01/01/2027", "01/01/2027"]]);
});

test("periodosObras: fevereiro bissexto e incluirAnterior=false", () => {
  assert.strictEqual(fmtBR(periodosObras("America/Sao_Paulo", true, new Date("2028-03-05T15:00:00Z"))[0].final), "29/02/2028");
  assert.deepStrictEqual(periodosObras("America/Sao_Paulo", false, new Date("2026-12-11T15:00:00Z")).map((p) => p.mesAno), ["12.2026"]);
});
