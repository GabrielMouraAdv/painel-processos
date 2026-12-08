/**
 * Importa a agenda do Legal One (Compromissos e tarefas) para a tabela Compromisso
 * do painel, para a faixa "Semana" do Inicio mostrar o que cada advogado tem.
 *
 * Nao ha API do Legal One: a leitura e feita pelo navegador do Claude (Gabriel loga),
 * que gera um JSON com os itens da semana. Este script grava esse JSON.
 *
 * Entrada (JSON, lista de itens):
 *   [{ "sigla": "GM", "dia": "2026-10-23", "hora": "14:00", "titulo": "Defesa Previa - 24100673-9RO001 - Ipojuca - PF! 23/10" }]
 *   - sigla: agenda exibida no Legal One (GM, HC, HA...)
 *   - dia: dia em que o item esta na agenda (aaaa-mm-dd)
 *   - hora: opcional ("HH:MM"); ausente = dia inteiro
 *   - titulo: texto do item
 *
 * Regras:
 *   - O prazo escrito no titulo ("PF 23/10", "Pf! 23/10", "Fatal Real: 23/10") manda: o compromisso
 *     fica nesse dia (ano do item; se o prazo ja passou ha mais de 300 dias, ano seguinte).
 *   - Numero TCE (12345678-9, com sufixo RO001 etc.) ou CNJ no titulo vincula processoTceId/processoId
 *     quando o processo existe no painel.
 *   - Nao duplica: mesmo titulo + mesmo dia + mesmo advogado ja gravado = pula.
 *   - Sem --gravar so simula.
 *
 * Uso (PowerShell, na pasta do repo):
 *   npx.cmd tsx scripts/importar-agenda-legalone.ts --arquivo "C:\caminho\agenda.json"
 *   npx.cmd tsx scripts/importar-agenda-legalone.ts --arquivo "C:\caminho\agenda.json" --gravar
 *   --sigla HA           agenda de um advogado so, itens sem a sigla na frente (Porto e Rodrigues)
 *   --desde aaaa-mm-dd   ignora compromissos anteriores a esse dia
 *   --espelhar aaaa-mm-dd aaaa-mm-dd <copia.json>
 *                        a leitura cobre esses dias da agenda (dia em que o item esta lancado):
 *                        os itens ja importados das mesmas siglas, lancados nesse intervalo, que
 *                        nao vieram nesta leitura (remarcados, renomeados ou apagados no Legal One)
 *                        sao removidos do painel; a copia deles vai para <copia.json>.
 */
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";

import { importarAgendaLegalOne, normalizar, type ItemAgenda, type ItemBruto } from "../lib/agenda-legalone";

const prisma = new PrismaClient();

async function main() {
  const args = process.argv.slice(2);
  const gravar = args.includes("--gravar");
  const iArq = args.indexOf("--arquivo");
  const arquivo = iArq >= 0 ? args[iArq + 1] : null;
  if (!arquivo || !fs.existsSync(arquivo)) {
    console.error("Informe --arquivo <caminho do JSON>");
    process.exit(1);
  }
  const iDesde = args.indexOf("--desde");
  const desde = iDesde >= 0 ? args[iDesde + 1] : null; // "aaaa-mm-dd": ignora itens anteriores
  const brutos: (ItemAgenda | ItemBruto)[] = JSON.parse(fs.readFileSync(arquivo, "utf-8"));
  const iSigla = args.indexOf("--sigla");
  const siglaPadrao = iSigla >= 0 ? args[iSigla + 1] : null;
  const iEsp = args.indexOf("--espelhar");
  const espelho = iEsp >= 0 ? { ini: args[iEsp + 1], fim: args[iEsp + 2], copia: args[iEsp + 3] } : null;
  if (espelho && !(/^\d{4}-\d{2}-\d{2}$/.test(espelho.ini) && /^\d{4}-\d{2}-\d{2}$/.test(espelho.fim) && espelho.copia)) {
    throw new Error("Uso: --espelhar aaaa-mm-dd aaaa-mm-dd <copia.json>");
  }
  const itens = brutos.map((x) => normalizar(x, siglaPadrao)).filter((x): x is ItemAgenda => !!x);
  const r = await importarAgendaLegalOne(prisma, { itens, gravar, desde, espelho });
  console.log(`${brutos.length} itens no arquivo, ${r.considerados} considerados${desde ? ` (desde ${desde})` : ""}${siglaPadrao ? ` · agenda ${siglaPadrao}` : ""}. Modo: ${gravar ? "GRAVAR" : "simulacao"}`);
  for (const l of r.linhas) console.log(l);
  if (espelho) {
    if (gravar && r.removidos.length) fs.writeFileSync(espelho.copia, JSON.stringify(r.removidos, null, 1), "utf-8");
    console.log(`${gravar ? "Removidos" : "A remover"}: ${r.removidos.length}${gravar && r.removidos.length ? ` (copia em ${espelho.copia})` : ""}`);
  }
  console.log(`\n${gravar ? "Gravados" : "A gravar"}: ${r.criados} · ja existiam: ${r.pulados} · sem usuario: ${r.semUsuario} · vinculados TCE: ${r.vinculadosTce} · judiciais: ${r.vinculadosJud}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
