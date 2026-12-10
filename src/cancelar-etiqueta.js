'use strict';

// Cancelar UMA etiqueta de um pedido (venda cancelada no marketplace).
// A etiqueta fica no historico como 'cancelada' e o pedido passa a ser como se ela nao existisse:
//   - linha: quantidade -1 e total -preco (somas de pecas, custo, lucro e estoque ficam certas)
//   - pedido: total (com o imposto da NF recalculado), total_etiquetas e comissao gravada
//   - estoque: a reserva daquela peca volta para o disponivel
//   - financeiro: em aberto -> o valor cai; ja pago -> a diferenca vira credito em conta
// Roda dentro da transacao do chamador (client).

const estoque = require('./estoque');

// Quanto o pedido cai ao tirar uma peca de `preco` (preco + a parte do imposto da NF, se houver).
function deltaCancelamento(ped, preco) {
  const total = Number(ped.total_centavos || 0);
  const impostoAtual = Number(ped.imposto_centavos || 0);
  const base = total - impostoAtual;
  const novaBase = Math.max(0, base - Number(preco || 0));
  const novoImposto = ped.com_nf
    ? Math.round(novaBase * Number(ped.nf_parcela_bps || 0) / 10000 * Number(ped.nf_bps || 0) / 10000)
    : 0;
  return { delta: total - (novaBase + novoImposto), novoTotal: novaBase + novoImposto, novoImposto };
}

async function cancelarEtiqueta(client, { pedidoId, etiquetaId, motivo, usuarioId }) {
  const pr = await client.query('SELECT * FROM pedidos WHERE id = $1 FOR UPDATE', [pedidoId]);
  if (pr.rowCount === 0) throw new Error('Pedido não encontrado.');
  const ped = pr.rows[0];
  if (ped.tipo === 'retirada') throw new Error('Retirada não tem etiquetas para cancelar.');
  if (ped.status === 'despachado' || ped.encerrado_em) throw new Error('Este pedido já foi encerrado; não dá mais para cancelar etiquetas nele.');

  const er = await client.query(
    `SELECT e.id, e.indice, e.status, e.codigo_externo, e.linha_id, l.item_nome, l.preco_centavos, l.quantidade,
            l.cor_id, l.cor_nome, i.produto_id
     FROM etiquetas e LEFT JOIN linhas l ON l.id = e.linha_id LEFT JOIN itens i ON i.id = l.item_id
     WHERE e.id = $1 AND e.pedido_id = $2 FOR UPDATE OF e`, [etiquetaId, pedidoId]
  );
  if (er.rowCount === 0) throw new Error('Etiqueta não encontrada neste pedido.');
  const et = er.rows[0];
  if (et.status === 'cancelada') throw new Error('Esta etiqueta já estava cancelada.');
  if (et.status === 'despachado') throw new Error('Esta etiqueta já foi despachada; não dá para cancelar.');
  if (et.status !== 'pendente' && et.status !== 'conferido') throw new Error('Esta etiqueta não pode ser cancelada.');

  const ativas = await client.query("SELECT count(*)::int AS n FROM etiquetas WHERE pedido_id = $1 AND status <> 'cancelada'", [pedidoId]);
  if (ativas.rows[0].n <= 1) throw new Error('Esta é a última etiqueta do pedido. Para cancelar tudo, use "Excluir pedido".');

  const preco = Number(et.preco_centavos || 0);
  const { delta, novoTotal, novoImposto } = deltaCancelamento(ped, preco);
  const txtMotivo = String(motivo || '').replace(/\s+/g, ' ').trim().slice(0, 200) || null;

  // 1) etiqueta
  await client.query(
    "UPDATE etiquetas SET status = 'cancelada', cancelada_em = now(), cancel_motivo = $2, cancelada_por = $3 WHERE id = $1",
    [et.id, txtMotivo, usuarioId || null]
  );
  // 2) linha
  if (et.linha_id) {
    await client.query(
      'UPDATE linhas SET quantidade = GREATEST(0, quantidade - 1), total_centavos = GREATEST(0, total_centavos - preco_centavos) WHERE id = $1',
      [et.linha_id]
    );
  }
  // 3) pedido (total, etiquetas, imposto e comissao gravada)
  const comRep = ped.comissao_bps != null ? Math.round(preco * Number(ped.comissao_bps) / 10000) : 0;
  const comResp = ped.comissao_resp_bps != null ? Math.round(preco * Number(ped.comissao_resp_bps) / 10000) : 0;
  await client.query(
    `UPDATE pedidos SET total_centavos = $2, imposto_centavos = $3, total_etiquetas = GREATEST(0, total_etiquetas - 1),
            comissao_centavos = CASE WHEN comissao_centavos IS NULL THEN NULL ELSE GREATEST(0, comissao_centavos - $4) END,
            comissao_resp_centavos = CASE WHEN comissao_resp_centavos IS NULL THEN NULL ELSE GREATEST(0, comissao_resp_centavos - $5) END
     WHERE id = $1`,
    [pedidoId, novoTotal, novoImposto, comRep, comResp]
  );
  // 4) estoque: devolve a reserva desta peca
  if (et.produto_id) {
    await estoque.movimentar(client, {
      produtoId: et.produto_id, corId: et.cor_id, corNome: et.cor_nome, quantidade: 0, reserva: -1,
      motivo: 'Cancelamento', observacao: 'etiqueta #' + et.indice + ' cancelada (' + ped.numero + ')',
      pedidoId, etiquetaId: et.id, linhaId: et.linha_id, usuarioId,
    });
  }
  // 5) financeiro
  let creditoConta = 0, novoAPagar = null;
  const f = await client.query('SELECT * FROM financeiro WHERE pedido_id = $1 ORDER BY id LIMIT 1 FOR UPDATE', [pedidoId]);
  if (f.rowCount) {
    const fin = f.rows[0];
    const original = Number(fin.valor_original_centavos != null ? fin.valor_original_centavos : fin.valor_centavos);
    const novoOriginal = Math.max(0, original - delta);
    const etqTot = fin.etiquetas_total != null ? Math.max(0, Number(fin.etiquetas_total) - 1) : Math.max(0, Number(ped.total_etiquetas) - 1);
    if (fin.status === 'pago') {
      // ja recebido pelo valor cheio: o valor cancelado vira credito em conta (abate o proximo pedido)
      creditoConta = delta;
      if (creditoConta > 0) await client.query('UPDATE clientes SET credito_centavos = credito_centavos + $2 WHERE id = $1', [ped.cliente_id, creditoConta]);
      await client.query(
        `UPDATE financeiro SET valor_original_centavos = $2, etiquetas_total = $3, etiquetas_canceladas = etiquetas_canceladas + 1,
                cancelado_centavos = cancelado_centavos + $4, cancel_credito_centavos = cancel_credito_centavos + $4 WHERE id = $1`,
        [fin.id, novoOriginal, etqTot, delta]
      );
    } else {
      // em aberto (ou cancelado): a cobranca cai; se o credito usado no aceite passar do novo total, a sobra volta
      const usado = Number(fin.credito_usado_centavos || 0);
      const gerado = Number(fin.credito_gerado_centavos || 0);
      novoAPagar = Math.max(0, novoOriginal - gerado - usado);
      const devolver = Math.max(0, usado - Math.max(0, novoOriginal - gerado));
      if (devolver > 0) await client.query('UPDATE clientes SET credito_centavos = credito_centavos + $2 WHERE id = $1', [ped.cliente_id, devolver]);
      await client.query(
        `UPDATE financeiro SET valor_centavos = $2, valor_original_centavos = $3, etiquetas_total = $4, credito_usado_centavos = $5,
                etiquetas_canceladas = etiquetas_canceladas + 1, cancelado_centavos = cancelado_centavos + $6,
                status = CASE WHEN status = 'aberto' AND $2 = 0 THEN 'pago' ELSE status END,
                pago_em = CASE WHEN status = 'aberto' AND $2 = 0 THEN now() ELSE pago_em END,
                forma_pagamento = CASE WHEN status = 'aberto' AND $2 = 0 THEN COALESCE(forma_pagamento, 'Crédito em conta') ELSE forma_pagamento END
         WHERE id = $1`,
        [fin.id, novoAPagar, novoOriginal, etqTot, usado - devolver, delta]
      );
    }
  }
  // 6) se o que sobrou ja foi todo despachado, o pedido fecha sozinho (igual a bipagem)
  const rest = await client.query("SELECT count(*)::int AS r FROM etiquetas WHERE pedido_id = $1 AND status NOT IN ('despachado','cancelada')", [pedidoId]);
  let fechou = false;
  if (rest.rows[0].r === 0) {
    await client.query("UPDATE pedidos SET status = 'despachado', despachado_em = COALESCE(despachado_em, now()), separacao_em = COALESCE(separacao_em, now()) WHERE id = $1", [pedidoId]);
    fechou = true;
  }
  // 7) aviso para o cliente
  const { formatBRL } = require('./util');
  await require('./novidades').registrar(client, {
    tipo: 'pedido', clienteId: ped.cliente_id, pedidoId,
    titulo: 'Etiqueta #' + et.indice + ' do pedido ' + ped.numero + ' cancelada',
    detalhe: (et.item_nome || 'item') + ' · ' + formatBRL(delta) + (creditoConta > 0 ? ' viraram crédito em conta' : ' saíram da cobrança'),
  });
  return { numero: ped.numero, indice: et.indice, item: et.item_nome, delta, novoTotal, creditoConta, fechou };
}

module.exports = { cancelarEtiqueta, deltaCancelamento };
