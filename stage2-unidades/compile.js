const fs = require("fs");
const path = require("path");
const { google } = require("googleapis");
const { getAuthClient, stampBR, toNumber, withRetry } = require("../lib/google");
const shared = require("../shared-config.json");

// Nota a partir do cod_pep_obra: digitos iniciais (max 9), descartando o
// sufixo de fase e qualquer lixo depois ("7208192_P0" -> "7208192",
// "8605054 _P0" -> "8605054"). Sem digitos no inicio: cai no legado (9 chars).
function extrairNota(cod) {
  const s = String(cod ?? "").trim();
  const m = s.match(/^(\d+)/);
  return m ? m[1].substring(0, 9) : s.substring(0, 9);
}

// Nota so de digitos sem zero a esquerda vira Number (nao depende da
// conversao automatica do USER_ENTERED); senao fica texto.
function notaCell(nota) {
  if (!/^\d+$/.test(nota)) return nota;
  const n = Number(nota);
  return Number.isSafeInteger(n) && String(n) === nota ? n : nota;
}

// Agrupa por (C + Nota) somando D e E. Ordena por Nota||C. Funcao pura.
function compilar(values, filtros) {
  const map = new Map();
  for (const row of values) {
    const [colA, colB, colC, colD, colE] = row;
    if (!filtros.includes(String(colA).trim())) continue;

    const nota = extrairNota(colB);
    // Espacos repetidos viram 1: o SUMIFS das formulas da Carteira_Planejador nao casa
    // texto com espaco duplo (ex.: "INSTALACAO DE POSTE  DE BT E ESTRUTURA" somava 0).
    const cKey = String(colC ?? "").replace(/\s+/g, " ").trim();
    if (!nota || !cKey) continue;

    const key = `${cKey}||${nota}`;
    if (!map.has(key)) map.set(key, { a: colA, b: nota, c: cKey, sumD: 0, sumE: 0 });
    const acc = map.get(key);
    acc.sumD += toNumber(colD);
    acc.sumE += toNumber(colE);
  }
  return Array.from(map.values())
    .sort((r1, r2) => (r1.b + "||" + r1.c).localeCompare(r2.b + "||" + r2.c))
    .map((r) => [r.a, notaCell(r.b), r.c, r.sumD, r.sumE]);
}

async function main() {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
  const client = await getAuthClient(["https://www.googleapis.com/auth/spreadsheets"]);
  const sheets = google.sheets({ version: "v4", auth: client });

  // Le origem (BD_Precificacao) 1x, reusa para todos os alvos.
  const res = await withRetry(
    () => sheets.spreadsheets.values.get({
      spreadsheetId: shared.bdSpreadsheetId,
      range: `${shared.bdSheet}!A${shared.startRow}:E`,
      valueRenderOption: "UNFORMATTED_VALUE",
    }),
    { label: "sheets.values.get(origem)" }
  );
  const values = res.data.values || [];
  if (!values.length) {
    console.log("[stage2] Origem vazia. Nada a fazer.");
    return;
  }

  for (const alvo of cfg.alvos) {
    try {
      const output = compilar(values, alvo.filtros);
      const aba = cfg.abaDestino;

      await withRetry(
        () => sheets.spreadsheets.values.clear({
          spreadsheetId: alvo.destinoSpreadsheetId,
          range: `${aba}!A${shared.startRow}:E`,
        }),
        { label: `clear ${alvo.nome}` }
      );

      if (output.length) {
        await withRetry(
          () => sheets.spreadsheets.values.update({
            spreadsheetId: alvo.destinoSpreadsheetId,
            range: `${aba}!A${shared.startRow}`,
            valueInputOption: "USER_ENTERED",
            requestBody: { values: output },
          }),
          { label: `update ${alvo.nome}` }
        );
      }

      await withRetry(
        () => sheets.spreadsheets.values.update({
          spreadsheetId: alvo.destinoSpreadsheetId,
          range: `${aba}!B1`,
          valueInputOption: "USER_ENTERED",
          requestBody: { values: [[stampBR(shared.timezone)]] },
        }),
        { label: `stamp ${alvo.nome}` }
      );

      console.log(`[stage2] OK ${alvo.nome}: ${output.length} linhas.`);
    } catch (e) {
      console.error(`[stage2] FALHA ${alvo.nome}: ${e.message}`);
      process.exitCode = 1;
    }
  }
}

module.exports = { compilar, extrairNota };

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
