import { timingSafeEqual } from "node:crypto";

import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

/**
 * Feed iCalendar (.ics) com os compromissos do Gabriel cadastrados no painel, para o
 * Google Agenda assinar ("Outras agendas > Do URL"). Somente leitura, mao unica
 * (painel -> Google); o Google relê o link sozinho de tempos em tempos.
 *
 * GET /api/integracoes/calendario-gabriel?chave=<CALENDARIO_GABRIEL_TOKEN>
 * Janela: 90 dias para tras e 400 dias para frente.
 */
// O Gabriel tem dois usuarios no painel (ADMIN e ADVOGADO): entram os compromissos dos dois.
const NOME_GABRIEL = "Gabriel Vidal";
const PAINEL = "https://painel-processos-sigma.vercel.app";

function chaveOk(recebida: string): boolean {
  const esperada = process.env.CALENDARIO_GABRIEL_TOKEN ?? "";
  if (esperada.length < 20) return false;
  const a = Buffer.from(recebida);
  const b = Buffer.from(esperada);
  return a.length === b.length && timingSafeEqual(a, b);
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

// Linhas do iCalendar quebradas em pedacos curtos (continuacao comeca com espaco).
function dobrar(linha: string): string {
  const partes: string[] = [];
  let resto = linha;
  while (resto.length > 60) {
    partes.push(resto.slice(0, 60));
    resto = resto.slice(60);
  }
  partes.push(resto);
  return partes.join("\r\n ");
}

const utc = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const dataSo = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");

export async function GET(req: Request) {
  const chave = new URL(req.url).searchParams.get("chave") ?? "";
  if (!chaveOk(chave)) return new Response("Nao autorizado", { status: 401 });

  const agora = Date.now();
  const compromissos = await prisma.compromisso.findMany({
    where: {
      advogado: { nome: { startsWith: NOME_GABRIEL } },
      dataInicio: { gte: new Date(agora - 90 * 864e5), lte: new Date(agora + 400 * 864e5) },
    },
    orderBy: { dataInicio: "asc" },
    include: {
      processoTce: { select: { numero: true } },
      processo: { select: { numero: true } },
    },
  });

  const linhas = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Painel de Processos//Agenda Gabriel//PT",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:Painel – Gabriel",
    "X-WR-TIMEZONE:America/Recife",
    "REFRESH-INTERVAL;VALUE=DURATION:PT4H",
    "X-PUBLISHED-TTL:PT4H",
  ];
  const carimbo = utc(new Date());
  for (const c of compromissos) {
    const titulo = `${c.cumprido ? "✓ " : ""}${c.titulo}`;
    const desc = [
      c.descricao ?? "",
      c.processoTce ? `Processo TCE: ${c.processoTce.numero}` : "",
      c.processo ? `Processo judicial: ${c.processo.numero}` : "",
      `Painel: ${PAINEL}/app`,
    ].filter(Boolean).join("\n");
    linhas.push("BEGIN:VEVENT", `UID:${c.id}@painel-processos`, `DTSTAMP:${carimbo}`, `LAST-MODIFIED:${utc(c.updatedAt)}`);
    if (c.diaInteiro) {
      const fim = new Date(c.dataInicio.getTime() + 864e5);
      linhas.push(`DTSTART;VALUE=DATE:${dataSo(c.dataInicio)}`, `DTEND;VALUE=DATE:${dataSo(fim)}`);
    } else {
      const fim = c.dataFim && c.dataFim > c.dataInicio ? c.dataFim : new Date(c.dataInicio.getTime() + 3600e3);
      linhas.push(`DTSTART:${utc(c.dataInicio)}`, `DTEND:${utc(fim)}`);
    }
    linhas.push(dobrar(`SUMMARY:${esc(titulo)}`), dobrar(`DESCRIPTION:${esc(desc)}`));
    if (c.local) linhas.push(dobrar(`LOCATION:${esc(c.local)}`));
    linhas.push("TRANSP:TRANSPARENT", "END:VEVENT");
  }
  linhas.push("END:VCALENDAR");

  return new Response(linhas.join("\r\n") + "\r\n", {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": 'inline; filename="painel-gabriel.ics"',
      "Cache-Control": "no-store",
    },
  });
}
