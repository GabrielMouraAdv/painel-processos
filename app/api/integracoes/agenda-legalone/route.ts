import { timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";

import { importarAgendaLegalOne, type ItemAgenda } from "@/lib/agenda-legalone";
import { extrairIp, registrarLog } from "@/lib/audit-log";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Webhook da agenda do Legal One (assistente externo, ex.: Meta Muse, le a agenda e envia).
 *
 * POST /api/integracoes/agenda-legalone
 *   Chave: header `Authorization: Bearer <AGENDA_WEBHOOK_TOKEN>`, header `x-chave`, ou campo "chave" no corpo.
 *   Corpo (JSON):
 *     {
 *       "teste": true,                       // opcional: so confere a chave e o formato, nao grava
 *       "periodo": { "inicio": "2026-12-01", "fim": "2027-01-31" },  // opcional: dias da agenda lidos;
 *                                            //   remove do painel o que sumiu/remarcou nesse intervalo
 *       "itens": [ { "advogado": "GM", "data": "09/12/2026", "hora": "11:30", "titulo": "..." } ]
 *       // ou "texto": uma linha por item -> "GM; 09/12/2026; 11:30; titulo"
 *     }
 *   Aceita tambem sigla/dia/descricao como nomes de campo e datas aaaa-mm-dd.
 * GET: so diz que o endereco existe (sem chave, sem dados).
 */

const RE_ISO = /^\d{4}-\d{2}-\d{2}$/;

function dataIso(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (RE_ISO.test(s)) return s;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s);
  if (!m) return null;
  const ano = m[3].length === 2 ? `20${m[3]}` : m[3];
  return `${ano}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

function hora(v: unknown): string | null {
  const m = /^(\d{1,2})[:h](\d{2})$/i.exec(String(v ?? "").trim());
  return m ? `${m[1].padStart(2, "0")}:${m[2]}` : null;
}

const SIGLA_POR_NOME: [RegExp, string][] = [
  [/gabriel/i, "GM"],
  [/helo[ií]sa/i, "HC"],
  [/henrique/i, "HA"],
  [/ricardo/i, "RR"],
];

function sigla(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (/^[A-Za-z]{2,3}$/.test(s)) return s.toUpperCase();
  return SIGLA_POR_NOME.find(([re]) => re.test(s))?.[1] ?? null;
}

type Bruto = Record<string, unknown>;

function lerItens(corpo: Bruto): { itens: ItemAgenda[]; rejeitados: string[] } {
  const itens: ItemAgenda[] = [];
  const rejeitados: string[] = [];
  const brutos: Bruto[] = Array.isArray(corpo.itens) ? (corpo.itens as Bruto[]) : [];
  if (typeof corpo.texto === "string") {
    for (const linha of corpo.texto.split(/\r?\n/)) {
      if (!linha.trim()) continue;
      const p = linha.split(/\s*[;|]\s*/);
      if (p.length < 4) { rejeitados.push(linha); continue; }
      brutos.push({ advogado: p[0], data: p[1], hora: p[2], titulo: p.slice(3).join(" - ") });
    }
  }
  for (const b of brutos) {
    const sg = sigla(b.advogado ?? b.sigla);
    const dia = dataIso(b.data ?? b.dia);
    const titulo = String(b.titulo ?? b.descricao ?? "").replace(/\s+/g, " ").trim();
    if (!sg || !dia || !titulo) { rejeitados.push(JSON.stringify(b).slice(0, 200)); continue; }
    itens.push({ sigla: sg, dia, hora: hora(b.hora), titulo });
  }
  return { itens, rejeitados };
}

function chaveOk(req: Request, corpo: Bruto): boolean {
  const esperada = process.env.AGENDA_WEBHOOK_TOKEN ?? "";
  if (esperada.length < 20) return false;
  const auth = req.headers.get("authorization") ?? "";
  const recebida = (auth.startsWith("Bearer ") ? auth.slice(7) : "") || req.headers.get("x-chave") || String(corpo.chave ?? "");
  const a = Buffer.from(recebida.trim());
  const b = Buffer.from(esperada);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function usuarioLog(): Promise<string | null> {
  const u = await prisma.user.findFirst({ where: { nome: { contains: "Gabriel" } }, select: { id: true } });
  return u?.id ?? null;
}

export async function GET() {
  return NextResponse.json({ ok: true, endereco: "agenda-legalone", metodo: "POST com chave; veja a documentacao combinada" });
}

export async function POST(req: Request) {
  let corpo: Bruto = {};
  try {
    const txt = await req.text();
    try {
      corpo = JSON.parse(txt) as Bruto;
    } catch {
      corpo = { texto: txt }; // texto puro: uma linha por item
    }
  } catch {
    return NextResponse.json({ ok: false, erro: "Corpo ilegivel" }, { status: 400 });
  }
  const ip = extrairIp(req);
  const userId = await usuarioLog();

  if (!chaveOk(req, corpo)) {
    if (userId) await registrarLog({ userId, acao: "WEBHOOK_AGENDA_RECUSADO", entidade: "Compromisso", descricao: "Chamada ao webhook da agenda sem chave valida.", ip });
    return NextResponse.json({ ok: false, erro: "Chave invalida" }, { status: 401 });
  }

  const { itens, rejeitados } = lerItens(corpo);
  const teste = corpo.teste === true || corpo.teste === "true";
  const per = (corpo.periodo ?? {}) as Bruto;
  const ini = dataIso(per.inicio ?? per.ini);
  const fim = dataIso(per.fim);
  const espelho = ini && fim ? { ini, fim } : null;

  try {
    const r = await importarAgendaLegalOne(prisma, { itens, gravar: !teste, espelho, origem: "webhook" });
    const resumo = {
      ok: true,
      modo: teste ? "teste (nada gravado)" : "gravado",
      recebidos: itens.length,
      rejeitados: rejeitados.length,
      novos: r.criados,
      jaExistiam: r.pulados,
      removidos: r.removidos.length,
      semAdvogado: r.semUsuario,
    };
    if (userId) {
      await registrarLog({
        userId, ip,
        acao: teste ? "WEBHOOK_AGENDA_TESTE" : "WEBHOOK_AGENDA_IMPORTADA",
        entidade: "Compromisso",
        descricao: `Webhook da agenda do Legal One: ${resumo.modo}; ${itens.length} itens, ${r.criados} novos, ${r.removidos.length} removidos, ${rejeitados.length} rejeitados.`,
        detalhes: { resumo, linhas: r.linhas, rejeitados, removidos: r.removidos, periodo: espelho },
      });
    }
    return NextResponse.json({ ...resumo, detalhes: r.linhas, itensRejeitados: rejeitados });
  } catch (e) {
    return NextResponse.json({ ok: false, erro: String(e).slice(0, 300) }, { status: 500 });
  }
}
