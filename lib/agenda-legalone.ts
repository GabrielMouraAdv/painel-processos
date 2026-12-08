/**
 * Importacao da agenda do Legal One para a tabela Compromisso (regras comuns ao script
 * scripts/importar-agenda-legalone.ts e ao webhook /api/integracoes/agenda-legalone).
 *
 * - O prazo escrito no titulo ("PF 23/10", "Fatal Real: 23/10") manda no dia do compromisso.
 * - Numero TCE ou CNJ no titulo vincula o processo do painel.
 * - Nao duplica: mesmo titulo + mesmo dia + mesmo advogado = pula.
 * - Espelho (opcional): itens ja importados das mesmas siglas, lancados no intervalo lido,
 *   que nao vieram na leitura (remarcados, renomeados ou apagados) sao removidos.
 */
import type { Compromisso, PrismaClient } from "@prisma/client";

export type ItemAgenda = { sigla: string; dia: string; hora?: string | null; titulo: string };

// Formato bruto que a leitura pelo navegador devolve: { date, hora, texto: "SIGLA Titulo HH:MM" }.
export type ItemBruto = { date: string | null; hora?: string | null; texto: string };

// `siglaPadrao` (--sigla HA): agenda de um advogado so, em que os itens nao vem
// com a sigla na frente (ex.: o Legal One do Porto e Rodrigues).
export function normalizar(x: ItemAgenda | ItemBruto, siglaPadrao: string | null): ItemAgenda | null {
  if ("titulo" in x) return x;
  if (!x.date) return null;
  const limpo = x.texto.trim();
  const semHora = (t: string) => t.replace(/\s*(Dia inteiro|\d{1,2}:\d{2})\s*$/i, "").trim();
  if (siglaPadrao) return { sigla: siglaPadrao, dia: x.date, hora: x.hora ?? null, titulo: semHora(limpo) };
  const m = /^([A-Z]{2,3})\s+(.*)$/.exec(limpo);
  if (!m) return null;
  return { sigla: m[1], dia: x.date, hora: x.hora ?? null, titulo: semHora(m[2]) };
}

// Sigla da agenda no Legal One -> nome (parcial) do usuario no painel.
const SIGLAS: Record<string, RegExp> = {
  GM: /gabriel/i,
  HC: /helo[ií]sa/i,
  HA: /henrique/i,
  RR: /ricardo/i,
  FC: /filipe/i,
  PM: /paulo roberto/i,
  JT: /julio tiago/i,
  ML: /mateus/i,
};

const RE_TCE = /\b(\d{2}\d{5,6}-\d(?:[A-Z]{2,3}\d{3})?)\b/;
const RE_CNJ = /\b(\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4})\b/;
// "PF 23/10", "Pf! 23/10", "PF REAL: 23/10", "Fatal Real: 23/10", "PF: 03/11"
const RE_PRAZO = /\b(?:pf|prazo\s*fatal|fatal)(?:\s*real)?\s*[!:.]?\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/i;
// "Audiencia ... 14/12 as 10h", "Sessão de Julgamento ... 06/10 as 09h": a data do ato manda.
// (o numero do processo pode vir antes da data; "dd/mm" so aparece em datas)
const RE_EVENTO = /\b(?:audi[êe]ncia|sess[ãa]o)\b.*?\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/i;

export function tipoDe(titulo: string): string {
  const t = titulo.toLowerCase();
  if (/audi[êe]ncia/.test(t)) return "AUDIENCIA";
  if (/sustenta/.test(t)) return "SUSTENTACAO";
  if (/despacho/.test(t)) return "DESPACHO_PRESENCIAL";
  if (/reuni[ãa]o/.test(t)) return "REUNIAO";
  return "OUTRO";
}

// Dia do compromisso: o prazo escrito no titulo, senao o dia do item.
export function diaDoCompromisso(item: ItemAgenda): { dia: string; doPrazo: boolean } {
  const m = RE_PRAZO.exec(item.titulo) ?? RE_EVENTO.exec(item.titulo);
  if (!m) return { dia: item.dia, doPrazo: false };
  const d = m[1].padStart(2, "0");
  const mes = m[2].padStart(2, "0");
  let ano = m[3] ? (m[3].length === 2 ? `20${m[3]}` : m[3]) : item.dia.slice(0, 4);
  let iso = `${ano}-${mes}-${d}`;
  // Prazo em janeiro lancado em dezembro: ano seguinte.
  const dias = (new Date(`${iso}T12:00:00Z`).getTime() - new Date(`${item.dia}T12:00:00Z`).getTime()) / 86400000;
  if (!m[3] && dias < -300) {
    ano = String(Number(ano) + 1);
    iso = `${ano}-${mes}-${d}`;
  } else if (!m[3] && dias > 300) {
    // Prazo de novembro num item remarcado para janeiro: e o ano anterior (ja vencido).
    ano = String(Number(ano) - 1);
    iso = `${ano}-${mes}-${d}`;
  }
  if (isNaN(new Date(`${iso}T12:00:00Z`).getTime())) return { dia: item.dia, doPrazo: false };
  // Prazo anterior ao dia em que o item foi agendado (item remarcado ou lembrete tardio):
  // vale o dia do item, que e quando o advogado reservou o trabalho.
  if (iso < item.dia) return { dia: item.dia, doPrazo: false };
  return { dia: iso, doPrazo: true };
}

export function dataInicioDe(dia: string, hora: string | null | undefined): { data: Date; diaInteiro: boolean } {
  if (hora && /^\d{1,2}:\d{2}$/.test(hora)) {
    const [h, min] = hora.split(":").map(Number);
    const [a, m, d] = dia.split("-").map(Number);
    // Hora de Recife (UTC-3) gravada em UTC; Date.UTC trata a virada do dia (ex.: 22:30 -> 01:30Z).
    return { data: new Date(Date.UTC(a, m - 1, d, h + 3, min, 0)), diaInteiro: false };
  }
  return { data: new Date(`${dia}T12:00:00Z`), diaInteiro: true };
}

export type ResultadoImportacao = {
  linhas: string[];
  considerados: number;
  criados: number;
  pulados: number;
  semUsuario: number;
  vinculadosTce: number;
  vinculadosJud: number;
  removidos: Compromisso[];
};

export async function importarAgendaLegalOne(
  prisma: PrismaClient,
  opcoes: {
    itens: ItemAgenda[];
    gravar: boolean;
    desde?: string | null;
    espelho?: { ini: string; fim: string } | null;
    origem?: string; // texto na descricao, ex.: "webhook"
  },
): Promise<ResultadoImportacao> {
  const { gravar, espelho } = opcoes;
  const itens = opcoes.itens.filter((x) => !opcoes.desde || diaDoCompromisso(x).dia >= opcoes.desde);
  const linhas: string[] = [];
  const r: ResultadoImportacao = { linhas, considerados: itens.length, criados: 0, pulados: 0, semUsuario: 0, vinculadosTce: 0, vinculadosJud: 0, removidos: [] };

  const escritorio = await prisma.escritorio.findFirst({ select: { id: true } });
  if (!escritorio) throw new Error("Nenhum escritorio cadastrado");
  const usuarios = await prisma.user.findMany({
    where: { escritorioId: escritorio.id },
    orderBy: [{ role: "asc" }, { createdAt: "asc" }],
    select: { id: true, nome: true, role: true },
  });
  const usuarioDaSigla = (sigla: string) => {
    const re = SIGLAS[sigla.toUpperCase()];
    if (!re) return null;
    // Prefere o usuario ADVOGADO; se nao houver, qualquer um com o nome.
    return usuarios.find((u) => re.test(u.nome) && u.role === "ADVOGADO") ?? usuarios.find((u) => re.test(u.nome)) ?? null;
  };

  const vistos = new Set<string>(); // advogadoId|titulo|dia do compromisso
  const hoje = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Recife", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  for (const item of itens) {
    const u = usuarioDaSigla(item.sigla);
    if (!u) {
      r.semUsuario++;
      linhas.push(`  [sem usuario] ${item.sigla} | ${item.titulo}`);
      continue;
    }
    const { dia, doPrazo } = diaDoCompromisso(item);
    const { data, diaInteiro } = dataInicioDe(dia, doPrazo ? null : item.hora);
    const titulo = item.titulo.replace(/\s+/g, " ").trim();

    const numTce = RE_TCE.exec(titulo)?.[1] ?? null;
    const numCnj = RE_CNJ.exec(titulo)?.[1] ?? null;
    const tce = numTce ? await prisma.processoTce.findFirst({ where: { numero: numTce, escritorioId: escritorio.id }, select: { id: true } }) : null;
    const jud = numCnj ? await prisma.processo.findFirst({ where: { numero: numCnj, escritorioId: escritorio.id }, select: { id: true } }) : null;
    if (tce) r.vinculadosTce++;
    if (jud) r.vinculadosJud++;

    vistos.add(`${u.id}|${titulo}|${dia}`);
    const ini = new Date(`${dia}T00:00:00Z`), fim = new Date(`${dia}T23:59:59Z`);
    const existe = await prisma.compromisso.findFirst({
      where: { escritorioId: escritorio.id, advogadoId: u.id, titulo, dataInicio: { gte: ini, lte: fim } },
      select: { id: true },
    });
    if (existe) {
      r.pulados++;
      continue;
    }
    linhas.push(`  + ${dia}${diaInteiro ? "" : ` ${item.hora}`} | ${item.sigla} -> ${u.nome} | ${tipoDe(titulo)} | ${titulo}${tce ? " [TCE vinculado]" : ""}${jud ? " [judicial vinculado]" : ""}${doPrazo ? " (dia do prazo)" : ""}`);
    if (gravar) {
      await prisma.compromisso.create({
        data: {
          titulo,
          descricao: `Importado da agenda do Legal One (${item.sigla.toUpperCase()}) em ${hoje}${opcoes.origem ? ` (${opcoes.origem})` : ""}; item lançado no dia ${item.dia}.`,
          dataInicio: data,
          diaInteiro,
          tipo: tipoDe(titulo),
          categoria: "ESCRITORIO",
          privado: false,
          advogadoId: u.id,
          processoTceId: tce?.id ?? null,
          processoId: jud?.id ?? null,
          escritorioId: escritorio.id,
        },
      });
    }
    r.criados++;
  }

  if (espelho) {
    // Itens importados antes, das siglas desta leitura, lancados no intervalo lido, que sumiram.
    const siglas = Array.from(new Set(itens.map((i) => i.sigla.toUpperCase())));
    const antigos = siglas.length
      ? await prisma.compromisso.findMany({
          where: { escritorioId: escritorio.id, OR: siglas.map((sg) => ({ descricao: { startsWith: `Importado da agenda do Legal One (${sg})` } })) },
        })
      : [];
    r.removidos = antigos.filter((c) => {
      const lancado = /lançado no dia (\d{4}-\d{2}-\d{2})/.exec(c.descricao ?? "")?.[1];
      if (!lancado || lancado < espelho.ini || lancado > espelho.fim) return false;
      const diaC = c.diaInteiro
        ? c.dataInicio.toISOString().slice(0, 10)
        : new Date(c.dataInicio.getTime() - 3 * 3600e3).toISOString().slice(0, 10);
      return !vistos.has(`${c.advogadoId}|${c.titulo}|${diaC}`);
    });
    for (const c of r.removidos) linhas.push(`  - remover (nao esta mais assim no Legal One): ${c.dataInicio.toISOString().slice(0, 10)} | ${c.titulo}`);
    if (gravar && r.removidos.length) {
      await prisma.compromisso.deleteMany({ where: { id: { in: r.removidos.map((c) => c.id) } } });
    }
  }
  return r;
}
