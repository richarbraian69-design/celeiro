'use strict';
/*
 * Celeiro — servidor das finanças da casa e da Agência Crown.
 * Guarda tudo num arquivo JSON dentro do disco do Railway (sem banco externo),
 * cuida do login de cada pessoa, avisa os aparelhos abertos quando algo muda
 * e lê prints de extrato com o Claude (se houver a chave ANTHROPIC_API_KEY).
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const criarHistorico = require('./historico');

const PORTA = process.env.PORT || 3000;
function discoEm(p) { try { return fs.statSync(p).isDirectory() && fs.statSync(p).dev !== fs.statSync(__dirname).dev; } catch (e) { return false; } }
const DADOS = path.resolve(process.env.CELEIRO_DADOS || process.env.RAILWAY_VOLUME_MOUNT_PATH || (discoEm('/data') ? '/data' : path.join(__dirname, 'dados')));
const ARQ = path.join(DADOS, 'celeiro.json');
const BACKUPS = path.join(DADOS, 'backups');
const FUSO = process.env.FUSO || 'America/Sao_Paulo';
const MODELO = process.env.ANTHROPIC_MODELO || 'claude-sonnet-5-5';
const COLECOES = new Set(['config', 'clientes', 'lancamentos', 'movimentos', 'exames', 'recebimentos', 'ajustes']);
const SEG = /^[A-Za-z0-9_\-.~:@+]{1,120}$/;
const DIAS_SESSAO = 90;
const COPIAS = 30;

/* ---------- Armazenamento ---------- */
fs.mkdirSync(BACKUPS, { recursive: true });
let db = { usuarios: [], sessoes: {}, docs: {}, apagados: {}, seq: 0 };
if (fs.existsSync(ARQ)) {
  try { db = Object.assign(db, JSON.parse(fs.readFileSync(ARQ, 'utf8'))); }
  catch (e) { console.error('Não consegui ler ' + ARQ + '. Corrija ou restaure uma cópia da pasta backups/. Nada foi apagado.', e.message); process.exit(1); }
}
let timerGravar = null, ultimoErroGravar = '', ultimaGravacao = 0;
function gravar() { historico.registrar(); clearTimeout(timerGravar); timerGravar = setTimeout(gravarAgora, 250); }
function gravarAgora() {
  timerGravar = null;
  if (!db.criadoEm) db.criadoEm = new Date().toISOString();
  try {
    const tmp = ARQ + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, ARQ);
    ultimaGravacao = Date.now(); ultimoErroGravar = '';
  } catch (e) { ultimoErroGravar = e.message; console.error('[dados] NÃO consegui gravar em ' + ARQ + ': ' + e.message); }
}
const NO_RAILWAY = !!(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID);
function discoSeparado() { try { return fs.statSync(DADOS).dev !== fs.statSync(__dirname).dev; } catch (e) { return false; } }
function dadosPersistentes() {
  if (!NO_RAILWAY) return true;
  const vol = process.env.RAILWAY_VOLUME_MOUNT_PATH || (DADOS === '/data' ? '/data' : '');
  return !!vol && (DADOS === path.resolve(vol) || DADOS.startsWith(path.resolve(vol) + path.sep)) && discoSeparado();
}
const INICIADO = new Date();
function encerrar() { if (timerGravar) gravarAgora(); process.exit(0); }
process.on('SIGTERM', encerrar);
process.on('SIGINT', encerrar);

function hojeNoFuso() {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const g = t => (p.find(x => x.type === t) || {}).value;
  return g('year') + '-' + g('month') + '-' + g('day');
}
function copiaDeSeguranca(nome) {
  if (timerGravar) gravarAgora();
  if (!fs.existsSync(ARQ)) return;
  fs.copyFileSync(ARQ, path.join(BACKUPS, nome));
  const antigos = fs.readdirSync(BACKUPS).filter(f => /^celeiro-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  antigos.slice(0, Math.max(0, antigos.length - COPIAS)).forEach(f => { try { fs.unlinkSync(path.join(BACKUPS, f)); } catch (e) {} });
}
function backupDiario() {
  const alvo = 'celeiro-' + hojeNoFuso() + '.json';
  if (db.usuarios.length && !fs.existsSync(path.join(BACKUPS, alvo))) copiaDeSeguranca(alvo);
}
/* Histórico permanente: tudo o que muda fica anotado, e cada mês fechado ganha uma cópia que não se apaga */
function* itensDe(b) {
  for (const p in b.docs) { const x = b.docs[p]; yield [p, x.s, x.d, { em: x.em, por: x.por }]; }
  for (const p in b.apagados || {}) if (!b.docs[p]) yield [p, b.apagados[p], null, {}];
}
const historico = criarHistorico({
  app: 'celeiro', dados: DADOS, backups: BACKUPS, fuso: FUSO, itens: () => itensDe(db), seq: () => db.seq, lerCopia: itensDe,
  nomeDe: id => id === 'jarvis' ? 'JARVIS' : (db.usuarios.find(u => u.id === id) || {}).nome || null,
  limpar: b => ({ usuarios: b.usuarios.map(u => ({ id: u.id, nome: u.nome })), docs: Object.fromEntries(Object.entries(b.docs).map(([p, x]) => [p, x.d])) })
});
function rotinaDiaria() { backupDiario(); historico.virarMes(fecharMes); }
setInterval(rotinaDiaria, 30 * 60 * 1000);
setTimeout(rotinaDiaria, 5000);

/* ---------- Utilidades ---------- */
class Erro extends Error { constructor(m, status, extra) { super(m); this.status = status || 400; this.extra = extra; } }
function novoId(prefixo) { return prefixo + crypto.randomBytes(9).toString('base64url'); }
function normNome(n) { return String(n || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''); }
function hashSenha(senha) { const sal = crypto.randomBytes(16).toString('hex'); return sal + ':' + crypto.scryptSync(String(senha), sal, 64).toString('hex'); }
function senhaConfere(senha, guardado) {
  const [sal, h] = String(guardado || '').split(':'); if (!sal || !h) return false;
  const x = crypto.scryptSync(String(senha), sal, 64), y = Buffer.from(h, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function validarNome(n) { n = String(n || '').trim(); if (n.length < 1 || n.length > 40) throw new Erro('O nome precisa ter entre 1 e 40 letras.'); return n; }
function validarSenha(s) { s = String(s || ''); if (s.length < 6 || s.length > 100) throw new Erro('A senha precisa ter pelo menos 6 caracteres.'); return s; }
function cookies(req) {
  const o = {}; (req.headers.cookie || '').split(';').forEach(c => { const i = c.indexOf('='); if (i > 0) o[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()); });
  return o;
}
function perfil(u) { return { id: u.id, nome: u.nome, admin: !!u.admin }; }
function caminho(col, id) {
  if (!COLECOES.has(col)) throw new Erro('Coleção desconhecida: ' + col);
  if (!SEG.test(String(id || ''))) throw new Erro('Identificador inválido.');
  return col + '/' + id;
}
function objeto(d) { if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Erro('Os dados precisam ser um objeto.'); return d; }
function mesclar(alvo, novo) {
  for (const k of Object.keys(novo)) {
    const v = novo[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && alvo[k] && typeof alvo[k] === 'object' && !Array.isArray(alvo[k])) mesclar(alvo[k], v);
    else alvo[k] = v;
  }
  return alvo;
}

/* ---------- Sessões ---------- */
function abrirSessao(req, res, u) {
  const t = crypto.randomBytes(32).toString('hex');
  db.sessoes[t] = { uid: u.id, criada: Date.now() }; gravar();
  res.set('Set-Cookie', 'celeiro_sessao=' + t + '; HttpOnly; Path=/; Max-Age=' + (DIAS_SESSAO * 86400) + '; SameSite=Lax' + (req.secure ? '; Secure' : ''));
}
function usuarioDe(req) {
  const t = cookies(req).celeiro_sessao, s = t && db.sessoes[t];
  if (!s) return null;
  if (Date.now() - s.criada > DIAS_SESSAO * 864e5) { delete db.sessoes[t]; gravar(); return null; }
  return db.usuarios.find(u => u.id === s.uid) || null;
}
const tentativas = new Map();
function limitarLogin(req) {
  const ip = req.ip || 'x', t = tentativas.get(ip);
  if (t && t.ate > Date.now() && t.n >= 8) throw new Erro('Muitas tentativas. Espere 15 minutos e tente de novo.', 429);
}
function falhouLogin(req) {
  const ip = req.ip || 'x', t = tentativas.get(ip);
  if (!t || t.ate < Date.now()) tentativas.set(ip, { n: 1, ate: Date.now() + 15 * 60 * 1000 }); else t.n++;
}

/* ---------- Avisos ao vivo (cada aparelho aberto recebe o número da última mudança) ---------- */
const ouvintes = new Set();
function avisar() { const msg = 'data: ' + db.seq + '\n\n'; for (const r of ouvintes) { try { r.write(msg); } catch (e) {} } }
setInterval(() => { for (const r of ouvintes) { try { r.write(': ping\n\n'); } catch (e) {} } }, 25000);
function escrever(p, dados, uid) {
  db.seq++;
  if (dados === null) { delete db.docs[p]; db.apagados[p] = db.seq; }
  else { db.docs[p] = { d: dados, s: db.seq, em: new Date().toISOString(), por: uid }; delete db.apagados[p]; }
  gravar(); avisar();
  return db.seq;
}

/* ---------- Aplicação ---------- */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); res.set('Referrer-Policy', 'same-origin'); res.set('X-Frame-Options', 'DENY'); next(); });

const CABECA = '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
  '<meta name="theme-color" content="#F2F2F7" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)"><meta name="color-scheme" content="light dark">' +
  '<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Celeiro">' +
  '<link rel="manifest" href="/manifest.webmanifest?v=2"><link rel="icon" type="image/png" sizes="32x32" href="/icones/favicon-32.png?v=2"><link rel="icon" type="image/png" sizes="64x64" href="/icones/favicon-64.png?v=2"><link rel="apple-touch-icon" sizes="180x180" href="/icones/apple-touch-icon.png?v=2">' +
  '<meta name="robots" content="noindex"></head><body class="ap">';
function pagina() { return CABECA + fs.readFileSync(path.join(__dirname, 'publico', 'index.html'), 'utf8') + '</body></html>'; }
const PAGINA = pagina();
app.get('/', (req, res) => { res.set('Cache-Control', 'no-cache'); res.type('html').send(PAGINA); });
app.get('/manifest.webmanifest', (req, res) => res.type('application/manifest+json').send(JSON.stringify({
  name: 'Celeiro', short_name: 'Celeiro', start_url: '/', display: 'standalone', background_color: '#18181b', theme_color: '#000000', lang: 'pt-BR',
  icons: [
    { src: '/icones/icone-192.png?v=2', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icones/icone-512.png?v=2', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icones/icone-192-maskable.png?v=2', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
    { src: '/icones/icone-512-maskable.png?v=2', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
  ]
})));
/* Ícone no mesmo desenho do Ora et Labora (traço branco sobre fundo escuro). Os endereços antigos continuam respondendo com o ícone novo. */
const ICONES = path.join(__dirname, 'publico', 'icones');
const ICONES_ANTIGOS = { '/favicon.ico': 'favicon-64.png', '/apple-touch-icon.png': 'apple-touch-icon.png', '/apple-touch-icon-precomposed.png': 'apple-touch-icon.png',
  '/apple-touch-icon-escuro.png': 'apple-touch-icon.png', '/icone-escuro-192.png': 'icone-192.png', '/icone-escuro-512.png': 'icone-512.png' };
app.get(Object.keys(ICONES_ANTIGOS), (req, res) => { res.set('Cache-Control', 'public, max-age=86400'); res.sendFile(path.join(ICONES, ICONES_ANTIGOS[req.path])); });
app.use(express.static(path.join(__dirname, 'publico'), { index: false, maxAge: '7d' }));
app.get('/saude', (req, res) => res.type('text').send('ok'));
app.get('/diagnostico', (req, res) => {
  let arq = 'ainda não existe';
  try { const st = fs.statSync(ARQ); arq = (st.size / 1024).toFixed(1) + ' KB, gravado em ' + st.mtime.toISOString(); } catch (e) {}
  let teste = 'ok';
  try { const t = path.join(DADOS, '.teste-escrita'); fs.writeFileSync(t, String(Date.now())); fs.unlinkSync(t); } catch (e) { teste = 'FALHOU: ' + e.message; }
  let backups = [];
  try { backups = fs.readdirSync(BACKUPS).filter(f => f.endsWith('.json')).sort(); } catch (e) {}
  const ok = dadosPersistentes() && teste === 'ok' && !ultimoErroGravar;
  res.set('Cache-Control', 'no-store').type('text').send([
    'Celeiro · diagnóstico dos dados', '',
    ok ? 'RESULTADO: OK. Os dados ficam no disco e sobrevivem às atualizações.' : 'RESULTADO: PROBLEMA. Veja as linhas abaixo.', '',
    'Pasta dos dados ........ ' + DADOS,
    'Volume do Railway ...... ' + (process.env.RAILWAY_VOLUME_MOUNT_PATH || (NO_RAILWAY ? 'NENHUM ligado a este serviço' : 'não está no Railway')),
    'Disco separado do app .. ' + (discoSeparado() ? 'sim' : 'NÃO'),
    'Teste de escrita ....... ' + teste,
    'Última gravação ........ ' + (ultimoErroGravar ? 'ERRO: ' + ultimoErroGravar : ultimaGravacao ? new Date(ultimaGravacao).toISOString() : 'nenhuma desde que o servidor ligou'),
    'Arquivo celeiro.json ... ' + arq,
    'Dados criados em ....... ' + (db.criadoEm || '—'),
    'Contas ................. ' + db.usuarios.length,
    'Registros guardados .... ' + Object.keys(db.docs).length,
    'Leitura de prints ...... ' + (process.env.ANTHROPIC_API_KEY ? 'ligada (' + MODELO + ')' : 'desligada: falta ANTHROPIC_API_KEY'),
    'Cópias de segurança .... ' + (backups.length ? backups.length + ' (última: ' + backups[backups.length - 1] + ')' : 'nenhuma ainda'),
    'Histórico .............. ' + historico.resumo(),
    'Servidor ligado em ..... ' + INICIADO.toISOString()
  ].join('\n'));
});

/* Toda chamada que altera algo precisa do cabeçalho X-Celeiro (bloqueia formulários de outros sites). */
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); if (req.method !== 'GET' && req.get('X-Celeiro') !== '1') return res.status(403).json({ erro: 'Requisição recusada.' }); next(); });
function exigir(req, res, next) { const u = usuarioDe(req); if (!u) return res.status(401).json({ erro: 'Sua sessão terminou. Entre de novo.' }); req.u = u; historico.como(u, null, next); }
function exigirAdmin(req, res, next) { if (!req.u.admin) return res.status(403).json({ erro: 'Só o administrador pode fazer isso.' }); next(); }
const rota = fn => (req, res) => Promise.resolve().then(() => fn(req, res)).catch(e => { if (!(e instanceof Erro)) console.error(e); res.status(e.status || 500).json(Object.assign({ erro: e instanceof Erro ? e.message : 'Erro no servidor.' }, e.extra)); });

/* Leitura de prints (antes do leitor de JSON comum, que tem limite menor).
   O site manda UM print por vez (em pedaços, se for comprido). O modelo transcreve TODAS as linhas de movimentação,
   inclusive as que não são gasto, e o filtro é feito aqui: assim ele não pula linha enquanto decide o que ignorar. */
const TIPOS_LINHA = ['gasto', 'entrada', 'pagamento_fatura', 'estorno', 'saldo_ou_total', 'outro'];
const FERRAMENTA = {
  name: 'registrar_linhas',
  description: 'Registra todas as linhas de movimentação encontradas no print, na ordem em que aparecem.',
  input_schema: {
    type: 'object',
    properties: {
      linhas: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            tipo: { type: 'string', enum: TIPOS_LINHA, description: 'gasto = dinheiro que saiu numa compra, conta ou transferência para alguém; entrada = dinheiro que entrou; pagamento_fatura = pagamento da fatura do cartão; estorno = devolução; saldo_ou_total = linha de saldo, total ou subtotal; outro = qualquer outra linha com valor' },
            data: { type: 'string', description: 'AAAA-MM-DD' },
            descricao: { type: 'string', description: 'Curta, como aparece no print' },
            valor: { type: 'number', description: 'Valor positivo em reais' },
            forma: { type: 'string', enum: ['credito', 'debito', 'pix', 'boleto', 'dinheiro'] },
            caixinha: { type: ['string', 'null'], description: 'Só para gasto: id da caixinha mais provável, ou null se houver dúvida' },
            duvida: { type: 'string', description: 'Só para gasto com caixinha null: uma pergunta curta para o dono; senão vazio' }
          },
          required: ['tipo', 'data', 'descricao', 'valor', 'forma', 'caixinha', 'duvida']
        }
      },
      total_de_linhas_visiveis: { type: 'integer', description: 'Quantas linhas com valor em dinheiro aparecem no print ao todo (contando todas, de todos os pedaços, sem contar a sobreposição duas vezes)' }
    },
    required: ['linhas', 'total_de_linhas_visiveis']
  }
};
const MAX_PEDACOS = 40; /* o mesmo limite está no site (publico/index.html) */
app.post('/api/ler-print', exigir, express.json({ limit: '30mb' }), rota(async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) throw new Erro('A leitura de prints está desligada: falta a chave ANTHROPIC_API_KEY no Railway.');
  const imgs = Array.isArray(req.body.imagens) ? req.body.imagens : [];
  if (!imgs.length) throw new Erro('Nenhuma imagem recebida.');
  if (imgs.length > MAX_PEDACOS) throw new Erro('Esse print é comprido demais. Corte em dois e mande de novo.');
  const conteudo = imgs.map(i => {
    if (!/^image\/(jpeg|png|webp)$/.test(i.tipo) || typeof i.dados !== 'string') throw new Erro('Formato de imagem não aceito.');
    return { type: 'image', source: { type: 'base64', media_type: i.tipo, data: i.dados } };
  });
  const caixinhas = String(req.body.caixinhas || '').slice(0, 6000);
  const pedacos = imgs.length > 1;
  conteudo.push({ type: 'text', text:
    'Este é UM print de movimentações de uma família brasileira (extrato do banco, app do cartão, fatura, nota fiscal ou comprovante). Hoje é ' + hojeNoFuso() + '.\n' +
    (pedacos ? 'O print é comprido e veio em ' + imgs.length + ' pedaços, na ordem, de cima para baixo. Cada pedaço repete uns 80 px do fim do anterior: a linha que aparece cortada ou repetida nessa faixa é a mesma linha, conte uma vez só.\n' : '') +
    'Transcreva TODAS as linhas que têm valor em dinheiro, de cima para baixo, sem pular nenhuma, e diga o tipo de cada uma (gasto, entrada, pagamento_fatura, estorno, saldo_ou_total, outro). Não filtre nada: quem decide o que lançar é o sistema.\n' +
    'Duas linhas iguais (mesmo dia, mesma loja, mesmo valor) são duas compras: registre as duas. Compra parcelada aparece com o valor da parcela que está no print.\n' +
    'Se a imagem for um cupom ou nota fiscal de uma única compra (lista de produtos com "Valor a Pagar" ou "Total"), registre UMA linha de gasto: o valor total pago (depois dos descontos; nunca o valor entregue em dinheiro antes do troco), a data do cupom, o nome da loja e a forma de pagamento escrita no cupom. Os produtos e subtotais não viram linhas.\n' +
    'Caixinhas disponíveis (id: nome e o que entra nela):\n' + caixinhas + '\n\n' +
    'Para cada linha: data (se o ano não aparecer, use o mais provável perto de hoje; se o dia aparece num cabeçalho acima de várias linhas, use esse dia para todas elas), descrição curta, valor positivo, forma de pagamento (se não der para saber, "credito"). Para os gastos: a caixinha mais provável (ou null se não der para ter certeza) e, quando for null, uma pergunta curta em português, como "A compra na farmácia foi fralda ou remédio?".\n' +
    'Antes de chamar a ferramenta, confira: o número de linhas que você vai mandar é igual ao número de linhas com valor no print? Se faltou alguma, inclua.\n' +
    'Registre tudo chamando a ferramenta registrar_linhas uma única vez, sem texto antes ou depois.' });
  const ctl = new AbortController(); const tempo = setTimeout(() => ctl.abort(), 170000);
  res.on('close', () => { if (!res.writableEnded) ctl.abort(); });
  const comecou = Date.now();
  let lida;
  try {
    lida = await lerComClaude(conteudo, ctl);
    /* Contou mais linhas do que transcreveu: lê de novo uma vez e fica com a leitura mais completa */
    if (lida.contadas > lida.linhas.length && Date.now() - comecou < 80000) {
      const outra = await lerComClaude(conteudo, ctl).catch(() => null);
      if (outra && outra.linhas.length > lida.linhas.length) lida = outra;
    }
  } finally { clearTimeout(tempo); }
  res.json({
    gastos: lida.linhas.filter(l => l.tipo === 'gasto'),
    ignorados: lida.linhas.filter(l => l.tipo !== 'gasto'),
    contadas: lida.contadas
  });
}));
/* NÃO force a ferramenta (tool_choice 'tool' ou 'any'): o Sonnet 5.5 recusa com erro 400 e nenhum print é lido. O texto do pedido já manda usá-la.
   Uma leitura. Erro passageiro vai com "repetir" (e "espera", em segundos): o site tenta de novo sozinho */
async function lerComClaude(conteudo, ctl) {
  let r;
  try {
    r = await fetch(process.env.CELEIRO_ANTHROPIC_URL || 'https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODELO, max_tokens: 16000, tools: [FERRAMENTA], tool_choice: { type: 'auto' }, messages: [{ role: 'user', content: conteudo }] })
    });
  } catch (e) { throw new Erro(ctl.signal.aborted ? 'A leitura demorou demais. Tente de novo só com esse print.' : 'Não consegui falar com o Claude agora. Tente de novo.', 502, ctl.signal.aborted ? null : { repetir: true }); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error('[print] Anthropic respondeu ' + r.status + ': ' + JSON.stringify(j).slice(0, 400));
    if (r.status === 401 || r.status === 403) throw new Erro('A chave ANTHROPIC_API_KEY do Railway foi recusada. Confira a chave.', 502);
    if (r.status === 429) throw new Erro('Muitas leituras seguidas. Espere um pouco e tente de novo.', 429, { repetir: true, espera: Math.min(60, Number(r.headers.get('retry-after')) || 0) });
    if (r.status === 400 && /credit|billing/i.test(JSON.stringify(j))) throw new Erro('A conta da API da Anthropic está sem crédito.', 502);
    if (r.status === 404) throw new Erro('O modelo ' + MODELO + ' não está disponível nessa chave. Ajuste ANTHROPIC_MODELO no Railway.', 502);
    if (r.status === 400) throw new Erro('O Claude recusou o pedido do Celeiro. Se acontecer com todos os prints, é erro do app: avise o JARVIS.', 502);
    throw new Erro('O Claude não conseguiu ler o print agora. Tente de novo.', 502, r.status >= 500 ? { repetir: true } : null);
  }
  if (j.stop_reason === 'max_tokens') throw new Erro('Esse print tem linhas demais para uma leitura só. Corte em dois prints e mande de novo.', 502);
  /* O modelo responde chamando a ferramenta; se vier em texto com JSON (formato antigo ou novo), aceita também */
  const uso = (j.content || []).find(b => b.type === 'tool_use');
  let entrada = uso && uso.input ? uso.input : null;
  if (!entrada) {
    const texto = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
    const m = texto.match(/\{[\s\S]*\}/) || texto.match(/\[[\s\S]*\]/);
    try { const v = m ? JSON.parse(m[0]) : null; entrada = Array.isArray(v) ? { linhas: v } : (v || {}); } catch (e) { entrada = {}; }
    if (!entrada.linhas && !entrada.gastos) {
      console.error('[print] resposta sem linhas (' + j.stop_reason + '): ' + texto.slice(0, 300));
      throw new Erro('O Claude respondeu sem a lista de gastos.', 502, { repetir: true });
    }
  }
  let linhas = Array.isArray(entrada.linhas) ? entrada.linhas : (Array.isArray(entrada.gastos) ? entrada.gastos.map(g => Object.assign({ tipo: 'gasto' }, g)) : []);
  linhas = linhas.filter(l => l && Number(l.valor) > 0).map(l => Object.assign({}, l, { tipo: TIPOS_LINHA.includes(l.tipo) ? l.tipo : 'gasto' }));
  return { linhas, contadas: Number.isInteger(entrada.total_de_linhas_visiveis) ? entrada.total_de_linhas_visiveis : null };
}

app.use('/api', express.json({ limit: '8mb' }));

/* Conta */
app.get('/api/estado', (req, res) => {
  const u = usuarioDe(req);
  res.json({ primeiroAcesso: db.usuarios.length === 0, logado: !!u, usuario: u ? perfil(u) : null, semDisco: !dadosPersistentes(), vazio: !db.docs['config/geral'], print: !!process.env.ANTHROPIC_API_KEY });
});
app.post('/api/primeiro-acesso', rota((req, res) => {
  if (db.usuarios.length) throw new Erro('O administrador já foi criado. Entre com seu nome e senha.', 403);
  const u = { id: novoId('u'), nome: validarNome(req.body.nome), senha: hashSenha(validarSenha(req.body.senha)), admin: true, criado: new Date().toISOString() };
  db.usuarios.push(u); abrirSessao(req, res, u); gravar();
  res.json({ usuario: perfil(u) });
}));
app.post('/api/entrar', rota((req, res) => {
  limitarLogin(req);
  const u = db.usuarios.find(x => normNome(x.nome) === normNome(req.body.nome));
  if (!u || !senhaConfere(req.body.senha, u.senha)) { falhouLogin(req); throw new Erro('Nome ou senha incorretos.', 401); }
  tentativas.delete(req.ip || 'x');
  abrirSessao(req, res, u);
  res.json({ usuario: perfil(u) });
}));
app.post('/api/sair', (req, res) => {
  const t = cookies(req).celeiro_sessao; if (t && db.sessoes[t]) { delete db.sessoes[t]; gravar(); }
  res.set('Set-Cookie', 'celeiro_sessao=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
  res.json({ ok: true });
});
app.post('/api/senha', exigir, rota((req, res) => {
  if (!senhaConfere(req.body.atual, req.u.senha)) throw new Erro('A senha atual não confere.', 403);
  req.u.senha = hashSenha(validarSenha(req.body.nova));
  const atual = cookies(req).celeiro_sessao;
  for (const t in db.sessoes) if (db.sessoes[t].uid === req.u.id && t !== atual) delete db.sessoes[t];
  gravar(); res.json({ ok: true });
}));
app.get('/api/contas', exigir, (req, res) => res.json({ contas: db.usuarios.map(perfil) }));
app.post('/api/contas', exigir, exigirAdmin, rota((req, res) => {
  const nome = validarNome(req.body.nome);
  if (db.usuarios.some(u => normNome(u.nome) === normNome(nome))) throw new Erro('Já existe uma conta com esse nome.');
  db.usuarios.push({ id: novoId('u'), nome, senha: hashSenha(validarSenha(req.body.senha)), admin: !!req.body.admin, criado: new Date().toISOString() });
  gravar(); res.json({ contas: db.usuarios.map(perfil) });
}));
app.post('/api/contas/:id/senha', exigir, exigirAdmin, rota((req, res) => {
  const u = db.usuarios.find(x => x.id === req.params.id); if (!u) throw new Erro('Conta não encontrada.', 404);
  u.senha = hashSenha(validarSenha(req.body.senha));
  for (const t in db.sessoes) if (db.sessoes[t].uid === u.id) delete db.sessoes[t];
  gravar(); res.json({ ok: true });
}));
app.delete('/api/contas/:id', exigir, exigirAdmin, rota((req, res) => {
  if (req.params.id === req.u.id) throw new Erro('Você não pode apagar a sua própria conta.');
  db.usuarios = db.usuarios.filter(u => u.id !== req.params.id);
  for (const t in db.sessoes) if (db.sessoes[t].uid === req.params.id) delete db.sessoes[t];
  gravar(); res.json({ contas: db.usuarios.map(perfil) });
}));

/* Dados */
app.get('/api/dados', exigir, (req, res) => {
  const desde = Math.max(0, parseInt(req.query.desde, 10) || 0);
  const docs = {}, apagados = [];
  for (const p in db.docs) if (!desde || db.docs[p].s > desde) docs[p] = db.docs[p].d;
  if (desde) for (const p in db.apagados) if (db.apagados[p] > desde) apagados.push(p);
  res.json({ seq: db.seq, completo: !desde, docs, apagados });
});
app.get('/api/eventos', exigir, (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 4000\n\ndata: ' + db.seq + '\n\n');
  ouvintes.add(res);
  req.on('close', () => ouvintes.delete(res));
});
app.put('/api/doc/:col/:id', exigir, rota((req, res) => {
  const p = caminho(req.params.col, req.params.id);
  res.json({ seq: escrever(p, objeto(req.body.data), req.u.id) });
}));
app.patch('/api/doc/:col/:id', exigir, rota((req, res) => {
  const p = caminho(req.params.col, req.params.id);
  if (!db.docs[p]) throw new Erro('Esse registro não existe mais.', 404);
  const novo = mesclar(JSON.parse(JSON.stringify(db.docs[p].d)), objeto(req.body.data));
  res.json({ seq: escrever(p, novo, req.u.id) });
}));
app.delete('/api/doc/:col/:id', exigir, rota((req, res) => {
  const p = caminho(req.params.col, req.params.id);
  res.json({ seq: db.docs[p] ? escrever(p, null, req.u.id) : db.seq });
}));

/* Cópia dos dados */
app.get('/api/exportar', exigir, (req, res) => {
  const docs = {}; for (const p in db.docs) docs[p] = db.docs[p].d;
  res.set('Content-Disposition', 'attachment; filename="celeiro-dados-' + hojeNoFuso() + '.json"');
  res.type('application/json').send(JSON.stringify({ formato: 'celeiro-exportacao', versao: 1, exportadoEm: new Date().toISOString(), docs }, null, 1));
});
app.post('/api/importar', exigir, exigirAdmin, rota((req, res) => {
  const b = req.body || {};
  if (b.formato !== 'celeiro-exportacao' || !b.docs || typeof b.docs !== 'object') throw new Erro('Esse arquivo não é uma cópia do Celeiro.');
  if (Object.keys(db.docs).length && !b.substituir) throw new Erro('Já existem dados aqui. Confirme que quer substituir tudo.', 409);
  const novos = {};
  for (const p of Object.keys(b.docs)) { const [c, i, extra] = p.split('/'); if (extra !== undefined) throw new Erro('Registro inválido: ' + p); novos[caminho(c, i)] = objeto(b.docs[p]); }
  if (!novos['config/geral']) throw new Erro('O arquivo não traz o orçamento (config/geral).');
  if (Object.keys(db.docs).length) copiaDeSeguranca('antes-da-importacao-' + Date.now() + '.json');
  db.seq++;
  for (const p in db.docs) if (!novos[p]) db.apagados[p] = db.seq;
  db.docs = {};
  const em = new Date().toISOString();
  for (const p in novos) db.docs[p] = { d: novos[p], s: db.seq, em, por: req.u.id };
  gravar(); avisar();
  res.json({ ok: true, registros: Object.keys(novos).length });
}));

/* ---------- Porta do JARVIS: o assistente do Mac consulta o mês e lança gastos sem abrir a tela ----------
 * Liga com a variável JARVIS_TOKEN_SHA256 no Railway: a impressão digital (SHA-256, em hex) da chave que
 * fica só no Mac do JARVIS. Sem ela, nada disto existe. Os cálculos repetem as "Regras de cálculo" da tela.
 * Desde 13/12/2026 faz tudo o que a tela faz com os dados (veja "Acesso total" mais abaixo), menos contas,
 * senhas e importar/exportar. Quem pede a palavra-código para mexer em dinheiro é o lado do JARVIS. */
const JARVIS_SHA = String(process.env.JARVIS_TOKEN_SHA256 || '').trim().toLowerCase();
const JARVIS_HASH = /^[0-9a-f]{64}$/.test(JARVIS_SHA) ? Buffer.from(JARVIS_SHA, 'hex') : null;
function exigirJarvis(req, res, next) {
  if (!JARVIS_HASH) return res.status(404).type('text').send('Página não encontrada.');
  const m = /^Bearer (.+)$/.exec(req.get('Authorization') || '');
  if (!m || !crypto.timingSafeEqual(crypto.createHash('sha256').update(m[1]).digest(), JARVIS_HASH)) {
    try { limitarLogin(req); } catch (e) { return res.status(429).json({ erro: e.message }); }
    falhouLogin(req);
    return res.status(401).json({ erro: 'Chave do JARVIS inválida.' });
  }
  historico.como({ id: 'jarvis' }, 'porta', next);
}
function num(v) {
  if (typeof v === 'number') return v;
  let s = String(v || '').replace(/R\$|\s/g, '');
  if (s.indexOf(',') >= 0) s = s.replace(/\./g, '').replace(',', '.');
  const n = parseFloat(s); return isFinite(n) ? n : 0;
}
const soma = (l, f) => l.reduce((t, x) => t + f(x), 0);
const ymDe = iso => String(iso).slice(0, 7);
const pad = n => String(n).padStart(2, '0');
function addMes(ym, n) { let [y, m] = ym.split('-').map(Number); m += n; while (m > 12) { m -= 12; y++; } while (m < 1) { m += 12; y--; } return y + '-' + pad(m); }
const r2 = v => Math.round(v * 100) / 100;
function colecao(col, docs = db.docs) { const l = []; for (const p in docs) if (p.startsWith(col + '/')) l.push(Object.assign({}, docs[p].d, { id: p.slice(col.length + 1) })); return l; }
/* docs: os dados de agora ou os de uma cópia (fechamento do mês) */
function estadoCeleiro(docs = db.docs) {
  const cfg = (docs['config/geral'] || {}).d;
  if (!cfg) throw new Erro('O Celeiro ainda não tem orçamento.', 503);
  const lanc = colecao('lancamentos', docs).map(l => Object.assign(l, { valor: num(l.valor) })), movs = colecao('movimentos', docs).map(m => Object.assign(m, { valor: num(m.valor) }));
  const ideal = cfg.modo === 'ideal', valorItem = it => (ideal && it.ideal != null) ? num(it.ideal) : num(it.valor);
  const caixinhas = cfg.caixinhas || [], fundos = cfg.fundos || [];
  const lancDoMes = ym => lanc.filter(l => ymDe(l.data) === ym);
  const depositosNoMes = (f, ym) => soma(movs.filter(m => m.fundo === f && ymDe(m.data) === ym && m.valor > 0 && m.tipo !== 'ajuste'), m => m.valor);
  const prevCx = cx => soma(cx.itens || [], valorItem);
  const gastoCx = (cx, ym) => soma(lancDoMes(ym).filter(l => l.caixinha === cx.id), l => l.valor) + soma((cx.itens || []).filter(it => it.paraFundo), it => Math.min(depositosNoMes(it.paraFundo, ym), valorItem(it)));
  const acharCx = id => caixinhas.find(c => c.id === id);
  const fecha = num((cfg.cartao || {}).fecha) || 2, vence = num((cfg.cartao || {}).vence) || 9;
  const venctoDe = iso => { const p = iso.split('-').map(Number), ym = p[0] + '-' + pad(p[1]); return p[2] > fecha ? addMes(ym, 1) : ym; };
  return { docs, cfg, lanc, movs, caixinhas, fundos, lancDoMes, depositosNoMes, prevCx, gastoCx, acharCx, venctoDe, vence, saldoFundo: f => soma(movs.filter(m => m.fundo === f), m => m.valor) };
}
/* saiu = primeiro mês sem o cliente (a mesma regra da tela) */
const clienteNoMes = (c, ym) => c.ativo !== false && !(c.saiu && ym >= c.saiu);
function linhaLanc(l, e) { return { id: l.id, data: l.data, desc: l.desc || '', valor: r2(l.valor), forma: l.forma || '', caixinha: (e.acharCx(l.caixinha) || {}).nome || 'Sem caixinha', por: l.por || '' }; }
function acharCaixinha(e, nome) {
  const n = normNome(nome); if (!n) throw new Erro('Diga a caixinha do gasto.');
  let l = e.caixinhas.filter(c => normNome(c.nome) === n);
  if (!l.length && n.length >= 3) l = e.caixinhas.filter(c => normNome(c.nome).includes(n));
  if (l.length === 1) return l[0];
  throw new Erro(l.length ? 'Caixinha "' + nome + '" é ambígua: ' + l.map(c => c.nome).join(', ') + '.' : 'Caixinha "' + nome + '" não encontrada. Existem: ' + e.caixinhas.map(c => c.nome).join(', ') + '.', l.length ? 409 : 404);
}
const jarvis = express.Router();
jarvis.use(exigirJarvis);
jarvis.get('/contexto', rota((req, res) => {
  const e = estadoCeleiro();
  res.json({ hoje: hojeNoFuso(), modo: e.cfg.modo || 'real', caixinhas: e.caixinhas.map(c => c.nome), reservas: e.fundos.map(f => f.nome), formas: ['credito', 'debito', 'pix', 'boleto', 'dinheiro'] });
}));
jarvis.get('/clientes', rota((req, res) => {
  // Só leitura: clientes ativos da Crown com valor, dia de pagamento e situação no mês (para a cobrança mensal).
  const hoje = hojeNoFuso(), ym = /^\d{4}-\d{2}$/.test(req.query.mes || '') ? req.query.mes : ymDe(hoje);
  const receb = (db.docs['recebimentos/' + ym] || {}).d || { itens: {} };
  res.json({ hoje, mes: ym, clientes: colecao('clientes').filter(c => clienteNoMes(c, ym))
    .map(c => ({ nome: c.nome, valor: r2(num(c.valor)), dia: (parseInt(String(c.dia || '').replace(/\D/g, ''), 10) || null), tipo: c.tipo || null, grupo: c.grupo || null, situacao: (receb.itens || {})[c.id] || 'pendente' }))
    .sort((a, b) => (a.dia || 99) - (b.dia || 99) || String(a.nome).localeCompare(String(b.nome))) });
}));
jarvis.get('/resumo', rota((req, res) => {
  const e = estadoCeleiro(), hoje = hojeNoFuso(), ym = /^\d{4}-\d{2}$/.test(req.query.mes || '') ? req.query.mes : ymDe(hoje);
  const caixinhas = e.caixinhas.map(cx => { const p = e.prevCx(cx), g = e.gastoCx(cx, ym); return { nome: cx.nome, previsto: r2(p), gasto: r2(g), restante: r2(p - g), passou: p > 0 && g > p }; });
  const semCx = soma(e.lancDoMes(ym).filter(l => !e.acharCx(l.caixinha)), l => l.valor);
  const previsto = soma(caixinhas, c => c.previsto), gasto = soma(caixinhas, c => c.gasto) + semCx;
  const ajustes = colecao('ajustes'), ultimoAj = (tipo, ref) => ajustes.filter(a => a.tipo === tipo && a.ref === ref).sort((a, b) => String(b.em).localeCompare(String(a.em)))[0];
  const fat = faturaCel(e, cartaoCel(e.cfg).aPagar(hoje));   // a mesma conta da tela (valor informado + compras depois dele)
  const sCasa = ultimoAj('saldo', 'casa');
  const reservas = e.fundos.map(f => ({ nome: f.nome, saldo: r2(e.saldoFundo(f.id)), meta: num(f.meta) || null, mensal: num(f.mensal) || null,
    noMes: r2(soma(e.movs.filter(m => m.fundo === f.id && ymDe(m.data) === ym && m.tipo !== 'ajuste'), m => m.valor)), abaixoDoPiso: !!(f.piso && e.saldoFundo(f.id) < num(f.piso)) }));
  const receb = (db.docs['recebimentos/' + ym] || {}).d || { itens: {}, avulsos: [] };
  let fatPrev = 0, fatRec = 0, pendentes = [];
  colecao('clientes').filter(c => clienteNoMes(c, ym)).forEach(c => {
    const st = (receb.itens || {})[c.id] || 'pendente'; if (st === 'isento') return;
    fatPrev += num(c.valor); if (st === 'recebido') fatRec += num(c.valor); else pendentes.push({ nome: c.nome, valor: r2(num(c.valor)) });
  });
  (receb.avulsos || []).forEach(a => { fatPrev += num(a.valor); if (a.recebido) fatRec += num(a.valor); });
  res.json({ hoje, mes: ym, previsto: r2(previsto), gasto: r2(gasto), restante: r2(previsto - gasto), semCaixinha: r2(semCx),
    caixinhasPassaram: caixinhas.filter(c => c.passou).map(c => c.nome), caixinhas,
    fatura: { vencimento: fat.vencimento, valor: fat.total },
    saldoContaCasa: sCasa ? { valor: r2(num(sCasa.valor)), informadoEm: sCasa.data } : null,
    reservas, guardadoNoMes: r2(soma(reservas, f => f.noMes)), metaGuardar: r2(soma(e.fundos, f => num(f.mensal))),
    crown: { previsto: r2(fatPrev), recebido: r2(fatRec), aReceber: pendentes.sort((a, b) => b.valor - a.valor) },
    ultimos: e.lancDoMes(ym).sort((a, b) => String(b.data).localeCompare(String(a.data)) || String(b.criado || '').localeCompare(String(a.criado || ''))).slice(0, 8).map(l => linhaLanc(l, e)) });
}));
jarvis.get('/lancamentos', rota((req, res) => {
  const e = estadoCeleiro(), q = req.query, ym = /^\d{4}-\d{2}$/.test(q.mes || '') ? q.mes : ymDe(hojeNoFuso());
  let l = e.lancDoMes(ym);
  if (q.caixinha) { const cx = acharCaixinha(e, q.caixinha); l = l.filter(x => x.caixinha === cx.id); }
  if (q.busca) { const b = normNome(q.busca); l = l.filter(x => normNome(x.desc).includes(b)); }
  l.sort((a, b) => String(b.data).localeCompare(String(a.data)));
  const limite = Math.max(1, Math.min(300, parseInt(q.limite, 10) || 60));
  res.json({ mes: ym, total: l.length, soma: r2(soma(l, x => x.valor)), lancamentos: l.slice(0, limite).map(x => linhaLanc(x, e)) });
}));
jarvis.post('/lancamentos', rota((req, res) => {
  const e = estadoCeleiro(), b = req.body || {}, valor = num(b.valor);
  if (!(valor > 0) || valor > 1e6) throw new Erro('Valor do gasto inválido.');
  const data = b.data ? String(b.data) : hojeNoFuso();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new Erro('Data no formato AAAA-MM-DD.');
  const forma = String(b.forma || 'pix');
  if (!FORMAS.includes(forma)) throw new Erro('Forma: ' + FORMAS.join(', ') + '.');
  const cx = acharCaixinha(e, b.caixinha), desc = String(b.desc || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 140);
  const id = novoId('j'), p = caminho('lancamentos', id);
  escrever(p, { valor, data, desc, caixinha: cx.id, forma, criado: new Date().toISOString(), por: 'JARVIS' }, 'jarvis');
  const ym = ymDe(data), e2 = estadoCeleiro(), cx2 = e2.acharCx(cx.id), prev = e2.prevCx(cx2), gasto = e2.gastoCx(cx2, ym);
  res.json({ ok: true, lancamento: linhaLanc(Object.assign({ id }, db.docs[p].d), e2), caixinha: { nome: cx.nome, previsto: r2(prev), gasto: r2(gasto), restante: r2(prev - gasto) } });
}));
/* ── Acesso total pelo JARVIS (13/12/2026): o mesmo que a tela faz, nos mesmos documentos e do mesmo jeito.
   Lançamentos (corrigir e apagar), caixinhas e itens, reservas e movimentos, saldos e fatura informados,
   clientes e recebimentos, contas do mês. Tudo fica gravado com por 'jarvis' (e "JARVIS" no campo por/editadoPor
   que a tela mostra). Usuários, senhas e importar/exportar continuam só na tela. ── */
const FORMAS = ['credito', 'credito_empresa', 'debito', 'pix', 'boleto', 'dinheiro'];
const TIPOS_CLIENTE = ['trafego', 'trafego_post', 'post', 'outro'];
const STATUS_REC = ['pendente', 'recebido', 'isento'];
function uidCel() { return crypto.randomBytes(6).toString('base64url').replace(/[-_]/g, 'x').slice(0, 8).toLowerCase(); }
function textoCel(v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max); }
function dataCel(d) { d = String(d || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Erro('Data no formato AAAA-MM-DD.'); return d; }
function mesCel(m) { return /^\d{4}-\d{2}$/.test(m || '') ? m : ymDe(hojeNoFuso()); }
function valorCel(v, nome) { const n = num(v); if (!isFinite(n) || n < 0 || n > 1e7) throw new Erro((nome || 'Valor') + ' inválido.'); return r2(n); }
function cfgCopia() { const c = (db.docs['config/geral'] || {}).d; if (!c) throw new Erro('O Celeiro ainda não tem orçamento.', 503); return JSON.parse(JSON.stringify(c)); }
function gravarCfg(c) { escrever('config/geral', c, 'jarvis'); }
function acharPorNomeCel(lista, nome, oque) {
  const n = normNome(nome); if (!n) throw new Erro('Diga ' + oque + '.');
  let l = lista.filter(x => x.id === String(nome) || normNome(x.nome) === n);
  if (!l.length && n.length >= 3) l = lista.filter(x => normNome(x.nome).includes(n));
  if (l.length === 1) return l[0];
  throw new Erro(l.length ? oque + ' "' + nome + '" é ambíguo: ' + l.map(x => x.nome).join(', ') + '.' : oque + ' "' + nome + '" não encontrado. Existem: ' + lista.map(x => x.nome).join(', ') + '.', l.length ? 409 : 404);
}
function docOu404(col, id, oque) { const p = caminho(col, id); if (!db.docs[p]) throw new Erro(oque + ' não encontrado.', 404); return p; }
/* as mesmas contas da tela para a fatura e as contas do mês */
function diasNoMesCel(ym) { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
/* empresa = true: o cartão empresarial, pago pela conta da Crown (cfg.cartaoEmpresa) */
function cartaoCel(cfg, empresa) {
  const c = (empresa ? cfg.cartaoEmpresa : cfg.cartao) || {}, fecha = num(c.fecha) || (empresa ? 25 : 2), vence = num(c.vence) || (empresa ? 1 : 9), seguinte = vence <= fecha;
  const venctoDe = iso => { const p = String(iso).split('-').map(Number), ym = p[0] + '-' + pad(p[1]); const fech = p[2] > Math.min(fecha, diasNoMesCel(ym)) ? addMes(ym, 1) : ym; return seguinte ? addMes(fech, 1) : fech; };
  const periodo = ymV => { const ymF = seguinte ? addMes(ymV, -1) : ymV, ymI = addMes(ymF, -1); const d = new Date(ymI + '-' + pad(Math.min(fecha, diasNoMesCel(ymI))) + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return [d.toISOString().slice(0, 10), ymF + '-' + pad(Math.min(fecha, diasNoMesCel(ymF)))]; };
  const aPagar = hoje => { const ab = venctoDe(hoje), ant = addMes(ab, -1); return hoje <= ant + '-' + pad(vence) ? ant : ab; };
  return { venctoDe, periodo, aPagar, vence };
}
function ajustesDe(tipo, ref, docs) { return colecao('ajustes', docs).filter(a => a.tipo === tipo && (ref === undefined || a.ref === ref)).sort((a, b) => String(b.em).localeCompare(String(a.em))); }
function faturaCel(e, ymV, empresa) {
  const c = cartaoCel(e.cfg, empresa), compras = e.lanc.filter(l => l.forma === (empresa ? 'credito_empresa' : 'credito') && c.venctoDe(String(l.data)) === ymV), aj = ajustesDe('fatura', (empresa ? 'empresa@' : '') + ymV, e.docs)[0];
  const total = aj ? num(aj.valor) + soma(compras.filter(l => l.data > aj.data), l => l.valor) : soma(compras, l => l.valor);
  return { vencimento: ymV + '-' + pad(c.vence), periodo: c.periodo(ymV), compras, total: r2(total), informada: aj ? { valor: r2(num(aj.valor)), em: aj.data, por: aj.por || '' } : null };
}
function formaPadraoCel(cx, it) { return it.forma || (cx.tipo === 'fixa' ? 'boleto' : 'credito'); }
function ehContaCel(cx, it) { if (!it || it.paraFundo || !it.id) return false; return it.conta != null ? !!it.conta : (cx.tipo === 'fixa' && !/^credito/.test(formaPadraoCel(cx, it))); }
function contasDoMesCel(e, ym) {
  const marcas = ajustesDe('conta-paga'), r = [];
  e.caixinhas.forEach(cx => (cx.itens || []).forEach(it => {
    const v = (e.cfg.modo === 'ideal' && it.ideal != null) ? num(it.ideal) : num(it.valor);
    if (!ehContaCel(cx, it) || !(v > 0)) return;
    const o = it.id + '@' + ym, l = e.lanc.find(x => x.origem === o), mk = marcas.find(a => a.ref === o);
    r.push({ id: it.id, nome: it.nome, caixinha: cx.nome, valor: r2(v), forma: formaPadraoCel(cx, it), lancada: l ? linhaLanc(l, e) : null, marcadaPaga: !!mk, cx, it });
  }));
  return r;
}
function semInterno(c) { const o = Object.assign({}, c); delete o.cx; delete o.it; return o; }

/* Lançamentos: corrigir e apagar (a tela faz update e delete do mesmo documento) */
jarvis.patch('/lancamentos/:id', rota((req, res) => {
  const p = docOu404('lancamentos', req.params.id, 'Lançamento'), b = req.body || {}, e = estadoCeleiro(), antes = JSON.parse(JSON.stringify(db.docs[p].d)), l = JSON.parse(JSON.stringify(antes));
  const mudou = [];
  if (b.valor !== undefined) { const v = num(b.valor); if (!(v > 0) || v > 1e6) throw new Erro('Valor do gasto inválido.'); l.valor = v; mudou.push('valor'); }
  if (b.data !== undefined) { l.data = dataCel(b.data); mudou.push('data'); }
  if (b.desc !== undefined) { l.desc = textoCel(b.desc, 140); mudou.push('descrição'); }
  if (b.caixinha !== undefined) { l.caixinha = acharCaixinha(e, b.caixinha).id; mudou.push('caixinha'); }
  if (b.forma !== undefined) { if (!FORMAS.includes(b.forma)) throw new Erro('Forma: ' + FORMAS.join(', ') + '.'); l.forma = b.forma; mudou.push('forma'); }
  if (!mudou.length) throw new Erro('Nada para mudar. Campos: valor, data, desc, caixinha, forma.');
  if (l.origem && b.data !== undefined && ymDe(l.data) !== ymDe(antes.data)) l.origem = String(l.origem).split('@')[0] + '@' + ymDe(l.data);
  l.editadoPor = 'JARVIS'; l.editadoEm = new Date().toISOString();
  escrever(p, l, 'jarvis');
  const e2 = estadoCeleiro();
  res.json({ ok: true, mudou, antes: linhaLanc(Object.assign({ id: req.params.id }, antes, { valor: num(antes.valor) }), e2), lancamento: linhaLanc(Object.assign({ id: req.params.id }, l, { valor: num(l.valor) }), e2) });
}));
jarvis.delete('/lancamentos/:id', rota((req, res) => {
  const p = docOu404('lancamentos', req.params.id, 'Lançamento'), e = estadoCeleiro(), d = db.docs[p].d;
  const apagado = linhaLanc(Object.assign({ id: req.params.id }, d, { valor: num(d.valor) }), e);
  escrever(p, null, 'jarvis');
  res.json({ ok: true, apagado, dados: d });
}));
/* Contas do mês: o que falta pagar, o que já foi lançado; "Paguei" só marca (lembrete, sem valor) e "lançar fixas" lança as que faltam */
jarvis.get('/contas', rota((req, res) => {
  const e = estadoCeleiro(), ym = mesCel(req.query.mes), l = contasDoMesCel(e, ym).map(semInterno);
  res.json({ mes: ym, total: l.length, faltam: l.filter(c => !c.lancada && !c.marcadaPaga).length, contas: l });
}));
jarvis.post('/contas/paga', rota((req, res) => {
  const e = estadoCeleiro(), b = req.body || {}, ym = mesCel(b.mes), cs = contasDoMesCel(e, ym), c = acharPorNomeCel(cs, b.conta, 'Conta');
  const o = c.id + '@' + ym, marcas = ajustesDe('conta-paga', o);
  if (b.paga === false) marcas.forEach(a => escrever(caminho('ajustes', a.id), null, 'jarvis'));
  else if (!marcas.length) escrever(caminho('ajustes', novoId('j')), { tipo: 'conta-paga', ref: o, valor: 1, data: hojeNoFuso(), em: new Date().toISOString(), por: 'JARVIS' }, 'jarvis');
  res.json({ ok: true, conta: c.nome, mes: ym, marcadaPaga: b.paga !== false, lancada: !!c.lancada });
}));
jarvis.post('/contas/lancar-fixas', rota((req, res) => {
  const e = estadoCeleiro(), b = req.body || {}, ym = mesCel(b.mes), hoje = hojeNoFuso(), dia = ym === ymDe(hoje) ? hoje : ym + '-05', novos = [];
  contasDoMesCel(e, ym).filter(c => !c.lancada).forEach(c => {
    const id = novoId('j');
    escrever(caminho('lancamentos', id), { valor: c.valor, data: dia, desc: c.it.nome, caixinha: c.cx.id, forma: c.forma, origem: c.it.id + '@' + ym, criado: new Date().toISOString(), por: 'JARVIS' }, 'jarvis');
    novos.push({ id, conta: c.nome, valor: c.valor, caixinha: c.caixinha, forma: c.forma, data: dia });
  });
  res.json({ ok: true, mes: ym, lancadas: novos, soma: r2(soma(novos, x => x.valor)) });
}));
/* Caixinhas e os itens do previsto (config/geral, como a tela grava) */
function caixinhaResp(e, cx, ym) {
  const ideal = e.cfg.modo === 'ideal', p = e.prevCx(cx), g = e.gastoCx(cx, ym);
  return { id: cx.id, nome: cx.nome, tipo: cx.tipo === 'fixa' ? 'fixa' : 'variavel', semanal: !!cx.semanal, previsto: r2(p), gasto: r2(g), restante: r2(p - g),
    itens: (cx.itens || []).map(it => ({ id: it.id, nome: it.nome, valor: r2(num(it.valor)), ideal: it.ideal != null ? r2(num(it.ideal)) : null, conta: ehContaCel(cx, it),
      forma: it.paraFundo ? null : formaPadraoCel(cx, it), reserva: it.paraFundo ? ((e.fundos.find(f => f.id === it.paraFundo) || {}).nome || it.paraFundo) : null, nota: it.nota || '', vale: r2((ideal && it.ideal != null) ? num(it.ideal) : num(it.valor)) })) };
}
jarvis.get('/caixinhas', rota((req, res) => {
  const e = estadoCeleiro(), ym = mesCel(req.query.mes);
  res.json({ mes: ym, modo: e.cfg.modo || 'minimo', caixinhas: e.caixinhas.map(cx => caixinhaResp(e, cx, ym)) });
}));
function camposItem(it, b) {
  if (b.nome !== undefined) { it.nome = textoCel(b.nome, 80); if (!it.nome) throw new Erro('O item precisa de um nome.'); }
  if (b.valor !== undefined) it.valor = valorCel(b.valor, 'Valor');
  if (b.ideal !== undefined) it.ideal = (b.ideal === null || b.ideal === '') ? null : valorCel(b.ideal, 'Valor ideal');
  if (b.forma !== undefined) { if (!FORMAS.includes(b.forma)) throw new Erro('Forma: ' + FORMAS.join(', ') + '.'); it.forma = b.forma; }
  if (b.conta !== undefined) it.conta = !!b.conta;
  if (b.nota !== undefined) it.nota = textoCel(b.nota, 200);
}
jarvis.post('/caixinhas', rota((req, res) => {
  const c = cfgCopia(), b = req.body || {}, nome = textoCel(b.nome, 60);
  if (!nome) throw new Erro('A caixinha precisa de um nome.');
  if ((c.caixinhas || []).some(x => normNome(x.nome) === normNome(nome))) throw new Erro('Já existe a caixinha "' + nome + '".', 409);
  const cores = ['#3b6fd8', '#e5487a', '#2f9e6a', '#d9831f', '#8e6cf0', '#1f9bb5', '#b5651d', '#c0392b'];
  c.caixinhas = c.caixinhas || [];
  const cx = { id: uidCel(), nome, tipo: b.tipo === 'fixa' ? 'fixa' : 'variavel', cor: cores[c.caixinhas.length % cores.length], itens: [{ id: uidCel(), nome: textoCel(b.item, 80) || 'Valor do mês', valor: valorCel(b.valor || 0) }] };
  c.caixinhas.push(cx); gravarCfg(c);
  const e = estadoCeleiro(); res.json({ ok: true, caixinha: caixinhaResp(e, e.acharCx(cx.id), ymDe(hojeNoFuso())) });
}));
jarvis.patch('/caixinhas/:cx', rota((req, res) => {
  const c = cfgCopia(), b = req.body || {}, cx = acharPorNomeCel(c.caixinhas || [], req.params.cx, 'Caixinha');
  if (b.nome !== undefined) { cx.nome = textoCel(b.nome, 60); if (!cx.nome) throw new Erro('A caixinha precisa de um nome.'); }
  if (b.tipo !== undefined) cx.tipo = b.tipo === 'fixa' ? 'fixa' : 'variavel';
  if (b.semanal !== undefined) cx.semanal = !!b.semanal;
  gravarCfg(c);
  const e = estadoCeleiro(); res.json({ ok: true, caixinha: caixinhaResp(e, e.acharCx(cx.id), ymDe(hojeNoFuso())) });
}));
jarvis.delete('/caixinhas/:cx', rota((req, res) => {
  const c = cfgCopia(), cx = acharPorNomeCel(c.caixinhas || [], req.params.cx, 'Caixinha'), n = colecao('lancamentos').filter(l => l.caixinha === cx.id).length;
  c.caixinhas = c.caixinhas.filter(x => x.id !== cx.id); gravarCfg(c);
  res.json({ ok: true, apagada: cx.nome, gastosSemCaixinha: n, dados: cx });
}));
jarvis.post('/caixinhas/:cx/itens', rota((req, res) => {
  const c = cfgCopia(), b = req.body || {}, cx = acharPorNomeCel(c.caixinhas || [], req.params.cx, 'Caixinha'), it = { id: uidCel(), nome: '', valor: 0 };
  camposItem(it, Object.assign({ nome: '' }, b)); cx.itens = cx.itens || []; cx.itens.push(it); gravarCfg(c);
  const e = estadoCeleiro(); res.json({ ok: true, caixinha: caixinhaResp(e, e.acharCx(cx.id), ymDe(hojeNoFuso())) });
}));
jarvis.patch('/caixinhas/:cx/itens/:item', rota((req, res) => {
  const c = cfgCopia(), b = req.body || {}, cx = acharPorNomeCel(c.caixinhas || [], req.params.cx, 'Caixinha'), it = acharPorNomeCel(cx.itens || [], req.params.item, 'Item');
  const antes = Object.assign({}, it);
  camposItem(it, b);
  if (b.nome === undefined && b.valor === undefined && b.ideal === undefined && b.forma === undefined && b.conta === undefined && b.nota === undefined) throw new Erro('Nada para mudar. Campos: nome, valor, ideal, forma, conta, nota.');
  gravarCfg(c);
  const e = estadoCeleiro(); res.json({ ok: true, antes, caixinha: caixinhaResp(e, e.acharCx(cx.id), ymDe(hojeNoFuso())) });
}));
jarvis.delete('/caixinhas/:cx/itens/:item', rota((req, res) => {
  const c = cfgCopia(), cx = acharPorNomeCel(c.caixinhas || [], req.params.cx, 'Caixinha'), it = acharPorNomeCel(cx.itens || [], req.params.item, 'Item');
  cx.itens = cx.itens.filter(x => x.id !== it.id); gravarCfg(c);
  const e = estadoCeleiro(); res.json({ ok: true, apagado: it, caixinha: caixinhaResp(e, e.acharCx(cx.id), ymDe(hojeNoFuso())) });
}));
/* Reservas (fundos do config) e os movimentos delas: depositar, retirar, apagar movimento */
function reservaResp(e, f, ym) {
  const movs = e.movs.filter(m => m.fundo === f.id).sort((a, b) => String(b.data).localeCompare(String(a.data)));
  return { id: f.id, nome: f.nome, saldo: r2(e.saldoFundo(f.id)), meta: num(f.meta) || null, mensal: num(f.mensal) || null, piso: num(f.piso) || null,
    noMes: r2(soma(movs.filter(m => ymDe(m.data) === ym && m.tipo !== 'ajuste'), m => m.valor)), abaixoDoPiso: !!(f.piso && e.saldoFundo(f.id) < num(f.piso)),
    movimentos: movs.slice(0, 12).map(m => ({ id: m.id, data: m.data, valor: r2(m.valor), nota: m.nota || '', ajuste: m.tipo === 'ajuste' })) };
}
jarvis.get('/reservas', rota((req, res) => {
  const e = estadoCeleiro(), ym = mesCel(req.query.mes);
  res.json({ mes: ym, reservas: e.fundos.map(f => reservaResp(e, f, ym)) });
}));
jarvis.post('/reservas', rota((req, res) => {
  const c = cfgCopia(), b = req.body || {}, nome = textoCel(b.nome, 60);
  if (!nome) throw new Erro('A reserva precisa de um nome.');
  c.fundos = c.fundos || [];
  if (c.fundos.some(x => normNome(x.nome) === normNome(nome))) throw new Erro('Já existe a reserva "' + nome + '".', 409);
  const f = { id: uidCel(), nome, tipo: 'projeto', meta: valorCel(b.meta || 0, 'Meta'), mensal: valorCel(b.mensal || 0, 'Valor por mês') };
  c.fundos.push(f); gravarCfg(c);
  const e = estadoCeleiro(); res.json({ ok: true, reserva: reservaResp(e, f, ymDe(hojeNoFuso())) });
}));
jarvis.patch('/reservas/:fundo', rota((req, res) => {
  const c = cfgCopia(), b = req.body || {}, f = acharPorNomeCel(c.fundos || [], req.params.fundo, 'Reserva');
  if (b.nome !== undefined) { f.nome = textoCel(b.nome, 60); if (!f.nome) throw new Erro('A reserva precisa de um nome.'); }
  ['meta', 'mensal', 'piso'].forEach(k => { if (b[k] !== undefined) f[k] = valorCel(b[k] || 0, k); });
  gravarCfg(c);
  const e = estadoCeleiro(); res.json({ ok: true, reserva: reservaResp(e, e.fundos.find(x => x.id === f.id), ymDe(hojeNoFuso())) });
}));
jarvis.post('/reservas/:fundo/movimentos', rota((req, res) => {
  const e = estadoCeleiro(), b = req.body || {}, f = acharPorNomeCel(e.fundos, req.params.fundo, 'Reserva'), v = num(b.valor);
  if (!v || Math.abs(v) > 1e7) throw new Erro('Valor inválido: positivo deposita, negativo retira.');
  if (v < 0 && -v > e.saldoFundo(f.id) + 0.001) throw new Erro('Não há esse valor em ' + f.nome + ' (saldo ' + r2(e.saldoFundo(f.id)) + ').');
  escrever(caminho('movimentos', novoId('j')), { fundo: f.id, valor: r2(v), data: b.data ? dataCel(b.data) : hojeNoFuso(), nota: textoCel(b.nota, 140), por: 'JARVIS' }, 'jarvis');
  const e2 = estadoCeleiro(); res.json({ ok: true, reserva: reservaResp(e2, f, ymDe(hojeNoFuso())) });
}));
jarvis.delete('/movimentos/:id', rota((req, res) => {
  const p = docOu404('movimentos', req.params.id, 'Movimento'), d = db.docs[p].d;
  escrever(p, null, 'jarvis');
  res.json({ ok: true, apagado: Object.assign({ id: req.params.id }, d) });
}));
/* Saldos, fatura informada, custos e pró-labore: a tela guarda um "ajuste" novo a cada vez (o mais recente vale) */
jarvis.get('/saldos', rota((req, res) => {
  const hoje = hojeNoFuso(), ult = (t, r) => { const a = ajustesDe(t, r)[0]; return a ? { valor: r2(num(a.valor)), data: a.data, por: a.por || '', id: a.id } : null; };
  res.json({ hoje, casa: ult('saldo', 'casa'), crown: ult('saldo', 'crown'), custosDoMes: ult('custos', ymDe(hoje)), proLaboreRecebido: !!((ajustesDe('prolabore', ymDe(hoje))[0] || {}).valor === 1) });
}));
jarvis.post('/saldos', rota((req, res) => {
  const b = req.body || {}, hoje = hojeNoFuso(), em = new Date().toISOString(), tipo = String(b.tipo || 'saldo');
  let doc;
  if (tipo === 'saldo') {
    const ref = b.ref === 'crown' ? 'crown' : b.ref === 'casa' ? 'casa' : null; if (!ref) throw new Erro('Saldo de quê? ref: casa ou crown.');
    let valor;
    if (b.confirmar) { const u = ajustesDe('saldo', ref)[0]; if (!u) throw new Erro('Ainda não há saldo da ' + ref + ' para confirmar.', 404); valor = num(u.valor); }
    else { valor = num(b.valor); if (!isFinite(valor) || Math.abs(valor) > 1e8) throw new Erro('Valor inválido.'); }
    doc = { tipo: 'saldo', ref, valor: r2(valor), data: hoje, em, por: 'JARVIS' };
  } else if (tipo === 'fatura') {
    const empresa = b.cartao === 'empresa', e = estadoCeleiro(), ymV = /^\d{4}-\d{2}$/.test(b.ref || '') ? b.ref : cartaoCel(e.cfg, empresa).aPagar(hoje), valor = valorCel(b.valor, 'Valor da fatura');
    const compras = soma(faturaCel(e, ymV, empresa).compras, l => l.valor);
    doc = { tipo: 'fatura', ref: (empresa ? 'empresa@' : '') + ymV, valor, diferenca: r2(valor - compras), data: hoje, em, por: 'JARVIS' };
  } else if (tipo === 'custos') doc = { tipo: 'custos', ref: ymDe(hoje), valor: valorCel(b.valor, 'Custos'), data: hoje, em, por: 'JARVIS' };
  else if (tipo === 'prolabore') doc = { tipo: 'prolabore', ref: ymDe(hoje), valor: b.recebido === false || b.valor === 0 ? 0 : 1, data: hoje, em, por: 'JARVIS' };
  else throw new Erro('Tipo: saldo, fatura, custos ou prolabore.');
  const id = novoId('j'); escrever(caminho('ajustes', id), doc, 'jarvis');
  res.json({ ok: true, ajuste: Object.assign({ id }, doc) });
}));
jarvis.delete('/ajustes/:id', rota((req, res) => {
  const p = docOu404('ajustes', req.params.id, 'Ajuste'), d = db.docs[p].d;
  escrever(p, null, 'jarvis');
  res.json({ ok: true, apagado: Object.assign({ id: req.params.id }, d) });
}));
jarvis.get('/fatura', rota((req, res) => {
  const empresa = req.query.cartao === 'empresa', e = estadoCeleiro(), c = cartaoCel(e.cfg, empresa), ymV = /^\d{4}-\d{2}$/.test(req.query.vencimento || '') ? req.query.vencimento : c.aPagar(hojeNoFuso()), f = faturaCel(e, ymV, empresa);
  res.json(Object.assign({}, f, { compras: f.compras.sort((a, b) => String(b.data).localeCompare(String(a.data))).map(l => linhaLanc(l, e)), somaCompras: r2(soma(f.compras, l => l.valor)),
    proxima: faturaCel(e, addMes(ymV, 1), empresa).total }));
}));
/* Clientes da Crown e os recebimentos do mês (recebimentos/AAAA-MM, como a tela grava) */
function clienteDoc(nome, todos) { const l = colecao('clientes').filter(c => todos || c.ativo !== false); return acharPorNomeCel(l, nome, 'Cliente'); }
function recebDoMes(ym) { const r = JSON.parse(JSON.stringify((db.docs['recebimentos/' + ym] || {}).d || {})); r.itens = r.itens || {}; r.avulsos = r.avulsos || []; return r; }
jarvis.post('/clientes', rota((req, res) => {
  const b = req.body || {}, nome = textoCel(b.nome, 80); if (!nome) throw new Erro('O cliente precisa de um nome.');
  const tipo = TIPOS_CLIENTE.includes(b.tipo) ? b.tipo : 'trafego', dia = parseInt(String(b.dia || '').replace(/\D/g, ''), 10);
  const id = novoId('j'), d = { nome, valor: valorCel(b.valor || 0), dia: dia >= 1 && dia <= 31 ? dia : null, tipo, grupo: tipo === 'outro' ? 'outros' : 'agencia', ativo: true, por: 'JARVIS' };
  escrever(caminho('clientes', id), d, 'jarvis');
  res.json({ ok: true, cliente: Object.assign({ id }, d) });
}));
jarvis.patch('/clientes/:cliente', rota((req, res) => {
  const b = req.body || {}, c = clienteDoc(req.params.cliente, true), p = caminho('clientes', c.id), d = JSON.parse(JSON.stringify(db.docs[p].d)), antes = Object.assign({}, d);
  if (b.nome !== undefined) { d.nome = textoCel(b.nome, 80); if (!d.nome) throw new Erro('O cliente precisa de um nome.'); }
  if (b.valor !== undefined) d.valor = valorCel(b.valor);
  if (b.dia !== undefined) { const n = parseInt(String(b.dia || '').replace(/\D/g, ''), 10); d.dia = n >= 1 && n <= 31 ? n : null; }
  if (b.tipo !== undefined) { if (!TIPOS_CLIENTE.includes(b.tipo)) throw new Erro('Tipo: ' + TIPOS_CLIENTE.join(', ') + '.'); d.tipo = b.tipo; d.grupo = b.tipo === 'outro' ? 'outros' : 'agencia'; }
  if (b.ativo !== undefined) { d.ativo = !!b.ativo; if (d.ativo) d.saiu = null; }
  if (b.saiu !== undefined) { if (b.saiu && !/^\d{4}-\d{2}$/.test(b.saiu)) throw new Erro('Mês da saída no formato AAAA-MM.'); d.saiu = b.saiu || null; d.ativo = true; }
  escrever(p, d, 'jarvis');
  res.json({ ok: true, antes, cliente: Object.assign({ id: c.id }, d) });
}));
jarvis.post('/recebimentos', rota((req, res) => {
  const b = req.body || {}, ym = mesCel(b.mes), rb = recebDoMes(ym), agora = new Date().toISOString();
  if (b.cliente) {
    const c = clienteDoc(b.cliente, true), st = String(b.situacao || 'recebido');
    if (!STATUS_REC.includes(st)) throw new Erro('Situação: ' + STATUS_REC.join(', ') + '.');
    rb.itens[c.id] = st; rb.quando = rb.quando || {};
    if (st === 'recebido') rb.quando[c.id] = agora; else delete rb.quando[c.id];
    escrever('recebimentos/' + ym, rb, 'jarvis');
    return res.json({ ok: true, mes: ym, cliente: c.nome, situacao: st });
  }
  if (b.avulso !== undefined) {   // entrada avulsa: criar (desc + valor), marcar recebida ou apagar
    const i = rb.avulsos.findIndex(a => a.id === String(b.avulso) || normNome(a.desc) === normNome(b.avulso));
    if (b.apagar) { if (i < 0) throw new Erro('Entrada avulsa não encontrada.', 404); const a = rb.avulsos.splice(i, 1)[0]; escrever('recebimentos/' + ym, rb, 'jarvis'); return res.json({ ok: true, mes: ym, apagado: a }); }
    let a = rb.avulsos[i];
    if (!a) { if (b.valor === undefined) throw new Erro('Entrada avulsa nova precisa de valor.'); a = { id: uidCel(), desc: textoCel(b.avulso, 120), valor: valorCel(b.valor), recebido: false }; rb.avulsos.push(a); }
    else if (b.valor !== undefined) a.valor = valorCel(b.valor);
    if (b.recebido !== undefined) { a.recebido = !!b.recebido; if (a.recebido) a.em = agora; else delete a.em; }
    escrever('recebimentos/' + ym, rb, 'jarvis');
    return res.json({ ok: true, mes: ym, avulso: a });
  }
  throw new Erro('Diga o cliente (com situacao) ou a entrada avulsa.');
}));
jarvis.get('/recebimentos', rota((req, res) => {
  const ym = mesCel(req.query.mes), rb = recebDoMes(ym);
  const cs = colecao('clientes').map(c => ({ id: c.id, nome: c.nome, valor: r2(num(c.valor)), dia: c.dia || null, tipo: c.tipo || null, ativo: c.ativo !== false, situacao: rb.itens[c.id] || 'pendente', recebidoEm: (rb.quando || {})[c.id] || null }))
    .sort((a, b) => (b.ativo - a.ativo) || (a.dia || 99) - (b.dia || 99) || String(a.nome).localeCompare(String(b.nome)));
  res.json({ mes: ym, clientes: cs, avulsos: rb.avulsos });
}));
const PODE = () => () => true;
/* Registro permanente (historico.js): mudanças por período, um mês inteiro, e as cópias guardadas por mês */
const mesOk = m => { if (!/^\d{4}-\d{2}$/.test(m || '')) throw new Erro('Mês no formato AAAA-MM.'); return m; };
jarvis.get('/historico', rota((req, res) => {
  const q = req.query, todos = historico.meses(), de = String(q.de || ''), ate = String(q.ate || ''), busca = normNome(q.busca), limite = Math.max(1, Math.min(5000, parseInt(q.limite, 10) || 200));
  const dia = l => l.dia || new Intl.DateTimeFormat('en-CA', { timeZone: FUSO }).format(new Date(l.em));
  let l = [];
  for (const ym of todos) if ((!de || ym >= de.slice(0, 7)) && (!ate || ym <= ate.slice(0, 7))) l = l.concat(historico.lerMes(ym, PODE(req)));
  l = l.filter(x => (!de || dia(x) >= de) && (!ate || dia(x) <= ate) && (!q.item || x.item.startsWith(String(q.item))) && (!q.acao || x.acao === q.acao) && (!busca || normNome(JSON.stringify(x)).includes(busca)));
  res.json({ meses: todos, total: l.length, mudancas: l.slice(-limite) });
}));
jarvis.get('/historico/:mes', rota((req, res) => res.json({ mes: req.params.mes, mudancas: historico.lerMes(mesOk(req.params.mes), PODE(req)) })));
jarvis.get('/fechamentos/:mes', rota((req, res) => {
  const arq = path.join(historico.MENSAL, 'fechamento-' + mesOk(req.params.mes) + '.json');
  if (!fs.existsSync(arq)) throw new Erro('Não há fechamento de ' + req.params.mes + '.', 404);
  res.json(JSON.parse(fs.readFileSync(arq, 'utf8')));
}));
jarvis.get('/mensais', rota((req, res) => res.json({ copias: historico.mensais() })));
jarvis.get('/mensais/:nome', rota((req, res) => {
  if (!historico.mensais().includes(req.params.nome)) throw new Erro('Cópia não encontrada.', 404);
  res.json(JSON.parse(fs.readFileSync(path.join(historico.MENSAL, req.params.nome), 'utf8')));
}));
/* Foto do mês que terminou, como ele estava na virada: orçamento, gasto, clientes, custos, saldos, faturas e reservas.
   Mudar um valor depois não altera a foto. Gasto lançado com atraso não está nela: para isso, os lançamentos */
function fecharMes(b, ym) {
  const e = estadoCeleiro(b.docs), ideal = e.cfg.modo === 'ideal', receb = (b.docs['recebimentos/' + ym] || {}).d || {}, itens = receb.itens || {}, avulsos = receb.avulsos || [];
  const ult = (t, r) => { const a = ajustesDe(t, r, b.docs)[0]; return a ? { valor: r2(num(a.valor)), informadoEm: a.data } : null; };
  const caixinhas = e.caixinhas.map(cx => ({ id: cx.id, nome: cx.nome, tipo: cx.tipo, previsto: r2(e.prevCx(cx)), gasto: r2(e.gastoCx(cx, ym)),
    itens: (cx.itens || []).map(it => ({ nome: it.nome, valor: r2((ideal && it.ideal != null) ? num(it.ideal) : num(it.valor)), forma: it.paraFundo ? null : formaPadraoCel(cx, it) })) }));
  const clientes = colecao('clientes', b.docs).filter(c => clienteNoMes(c, ym)).map(c => ({ id: c.id, nome: c.nome, valor: r2(num(c.valor)), dia: c.dia || null, tipo: c.tipo || null, situacao: itens[c.id] || 'pendente' }));
  const cobrados = clientes.filter(c => c.situacao !== 'isento'), fatura = emp => { const f = faturaCel(e, ym, emp); return { vencimento: f.vencimento, total: f.total }; };
  return { mes: ym, feitoEm: new Date().toISOString(), modo: e.cfg.modo || 'minimo',
    casa: { previsto: r2(soma(caixinhas, c => c.previsto)), gasto: r2(soma(e.lancDoMes(ym), l => l.valor)), caixinhas },
    crown: { previsto: r2(soma(cobrados, c => c.valor) + soma(avulsos, a => num(a.valor))), recebido: r2(soma(cobrados.filter(c => c.situacao === 'recebido'), c => c.valor) + soma(avulsos.filter(a => a.recebido), a => num(a.valor))),
      clientes, avulsos, custos: (e.cfg.custosEmpresa || []).map(c => ({ nome: c.nome, valor: r2(num(c.valor)), cartao: !!c.cartao })), totalCustos: r2(soma(e.cfg.custosEmpresa || [], c => num(c.valor))) },
    faturas: { pessoal: fatura(false), empresarial: fatura(true) }, saldos: { casa: ult('saldo', 'casa'), crown: ult('saldo', 'crown') },
    reservas: e.fundos.map(f => ({ nome: f.nome, saldo: r2(e.saldoFundo(f.id)), meta: num(f.meta) || null })), contasFuturas: e.cfg.futuras || [] };
}
app.use('/api/jarvis', jarvis);

app.use((req, res) => res.status(404).type('text').send('Página não encontrada.'));

/* Senha esquecida do administrador: com CELEIRO_SENHA_TEMPORARIA no Railway, a senha do administrador vira essa, uma única vez.
   Depois de entrar, troque a senha em Ajustes → Sua conta e apague a variável. */
(function senhaTemporaria() {
  const t = process.env.CELEIRO_SENHA_TEMPORARIA; if (!t) return;
  const marca = crypto.createHash('sha256').update(t).digest('hex');
  if (db.senhaTemporariaAplicada === marca) { console.log('Senha temporária já usada antes; apague CELEIRO_SENHA_TEMPORARIA do Railway.'); return; }
  const adm = db.usuarios.find(u => u.admin); if (!adm) return;
  try { adm.senha = hashSenha(validarSenha(t)); } catch (e) { console.error('CELEIRO_SENHA_TEMPORARIA inválida:', e.message); return; }
  db.senhaTemporariaAplicada = marca; gravarAgora();
  console.log('Senha temporária aplicada à conta do administrador "' + adm.nome + '".');
})();
app.listen(PORTA, () => {
  console.log('Celeiro rodando na porta ' + PORTA + ' · dados em ' + DADOS + (dadosPersistentes() ? '' : ' (ATENÇÃO: sem disco; os dados somem a cada atualização)') + ' · prints: ' + (process.env.ANTHROPIC_API_KEY ? MODELO : 'desligado'));
});
