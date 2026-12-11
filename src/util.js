// Funcoes puras (sem browser/rede) — testaveis isoladamente.

// {ano, mes(1-12), dia} de uma data no timezone alvo.
function partesData(tz, now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return { ano: Number(p.year), mes: Number(p.month), dia: Number(p.day) };
}

// ano/mes (1-12) do mes vigente no timezone alvo.
function anoMesVigente(tz, now = new Date()) {
  const { ano, mes } = partesData(tz, now);
  return { ano, mes };
}

// "mm.aaaa" do mes vigente (vira o nome do arquivo: mm.aaaa.csv).
function mesAnoVigente(tz, now = new Date()) {
  const { ano, mes } = anoMesVigente(tz, now);
  return `${String(mes).padStart(2, "0")}.${ano}`;
}

// Intervalo de Data Servico da Exportacao Dados Obras:
//   inicial = 1o dia do mes vigente.
//   final   = ontem (D-1).
// Regra de virada de mes (decisao do usuario): no dia 1, D-1 cairia no mes
// anterior (intervalo invertido dentro do mes vigente) -> usamos final = dia 1
// (inicial == final, intervalo de 1 dia, nao invertido).
function intervaloObras(tz, now = new Date()) {
  const hoje = partesData(tz, now);
  const inicial = { ano: hoje.ano, mes: hoje.mes, dia: 1 };
  const final = hoje.dia === 1
    ? { ano: hoje.ano, mes: hoje.mes, dia: 1 }      // virada de mes: inicial==final
    : { ano: hoje.ano, mes: hoje.mes, dia: hoje.dia - 1 }; // D-1 (mesmo mes)
  return { inicial, final };
}

// Periodos de cada run (decisao do usuario 11/12/2026): mes ANTERIOR fechado
// (dia 1 ao ultimo dia) + mes VIGENTE (intervaloObras: dia 1 a ontem; no dia 1,
// 01 a 01). O anterior e refeito sempre: fecha o ultimo dia do mes (que o D-1
// nunca pegava) e pega o que muda depois da virada.
// Devolve [{ inicial, final, mesAno }], anterior primeiro.
function periodosObras(tz, incluirAnterior = true, now = new Date()) {
  const hoje = partesData(tz, now);
  const mm = (p) => `${String(p.mes).padStart(2, "0")}.${p.ano}`;
  const out = [];
  if (incluirAnterior) {
    const a = hoje.mes === 1 ? { ano: hoje.ano - 1, mes: 12 } : { ano: hoje.ano, mes: hoje.mes - 1 };
    const ultimo = new Date(Date.UTC(a.ano, a.mes, 0)).getUTCDate();
    out.push({ inicial: { ...a, dia: 1 }, final: { ...a, dia: ultimo }, mesAno: mm(a) });
  }
  const v = intervaloObras(tz, now);
  out.push({ ...v, mesAno: mm(v.inicial) });
  return out;
}

// "dd/mm/aaaa" de uma parte {ano,mes,dia} (so p/ log/diagnostico).
function fmtBR({ ano, mes, dia }) {
  return `${String(dia).padStart(2, "0")}/${String(mes).padStart(2, "0")}/${ano}`;
}

// Conta linhas de DADOS de um CSV (buffer com/sem BOM). Cabecalho nao conta.
function contarLinhasDados(buffer) {
  let txt = Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer);
  if (txt.charCodeAt(0) === 0xfeff) txt = txt.slice(1); // tira BOM
  const linhas = txt.split(/\r?\n/).filter((l) => l.trim() !== "");
  return Math.max(0, linhas.length - 1);
}

module.exports = { partesData, anoMesVigente, mesAnoVigente, intervaloObras, periodosObras, fmtBR, contarLinhasDados };
