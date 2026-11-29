// Worker: serve os arquivos estáticos, trata o formulário de contato e entrega os preços.
// POST /api/contact -> envia e-mail pelo Resend (do próprio domínio),
// autenticado, direto para joao@mpsalimentos.com.
// GET /api/precos -> preços da página Pedidos, editados pelo João no admin do portal
// (pedidos.mpsalimentos.com, doc config/site do Firestore). Fica 60 s no cache da
// Cloudflare: cada visita NÃO vira uma leitura no banco (protege a cota grátis).
// POST /api/pedido-email -> avisa o João por e-mail de um pedido novo do portal. O portal manda só o
// número do pedido e o login do cliente; o pedido é lido do banco com esse login (as regras do
// Firestore barram pedido de outra pessoa), o destinatário é fixo e cada pedido gera um e-mail só.
// Demais rotas -> assets.

const PRECOS_DOC = 'https://firestore.googleapis.com/v1/projects/sistema-chocolate/databases/(default)/documents/config/site';
const PEDIDOS_COL = 'https://firestore.googleapis.com/v1/projects/sistema-chocolate/databases/(default)/documents/pedidos/';
const PORTAIS = ['https://pedidos.mpsalimentos.com', 'https://sistema-chocolate.web.app'];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/contact' && request.method === 'POST') {
      return handleContact(request, env);
    }
    if (url.pathname === '/api/precos' && request.method === 'GET') {
      return handlePrecos(request, env, ctx);
    }
    if (url.pathname === '/api/pedido-email') {
      return handlePedidoEmail(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};

// Converte um valor do Firestore REST ({stringValue}, {integerValue}, {mapValue}...) em JS.
function fsVal(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('mapValue' in v) {
    var o = {}, f = v.mapValue.fields || {};
    for (var k in f) o[k] = fsVal(f[k]);
    return o;
  }
  return null;
}

function precoOk(n) { return typeof n === 'number' && isFinite(n) && n > 0 && n < 1e6; }

function unOk(n) { return Number.isInteger(n) && n > 0 && n < 1e5; }

function precoLimpo(c) {
  if (!c || !precoOk(c.por)) return null;
  return { de: precoOk(c.de) && c.de > c.por ? c.de : null, por: c.por };
}

var SABORES = ['branco', 'leite', 'amargo'];

// Doc atual: { selo, un: {media, grande}, sabores: {branco|leite|amargo: {media|grande: {de, por}}} }.
// Doc antigo: { selo, caixas: {media|grande: {un, de, por}} } -> mesmo preço nos três sabores.
function precosDoDoc(d) {
  var velho = d.caixas || {};
  var un = d.un || { media: velho.media && velho.media.un, grande: velho.grande && velho.grande.un };
  if (!unOk(un.media) || !unOk(un.grande)) return null;
  var sabores = {};
  for (var i = 0; i < SABORES.length; i++) {
    var s = SABORES[i], fonte = (d.sabores && d.sabores[s]) || velho;
    var m = precoLimpo(fonte.media), g = precoLimpo(fonte.grande);
    if (!m || !g) return null;
    sabores[s] = { media: m, grande: g };
  }
  return { un: { media: un.media, grande: un.grande }, sabores: sabores };
}

async function handlePrecos(request, env, ctx) {
  var cache = caches.default;
  var chave = new Request(new URL('/api/precos', request.url).toString());
  try {
    var hit = await cache.match(chave);
    if (hit) return hit;
  } catch (e) { /* cache indisponível: segue para o banco */ }
  try {
    var r = await fetch(env.PRECOS_DOC || PRECOS_DOC);
    if (!r.ok) throw new Error('firestore ' + r.status);
    var d = fsVal({ mapValue: { fields: (await r.json()).fields || {} } });
    var p = precosDoDoc(d);
    if (!p) throw new Error('dados incompletos');
    var selo = typeof d.selo === 'string' ? d.selo.trim().slice(0, 30) : '';
    var resp = new Response(JSON.stringify({ selo: selo, un: p.un, sabores: p.sabores }), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
    });
    ctx.waitUntil(cache.put(chave, resp.clone()).catch(function () {}));
    return resp;
  } catch (e) {
    // Sem resposta boa: a página mantém os valores escritos no HTML.
    return json({ ok: false }, 503);
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

// ---------- E-mail de pedido novo ----------
function brl(n) { return 'R$ ' + Number(n).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.'); }
function dataBR(s) { return String(s || '').split('-').reverse().join('/'); }
// Uma linha só, sem caracteres de controle (o assunto não aceita quebra de linha).
function linha(s) { return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim(); }

function emailDoPedido(p) {
  var c = p.cliente || {}, e = p.entrega || {}, nf = p.nf || {};
  var itens = [], total = 0, trufas = 0;
  Object.keys(p.qtd || {}).sort().forEach(function (k) {
    var i = k.lastIndexOf('_'), pid = k.slice(0, i), un = Number(k.slice(i + 1));
    var q = Number(p.qtd[k]), preco = Number((p.precos || {})[k]), info = (p.info || {})[pid] || {};
    total += q * preco; trufas += q * un;
    itens.push(q + ' cx de ' + un + ' · ' + linha(info.nome || pid) + ' · ' + brl(preco) + ' a caixa · ' + brl(q * preco));
  });
  var end = e.tipo === 'outro' ? e : c;
  var endereco = linha(end.rua) + ', ' + linha(end.num) + (end.comp ? ' ' + linha(end.comp) : '') + ' · ' +
    linha(end.bairro) + ' · ' + linha(end.cidade) + '/' + linha(end.uf) + ' · CEP ' + linha(end.cep);
  var campos = [
    ['Cliente', linha(c.fantasia) + ' (' + linha(c.razao) + ')'],
    ['CNPJ da nota', linha(nf.cnpj || c.cnpj) + ' · ' + linha(nf.razao || c.razao)],
    ['Contato', linha(c.resp) + ' · WhatsApp ' + linha(c.whats) + ' · ' + linha(c.email)],
    ['Entrega prevista', dataBR(p.delivery)],
    [e.tipo === 'outro' ? 'Entregar em outro endereço' : 'Entregar no endereço do cadastro', endereco],
  ];
  if (e.tipo === 'outro') campos.push(['Quem recebe', linha(e.resp) + ' · ' + linha(e.tel)]);
  if (p.obs) campos.push(['Observações', String(p.obs)]);
  var tot = brl(total) + ' · ' + trufas + ' trufas';
  var link = 'https://pedidos.mpsalimentos.com';
  return {
    subject: 'Novo pedido #' + p.id + ' · ' + linha(c.fantasia).slice(0, 80) + ' · ' + brl(total),
    text: 'Pedido #' + p.id + '\n\n' + itens.join('\n') + '\nTotal: ' + tot + '\n\n' +
      campos.map(function (f) { return f[0] + ': ' + f[1]; }).join('\n') + '\n\nAbrir o portal: ' + link,
    html: '<h2>Novo pedido #' + p.id + '</h2><ul>' +
      itens.map(function (t) { return '<li>' + escapeHtml(t) + '</li>'; }).join('') + '</ul>' +
      '<p><strong>Total: ' + escapeHtml(tot) + '</strong></p>' +
      campos.map(function (f) { return '<p><strong>' + escapeHtml(f[0]) + ':</strong> ' + escapeHtml(f[1]).replace(/\n/g, '<br>') + '</p>'; }).join('') +
      '<p><a href="' + link + '">Abrir o portal de pedidos</a></p>',
  };
}

async function handlePedidoEmail(request, env) {
  var origem = request.headers.get('Origin');
  var cors = { 'Vary': 'Origin' };
  if (PORTAIS.concat(env.PORTAL_LOCAL || []).indexOf(origem) >= 0) cors['Access-Control-Allow-Origin'] = origem;
  function resp(obj, status) {
    var r = json(obj, status);
    for (var k in cors) r.headers.set(k, cors[k]);
    return r;
  }
  if (request.method === 'OPTIONS') {
    cors['Access-Control-Allow-Methods'] = 'POST';
    cors['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    cors['Access-Control-Max-Age'] = '86400';
    return new Response(null, { status: 204, headers: cors });
  }
  if (request.method !== 'POST') return resp({ ok: false }, 405);
  try {
    if (!env.RESEND_API_KEY) return resp({ ok: false, error: 'Envio de e-mail nao configurado.' }, 500);
    var auth = request.headers.get('Authorization') || '';
    if (!/^Bearer [A-Za-z0-9._-]{20,4096}$/.test(auth)) return resp({ ok: false }, 401);
    var id = Number((await request.json()).id);
    if (!Number.isInteger(id) || id < 1 || id > 1e9) return resp({ ok: false }, 400);

    var d = await fetch((env.PEDIDOS_COL || PEDIDOS_COL) + id, { headers: { 'Authorization': auth } });
    if (d.status === 401 || d.status === 403 || d.status === 404) return resp({ ok: false }, 403);
    if (!d.ok) return resp({ ok: false }, 502);
    var doc = await d.json();
    // O Resend lembra a chave de repetição por 24 h: depois disso não envia mais (evita e-mail repetido).
    if (Date.now() - Date.parse(doc.createTime) > 23 * 3600e3) return resp({ ok: true, velho: true });

    var p = fsVal({ mapValue: { fields: doc.fields || {} } });
    var m = emailDoPedido(p);
    var msg = {
      from: 'Pedidos MPS Alimentos <contato@mpsalimentos.com>',
      to: ['joao@mpsalimentos.com'],
      subject: m.subject, text: m.text, html: m.html,
    };
    var ce = linha(p.cliente && p.cliente.email);
    if (/^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$/.test(ce)) msg.reply_to = ce;
    var r = await fetch(env.RESEND_URL || 'https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + env.RESEND_API_KEY,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'pedido-' + id,
      },
      body: JSON.stringify(msg),
    });
    // 409 = este pedido já foi enviado (ou está sendo).
    if (!r.ok && r.status !== 409) {
      console.error('pedido-email', id, r.status, (await r.text()).slice(0, 300));
      return resp({ ok: false, error: 'Falha ao enviar.' }, 502);
    }
    return resp({ ok: true });
  } catch (e) {
    return resp({ ok: false, error: 'Erro inesperado.' }, 500);
  }
}

async function handleContact(request, env) {
  try {
    var data = await request.json();
    var name = String(data.name || '').trim().slice(0, 120);
    var email = String(data.email || '').trim().slice(0, 160);
    var message = String(data.message || '').trim().slice(0, 4000);
    var honey = String(data._honey || '');

    // Honeypot preenchido: provável bot. Finge sucesso e não envia.
    if (honey) return json({ ok: true });

    if (!name || !email || !message || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return json({ ok: false, error: 'Dados invalidos.' }, 400);
    }
    if (!env.RESEND_API_KEY) {
      return json({ ok: false, error: 'Envio de e-mail nao configurado.' }, 500);
    }

    var r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + env.RESEND_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: 'Site MPS Alimentos <contato@mpsalimentos.com>',
        to: ['joao@mpsalimentos.com'],
        reply_to: email,
        subject: 'Novo contato pelo site — ' + name,
        text: 'Nome: ' + name + '\nE-mail: ' + email + '\n\nMensagem:\n' + message,
        html:
          '<p><strong>Nome:</strong> ' + escapeHtml(name) +
          '<br><strong>E-mail:</strong> ' + escapeHtml(email) + '</p>' +
          '<p><strong>Mensagem:</strong><br>' + escapeHtml(message).replace(/\n/g, '<br>') + '</p>',
      }),
    });

    if (!r.ok) {
      return json({ ok: false, error: 'Falha ao enviar.' }, 502);
    }
    return json({ ok: true });
  } catch (e) {
    return json({ ok: false, error: 'Erro inesperado.' }, 500);
  }
}
