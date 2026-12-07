'use strict';

// Media de vendas / compras por cliente em janelas de 7 a 90 dias.
// Usado pela aba do cliente (so os pedidos dele) e pela aba do admin (todos os clientes),
// para que os numeros sejam exatamente os mesmos dos dois lados.
//
// Regras:
//  - conta a data do ACEITE do pedido, no fuso de Sao Paulo; "idade" = dias desde o aceite (0 = hoje);
//  - janela de J dias = idade 0..J-1; periodo anterior (para a seta) = idade J..2J-1;
//  - valor = o que foi cobrado do cliente: total do pedido menos o credito das etiquetas nao enviadas;
//  - pecas = quantidade das linhas menos as etiquetas nao enviadas.
// Nada interno (custo, comissao, lucro) e consultado aqui.

const db = require('./db');
const { hojeISO } = require('./util');

const JANELAS = [7, 15, 30, 60, 90];
const HOJE = "(now() AT TIME ZONE 'America/Sao_Paulo')::date";
const ACEITE = "(p.aceite_em AT TIME ZONE 'America/Sao_Paulo')::date";

function janela(q) {
  const n = parseInt(q, 10);
  return JANELAS.includes(n) ? n : 30;
}

// Pedidos aceitos nos ultimos `dias` dias. clienteId vazio = todos os clientes.
async function pedidos(clienteId, dias) {
  const params = [dias];
  let filtro = '';
  if (clienteId) { params.push(clienteId); filtro = ' AND p.cliente_id = $2'; }
  const r = await db.query(
    `SELECT p.cliente_id, p.numero, (${HOJE} - ${ACEITE})::int AS idade,
            p.total_centavos - COALESCE((SELECT SUM(f.credito_gerado_centavos) FROM financeiro f WHERE f.pedido_id = p.id), 0) AS valor,
            COALESCE((SELECT SUM(l.quantidade) FROM linhas l WHERE l.pedido_id = p.id), 0)
              - (SELECT count(*) FROM etiquetas e WHERE e.pedido_id = p.id AND e.status = 'nao_enviada') AS pecas
     FROM pedidos p
     WHERE p.aceite_em IS NOT NULL AND ${ACEITE} > ${HOJE} - $1::int${filtro}
     ORDER BY p.aceite_em DESC`, params
  );
  return r.rows.map((x) => ({
    clienteId: Number(x.cliente_id), numero: x.numero, idade: Number(x.idade),
    valor: Number(x.valor) || 0, pecas: Number(x.pecas) || 0,
  }));
}

function somar(lista) {
  return lista.reduce((a, x) => ({ total: a.total + x.valor, pedidos: a.pedidos + 1, pecas: a.pecas + x.pecas }), { total: 0, pedidos: 0, pecas: 0 });
}

// Numeros de uma janela + comparacao com o periodo anterior de mesmo tamanho.
function resumo(peds, j) {
  const atual = somar(peds.filter((x) => x.idade < j));
  const anterior = somar(peds.filter((x) => x.idade >= j && x.idade < 2 * j));
  atual.mediaSemana = Math.round(atual.total / (j / 7));
  atual.ticket = atual.pedidos ? Math.round(atual.total / atual.pedidos) : 0;
  atual.anterior = anterior.total;
  atual.tendencia = anterior.total > 0 ? Math.round((atual.total - anterior.total) * 100 / anterior.total) : null;
  return atual;
}

function ddmm(iso, menosDias) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() - menosDias);
  return String(d.getUTCDate()).padStart(2, '0') + '/' + String(d.getUTCMonth() + 1).padStart(2, '0');
}
function reaisCurto(c) {
  const r = c / 100;
  return r >= 1000 ? (r / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' mil' : Math.round(r).toLocaleString('pt-BR');
}
function passoBonito(x) {
  if (x <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(x)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= x) return m * p;
  return 10 * p;
}

// Ultimas 13 semanas (da mais antiga para a atual), com as semanas da janela escolhida marcadas.
function grafico(peds, j) {
  const hoje = hojeISO();
  const semanas = [];
  for (let w = 12; w >= 0; w--) {
    const dentro = peds.filter((x) => x.idade >= 7 * w && x.idade <= 7 * w + 6);
    semanas.push({
      valor: dentro.reduce((s, x) => s + x.valor, 0), pedidos: dentro.length,
      inicio: ddmm(hoje, 7 * w + 6), fim: ddmm(hoje, 7 * w), naJanela: 7 * w < j,
    });
  }
  const maior = Math.max(0, ...semanas.map((s) => s.valor));
  const passo = passoBonito(maior / 3);
  return { semanas, escala: { max: passo * 3, linhas: [passo, passo * 2, passo * 3].map((v) => ({ v, rot: reaisCurto(v) })) } };
}

// Intervalo medio (em dias) entre os pedidos dos ultimos 90 dias. peds em ordem do mais novo ao mais antigo.
function intervaloMedio(peds) {
  const p90 = peds.filter((x) => x.idade < 90);
  return p90.length >= 2 ? (p90[p90.length - 1].idade - p90[0].idade) / (p90.length - 1) : null;
}

// Ultimo pedido (de qualquer data). Com clienteId: so dele; sem: um por cliente (Map cliente -> pedido).
async function ultimoPedido(clienteId) {
  const r = await db.query(
    `SELECT p.numero, (${HOJE} - ${ACEITE})::int AS idade FROM pedidos p
     WHERE p.cliente_id = $1 AND p.aceite_em IS NOT NULL ORDER BY p.aceite_em DESC LIMIT 1`, [clienteId]
  );
  return r.rowCount ? { numero: r.rows[0].numero, idade: Number(r.rows[0].idade) } : null;
}
async function ultimosPorCliente() {
  const r = await db.query(
    `SELECT DISTINCT ON (p.cliente_id) p.cliente_id, p.numero, (${HOJE} - ${ACEITE})::int AS idade
     FROM pedidos p WHERE p.aceite_em IS NOT NULL ORDER BY p.cliente_id, p.aceite_em DESC`
  );
  const m = new Map();
  r.rows.forEach((x) => m.set(Number(x.cliente_id), { numero: x.numero, idade: Number(x.idade) }));
  return m;
}

// Mais comprados de um cliente na janela (por pecas), cada um com a quantidade por cor.
// Retorna [{ produto, pecas, cores: [{ cor, pecas }] }], do mais comprado para o menos.
// Sem produto vinculado, usa o nome da linha sem o " · cor" do final.
async function maisComprados(clienteId, j, limite) {
  const r = await db.query(
    `SELECT COALESCE(pr.nome, split_part(l.item_nome, ' · ', 1)) AS produto,
            NULLIF(trim(COALESCE(l.cor_nome, '')), '') AS cor,
            SUM(l.quantidade)::int AS pecas
     FROM linhas l JOIN pedidos p ON p.id = l.pedido_id
     LEFT JOIN itens it ON it.id = l.item_id LEFT JOIN produtos pr ON pr.id = it.produto_id
     WHERE p.cliente_id = $1 AND p.aceite_em IS NOT NULL AND ${ACEITE} > ${HOJE} - $2::int
     GROUP BY 1, 2`, [clienteId, j]
  );
  const porProduto = new Map();
  for (const x of r.rows) {
    if (!porProduto.has(x.produto)) porProduto.set(x.produto, { produto: x.produto, pecas: 0, cores: [] });
    const p = porProduto.get(x.produto);
    p.pecas += Number(x.pecas);
    p.cores.push({ cor: x.cor || 'Sem cor', pecas: Number(x.pecas) });
  }
  const lista = Array.from(porProduto.values())
    .sort((a, b) => (b.pecas - a.pecas) || a.produto.localeCompare(b.produto, 'pt-BR'))
    .slice(0, limite || 5);
  lista.forEach((p) => p.cores.sort((a, b) => (b.pecas - a.pecas) || a.cor.localeCompare(b.cor, 'pt-BR')));
  return lista;
}

// Texto curto para "ha X dias".
function quando(idade) {
  if (idade === null || idade === undefined) return '—';
  if (idade === 0) return 'hoje';
  if (idade === 1) return 'ontem';
  return 'há ' + idade + ' dias';
}
function intervaloTxt(dias) {
  if (dias === null || dias === undefined) return '—';
  return '~' + dias.toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + (dias < 2 ? ' dia' : ' dias');
}

// Pacote completo de um cliente (aba do cliente e detalhe no admin).
async function detalheCliente(clienteId, j) {
  const peds = await pedidos(clienteId, 180);
  const janelas = JANELAS.map((d) => ({ j: d, ...resumo(peds, d) }));
  return {
    j, janelas, atual: janelas.find((x) => x.j === j), ...grafico(peds, j),
    ultimo: await ultimoPedido(clienteId), intervalo: intervaloMedio(peds),
    top: await maisComprados(clienteId, j, 5),
  };
}

module.exports = {
  JANELAS, janela, pedidos, resumo, grafico, intervaloMedio, ultimoPedido, ultimosPorCliente,
  maisComprados, detalheCliente, quando, intervaloTxt, reaisCurto,
};
