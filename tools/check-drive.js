// Verificacao read-only: lista os CSVs da pasta destino (Exporta_Obras),
// agrupa por nome e aponta duplicatas (ex.: dois "06.2026.csv").
// Uso: GOOGLE_CREDENTIALS=... npm run check
const { google } = require("googleapis");
const { getAuthClient } = require("../lib/google");
const cfg = require("../config.json");

(async () => {
  const auth = await getAuthClient(["https://www.googleapis.com/auth/drive"]);
  const drive = google.drive({ version: "v3", auth });
  const folderId = cfg.destFolderId;
  const folder = await drive.files.get({ fileId: folderId, fields: "id,name,driveId", supportsAllDrives: true });
  const driveId = folder.data.driveId;
  console.log(`Pasta: ${folder.data.name} (${folderId}) | driveId=${driveId}`);

  const list = await drive.files.list({
    q: `'${folderId}' in parents and trashed = false and name contains '.csv'`,
    fields: "files(id,name,modifiedTime,size)",
    pageSize: 200,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
    corpora: "drive",
    driveId,
    orderBy: "name,modifiedTime",
  });
  const files = list.data.files || [];
  console.log(`\nCSVs na pasta: ${files.length}`);
  for (const f of files) {
    console.log(`  - ${f.name} | id=${f.id} | mod=${f.modifiedTime} | ${f.size || "?"} bytes`);
  }

  const porNome = {};
  for (const f of files) (porNome[f.name] ||= []).push(f);
  const dups = Object.entries(porNome).filter(([, arr]) => arr.length > 1);
  if (dups.length) {
    console.log("\n⚠️ DUPLICATAS encontradas:");
    for (const [nome, arr] of dups) console.log(`  "${nome}": ${arr.length} copias -> ids: ${arr.map((x) => x.id).join(", ")}`);
  } else {
    console.log("\n✓ Sem duplicatas (no maximo 1 por nome).");
  }
})();
