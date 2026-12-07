'use strict';

// Relatorio de conferencia para baixa em massa: lista os lancamentos selecionados de UM cliente,
// com o total e um Pix do valor total (so neste relatorio; o pagamento avulso continua igual).
const PDFDocument = require('pdfkit');
const { formatBRL, formatDateTime } = require('./util');
const { qrMatriz } = require('./qr');
const pix = require('./pix');

const C = { texto: '#1a1f27', suave: '#6b7480', linha: '#e2e6ec', faixa: '#f6f8fa', verde: '#1f5f3d', verdeBg: '#f2f9f4', verdeBorda: '#d7ecdf' };
const X = 48, W = 499, FIM = 770;
const COLS = [72, 62, 218, 62, 65];   // pedido, data do pedido, itens, vencimento, valor (+4 espacos de 5)
const ALIN = ['left', 'left', 'left', 'left', 'right'];

// dados = { empresa: { nome, cnpj, contato }, cliente: { nome },
//           itens: [{ pedido, dataPedido, resumo, vencimento, valorCentavos }], totalCentavos, txid }
function gerarRelatorioConferencia(dados) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: X });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      const empresa = dados.empresa || {};

      // ---------- Cabecalho ----------
      const topo = doc.y;
      doc.fillColor(C.texto).font('Helvetica-Bold').fontSize(15).text(empresa.nome || 'A4 Móveis Distribuidora', X, topo, { width: 250 });
      doc.font('Helvetica').fontSize(9).fillColor(C.suave);
      if (empresa.cnpj) doc.text('CNPJ ' + empresa.cnpj, { width: 250 });
      if (empresa.contato) doc.text(empresa.contato, { width: 250 });
      const yEsq = doc.y;
      doc.font('Helvetica-Bold').fontSize(13).fillColor(C.texto).text('Conferência de pedidos para pagamento', X + 200, topo, { width: W - 200, align: 'right' });
      doc.font('Helvetica').fontSize(9).fillColor(C.suave).text('Gerado em ' + formatDateTime(new Date()), X + 200, doc.y, { width: W - 200, align: 'right' });
      doc.y = Math.max(yEsq, doc.y) + 8;
      doc.moveTo(X, doc.y).lineTo(X + W, doc.y).lineWidth(1.5).strokeColor(C.texto).stroke();
      doc.y += 12;

      // ---------- Cliente ----------
      const yc = doc.y;
      doc.rect(X, yc, W, 40).fill(C.faixa);
      doc.font('Helvetica').fontSize(8.5).fillColor(C.suave).text('Cliente', X + 10, yc + 7);
      doc.font('Helvetica-Bold').fontSize(11.5).fillColor(C.texto).text(dados.cliente.nome || '-', X + 10, yc + 19, { width: 360 });
      doc.font('Helvetica').fontSize(8.5).fillColor(C.suave).text('Pedidos', X, yc + 7, { width: W - 10, align: 'right' });
      doc.font('Helvetica-Bold').fontSize(11.5).fillColor(C.texto).text(String(dados.itens.length), X, yc + 19, { width: W - 10, align: 'right' });
      doc.y = yc + 52;

      // ---------- Tabela ----------
      const cab = () => {
        doc.font('Helvetica').fontSize(8).fillColor('#8a93a0');
        linha(doc, X, doc.y, ['Pedido', 'Data do pedido', 'Itens', 'Vencimento', 'Valor']);
        doc.y += 14;
        doc.moveTo(X, doc.y).lineTo(X + W, doc.y).lineWidth(0.7).strokeColor(C.linha).stroke();
        doc.y += 5;
      };
      cab();
      dados.itens.forEach((it) => {
        const cols = [it.pedido, it.dataPedido || '-', it.resumo || '-', it.vencimento || '-', formatBRL(it.valorCentavos)];
        doc.font('Helvetica').fontSize(9);
        const h = alturaLinha(doc, cols);
        if (doc.y + h > FIM) { doc.addPage(); doc.y = X; cab(); }
        doc.font('Helvetica').fontSize(9).fillColor(C.texto);
        const y0 = doc.y;
        linha(doc, X, y0, cols, true);
        doc.y = y0 + h + 6;
        doc.moveTo(X, doc.y - 3).lineTo(X + W, doc.y - 3).lineWidth(0.5).strokeColor('#eef1f5').stroke();
      });

      // ---------- Total ----------
      if (doc.y + 34 > FIM) { doc.addPage(); doc.y = X; }
      const yt = doc.y + 4;
      doc.rect(X, yt, W, 28).fill(C.faixa);
      doc.font('Helvetica').fontSize(10).fillColor(C.suave).text('Total a pagar', X + 10, yt + 9);
      doc.font('Helvetica-Bold').fontSize(13).fillColor(C.texto).text(formatBRL(dados.totalCentavos), X, yt + 7, { width: W - 10, align: 'right' });
      doc.y = yt + 40;

      // ---------- Pix do total ----------
      const cod = pix.payload(dados.totalCentavos, dados.txid);
      const d = pix.dadosPagamento(dados.txid, dados.totalCentavos, formatBRL(dados.totalCentavos));
      if (doc.y + 150 > FIM) { doc.addPage(); doc.y = X; }
      const yp = doc.y, alt = 140;
      doc.roundedRect(X, yp, W, alt, 6).lineWidth(1).dash(3, { space: 3 }).strokeColor('#b8bec7').stroke().undash();
      const m = qrMatriz(cod), n = m.length, lado = 112, mod = lado / (n + 4), qx = X + 12, qy = yp + 14;
      doc.rect(qx, qy, lado, lado).fill('#ffffff');
      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (m[r][c]) doc.rect(qx + (c + 2) * mod, qy + (r + 2) * mod, mod + 0.05, mod + 0.05);
      doc.fill('#000000');
      const tx = qx + lado + 16, tw = W - (tx - X) - 12;
      doc.font('Helvetica-Bold').fontSize(11).fillColor(C.texto).text('Pague tudo de uma vez com Pix', tx, yp + 14, { width: tw });
      doc.font('Helvetica').fontSize(8.5).fillColor(C.suave).text('Abra o app do banco > Pix > Ler QR Code. O valor total já vem preenchido.', tx, yp + 30, { width: tw });
      const par = (rot, val, yy, negrito) => {
        doc.font('Helvetica').fontSize(8.5).fillColor(C.suave).text(rot, tx, yy, { width: 62 });
        doc.font(negrito ? 'Helvetica-Bold' : 'Helvetica').fontSize(negrito ? 11 : 9.5).fillColor(C.texto).text(val, tx + 64, yy - (negrito ? 1.5 : 0), { width: tw - 64 });
      };
      par('Valor', formatBRL(dados.totalCentavos), yp + 52, true);
      par('Chave Pix', d.chave, yp + 70);
      par('Favorecido', d.favorecido, yp + 86);
      doc.font('Helvetica').fontSize(8.5).fillColor(C.suave).text('Copia e cola', tx, yp + 104, { width: 62 });
      doc.font('Courier').fontSize(6.4).fillColor('#4a525c').text(cod, tx + 64, yp + 104, { width: tw - 64, lineGap: 0.5 });
      doc.x = X; doc.y = yp + alt + 12;

      // ---------- Instrucao ----------
      if (doc.y + 50 > FIM) { doc.addPage(); doc.y = X; }
      const yi = doc.y;
      doc.roundedRect(X, yi, W, 42, 6).lineWidth(1).fillAndStroke(C.verdeBg, C.verdeBorda);
      doc.font('Helvetica').fontSize(9.5).fillColor(C.verde).text(
        'Confira os pedidos e valores acima. Se estiver tudo certo, responda confirmando e faça o pagamento. Qualquer divergência, fale com a gente antes de pagar.',
        X + 12, yi + 9, { width: W - 24 }
      );

      // Rodape fora da area util: zera a margem de baixo para o pdfkit nao abrir pagina nova.
      doc.page.margins.bottom = 0;
      doc.font('Helvetica').fontSize(8).fillColor(C.suave)
        .text('Documento de conferência gerado pela Central de Postagem. Não é comprovante de pagamento.', X, 805, { align: 'center', width: W, lineBreak: false });
      doc.end();
    } catch (e) { reject(e); }
  });
}

function alturaLinha(doc, cols) {
  let h = 12;
  cols.forEach((t, i) => { h = Math.max(h, doc.heightOfString(String(t), { width: COLS[i] })); });
  return h;
}
function linha(doc, x, y, cols, primeiraNegrito) {
  let cx = x;
  cols.forEach((t, i) => {
    if (primeiraNegrito) doc.font(i === 0 || i === 4 ? 'Helvetica-Bold' : 'Helvetica').fontSize(i === 2 ? 8.5 : 9).fillColor(i === 2 ? '#4a525c' : C.texto);
    doc.text(String(t), cx, y, { width: COLS[i], align: ALIN[i] });
    cx += COLS[i] + 5;
  });
}

module.exports = { gerarRelatorioConferencia };
