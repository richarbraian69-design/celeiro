'use strict';
/* Registro permanente: cada criação, mudança e exclusão vira uma linha em historico/AAAA-MM.jsonl, com data, quem fez,
   como era e como ficou. Só acrescenta, nunca apaga. Também guarda para sempre uma cópia por mês, em mensal/.
   O mesmo arquivo é usado no Celeiro e no Ora et Labora: ao mudar um, copie para o outro.

   itens()        → [chave, seq, dados ou null se apagado, { privado, dono, em, por }] de tudo o que existe agora
   seq()          → o contador que sobe a cada mudança
   lerCopia(json) → os mesmos itens, de uma cópia diária
   limpar(json)   → a cópia sem senhas, sessões e chaves, para guardar por mês */
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

module.exports = function criarHistorico({ app, dados, backups, fuso, itens, seq, nomeDe, lerCopia, limpar, ignorar = () => false, semCampos = [] }) {
  const PASTA = path.join(dados, 'historico'), MENSAL = path.join(dados, 'mensal'), RECUPERADO = path.join(PASTA, 'recuperado.json');
  const contexto = new AsyncLocalStorage(), vistos = new Map();
  let ultimo = 0, erro = '';
  fs.mkdirSync(PASTA, { recursive: true }); fs.mkdirSync(MENSAL, { recursive: true });

  const dia = d => new Intl.DateTimeFormat('en-CA', { timeZone: fuso, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const mesAntes = ym => { const [a, m] = ym.split('-').map(Number); return m === 1 ? (a - 1) + '-12' : a + '-' + String(m - 1).padStart(2, '0'); };
  const diaAntes = d => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() - 1); return x.toISOString().slice(0, 10); };
  const arquivo = ym => path.join(PASTA, ym + '.jsonl');

  /* Só os campos que mudaram; semCampos são os que crescem a cada mudança e já contam a própria história */
  function comparar(chave, antes, depois) {
    if (antes == null) return { acao: 'criou', item: chave, para: depois };
    if (depois == null) return { acao: 'apagou', item: chave, de: antes };
    const de = {}, para = {}; let mudou = false;
    for (const k of new Set([...Object.keys(antes), ...Object.keys(depois)])) {
      if (semCampos.includes(k) || JSON.stringify(antes[k]) === JSON.stringify(depois[k])) continue;
      if (antes[k] !== undefined) de[k] = antes[k];
      if (depois[k] !== undefined) para[k] = depois[k];
      mudou = true;
    }
    if (!mudou) return null;
    const nome = depois.titulo || depois.nome || depois.desc;
    return Object.assign({ acao: 'mudou', item: chave }, nome ? { nome } : {}, { de, para });
  }
  function anotar(linhas) {
    const porMes = {};
    for (const l of linhas) { const ym = (l.dia || dia(new Date(l.em))).slice(0, 7); (porMes[ym] = porMes[ym] || []).push(JSON.stringify(l)); }
    for (const ym in porMes) fs.appendFileSync(arquivo(ym), porMes[ym].join('\n') + '\n');
  }

  /* Chamado a cada gravação: anota o que mudou desde a anterior. Um erro aqui nunca impede o app de gravar */
  function registrar() {
    if (seq() === ultimo) return;
    const { u, via } = contexto.getStore() || {}, em = new Date().toISOString(), linhas = [], novos = [], ate = seq();
    try {
      for (const [chave, s, d, x] of itens()) {
        if (s <= ultimo || ignorar(chave)) continue;
        const txt = d == null ? null : JSON.stringify(d), antes = vistos.get(chave) || null;
        if (txt === antes) continue;
        const r = comparar(chave, antes && JSON.parse(antes), txt && JSON.parse(txt));
        novos.push([chave, txt]); if (!r) continue;
        const quem = (u && u.id) || x.por || null;
        linhas.push(Object.assign({ em, quem, pessoa: nomeDe(quem) }, via ? { via } : {}, r, x.privado ? { privado: true, dono: x.dono } : {}));
      }
      if (linhas.length) anotar(linhas);
      for (const [k, t] of novos) if (t == null) vistos.delete(k); else vistos.set(k, t);
      ultimo = ate; erro = '';
    } catch (e) { erro = e.message; console.error('[historico] não consegui anotar: ' + e.message); }
  }

  const copias = () => fs.readdirSync(backups).map(f => new RegExp('^' + app + '-(\\d{4}-\\d{2}-\\d{2})\\.json$').exec(f)).filter(Boolean).map(m => ({ dia: m[1], arq: path.join(backups, m[0]) })).sort((a, b) => a.dia.localeCompare(b.dia));
  const lerArq = arq => JSON.parse(fs.readFileSync(arq, 'utf8'));

  /* Uma vez só, na primeira partida: compara as cópias diárias que ainda existem e recupera o que mudou entre elas.
     A cópia de um dia é feita na virada dele, então a diferença para a seguinte é o que aconteceu naquele dia */
  function recuperar() {
    if (fs.existsSync(RECUPERADO)) return;
    const linhas = []; let antes = null, diaAnterior = null, primeira = null;
    const passo = (lista, d) => {
      const agora = new Map();
      for (const [chave, , dd, x] of lista) if (dd != null && !ignorar(chave)) agora.set(chave, [JSON.stringify(dd), x]);
      if (antes) {
        for (const chave of new Set([...antes.keys(), ...agora.keys()])) {
          const a = antes.get(chave), b = agora.get(chave); if (a && b && a[0] === b[0]) continue;
          const r = comparar(chave, a ? JSON.parse(a[0]) : null, b ? JSON.parse(b[0]) : null); if (!r) continue;
          const x = (b || a)[1], hora = b && x.em && dia(new Date(x.em)) >= d ? x.em : null, quem = (b && x.por) || null;
          linhas.push(Object.assign({ em: hora, dia: hora ? dia(new Date(hora)) : d, quem, pessoa: nomeDe(quem), recuperado: true }, r, x.privado ? { privado: true, dono: x.dono } : {}));
        }
      }
      antes = agora;
    };
    try {
      for (const c of copias()) { passo(lerCopia(lerArq(c.arq)), diaAnterior || c.dia); diaAnterior = c.dia; primeira = primeira || c.dia; }
      if (antes) passo(itens(), diaAnterior);
      if (linhas.length) anotar(linhas);
      fs.writeFileSync(RECUPERADO, JSON.stringify({ em: new Date().toISOString(), desde: primeira, linhas: linhas.length }));
      console.log('[historico] recuperado das cópias desde ' + primeira + ': ' + linhas.length + ' mudanças');
    } catch (e) { console.error('[historico] não consegui recuperar das cópias: ' + e.message); }
  }

  /* A cópia do mês que terminou sai da primeira cópia diária do mês novo (até o dia 5). fechar(json, ym) roda junto, se houver */
  function virarMes(fechar) {
    const ym = dia(new Date()).slice(0, 7), ant = mesAntes(ym), alvo = path.join(MENSAL, app + '-' + ant + '.json');
    try {
      if (fs.existsSync(alvo)) return;
      const c = copias().find(x => x.dia.slice(0, 7) === ym); if (!c || Number(c.dia.slice(8)) > 5) return;
      const json = lerArq(c.arq);
      if (fechar) fs.writeFileSync(path.join(MENSAL, 'fechamento-' + ant + '.json'), JSON.stringify(fechar(json, ant), null, 1));
      fs.writeFileSync(alvo + '.tmp', JSON.stringify({ app, mes: ant, copiaDe: c.dia, dados: limpar(json) })); fs.renameSync(alvo + '.tmp', alvo);
      console.log('[historico] cópia de ' + ant + ' guardada (da cópia de ' + c.dia + ')');
    } catch (e) { console.error('[historico] não consegui fechar ' + ant + ': ' + e.message); }
  }

  /* Leitura. pode(linha) esconde o que é privado de outra pessoa */
  const meses = () => fs.readdirSync(PASTA).filter(f => /^\d{4}-\d{2}\.jsonl$/.test(f)).map(f => f.slice(0, 7)).sort();
  const quando = l => l.em || l.dia + 'T23:59:59.999Z';
  function lerMes(ym, pode = () => true) {
    if (!/^\d{4}-\d{2}$/.test(ym) || !fs.existsSync(arquivo(ym))) return [];
    const l = [];
    for (const t of fs.readFileSync(arquivo(ym), 'utf8').split('\n')) { if (!t) continue; try { const x = JSON.parse(t); if (pode(x)) l.push(x); } catch (e) { /* linha cortada por uma queda: segue */ } }
    return l.sort((a, b) => quando(a).localeCompare(quando(b)));
  }

  recuperar();
  for (const [chave, , d] of itens()) if (d != null && !ignorar(chave)) vistos.set(chave, JSON.stringify(d));
  ultimo = seq();
  return {
    registrar, virarMes, lerMes, meses, MENSAL,
    como: (u, via, seguir) => contexto.run({ u, via }, seguir),
    mensais: () => fs.readdirSync(MENSAL).filter(f => /^[a-z]+-\d{4}-\d{2}\.json$/.test(f)).sort(),
    resumo: () => { const m = meses(); return erro ? 'PROBLEMA: ' + erro : (m.length ? 'desde ' + m[0] : 'começa na próxima mudança') + ' · cópias mensais: ' + fs.readdirSync(MENSAL).filter(f => f.startsWith(app)).length; },
  };
};
