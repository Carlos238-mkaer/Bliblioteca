/* Aviso de ponto para funcionários.
   Só aparece em aparelhos que o funcionário vinculou (login em ponto.html com
   "Lembrar este aparelho"). Quem não é funcionário não tem o token guardado:
   nada é exibido e nenhuma chamada é feita ao servidor. */
(function () {
  var CHAVE_TOKEN = 'ponto_aparelho_token';
  var CHAVE_ADIADO = 'ponto_adiado_ate';
  var FUSO = 'America/Sao_Paulo';
  var MINUTOS_ADIAR = 30;

  var token = null;
  try { token = localStorage.getItem(CHAVE_TOKEN); } catch (e) {}
  if (!token) return;

  var estilo = document.createElement('style');
  estilo.textContent =
    '#pp-botao{position:fixed;right:16px;bottom:16px;z-index:2147483000;background:#7a9e7e;color:#fff;border:0;border-radius:999px;padding:10px 16px;font:600 13px Inter,system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.25);cursor:pointer}' +
    '#pp-botao:hover{background:#5c7f60}' +
    '#pp-fundo{position:fixed;inset:0;z-index:2147483001;background:rgba(45,43,42,.55);display:flex;align-items:center;justify-content:center;padding:16px}' +
    '#pp-caixa{background:#fff;color:#4a4846;border-radius:16px;max-width:340px;width:100%;padding:24px;text-align:center;font-family:Inter,system-ui,sans-serif;box-shadow:0 10px 40px rgba(0,0,0,.3)}' +
    '#pp-caixa h2{margin:0 0 4px;font-size:18px;color:#2d2b2a}' +
    '#pp-hora{font-size:34px;font-weight:600;color:#384d3b;margin:6px 0 4px;font-variant-numeric:tabular-nums}' +
    '#pp-info{font-size:12px;margin:0 0 14px;min-height:16px}' +
    '#pp-opcoes button{display:block;width:100%;margin:8px 0 0;padding:12px;border-radius:10px;border:1px solid #eee5d8;background:#fff;color:#4a4846;font:600 14px Inter,system-ui,sans-serif;cursor:pointer}' +
    '#pp-opcoes button:first-child{background:#7a9e7e;border-color:#7a9e7e;color:#fff}' +
    '#pp-opcoes button:disabled{opacity:.6;cursor:default}' +
    '.pp-link{display:inline-block;margin-top:14px;font-size:11px;color:#6b6866;background:none;border:0;cursor:pointer;text-decoration:underline}' +
    '#pp-erro{color:#dc2626;font-size:12px;margin-top:10px}';
  document.head.appendChild(estilo);

  var botao, fundo, dados = null;

  function el(tag, attrs, texto) {
    var e = document.createElement(tag);
    if (attrs) for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (texto) e.textContent = texto;
    return e;
  }

  function hora(iso) {
    return new Date(iso).toLocaleTimeString('pt-BR', { timeZone: FUSO, hour: '2-digit', minute: '2-digit' });
  }

  function saudacao() {
    var h = parseInt(new Date().toLocaleString('pt-BR', { timeZone: FUSO, hour: '2-digit', hour12: false }), 10);
    return h < 12 ? 'Bom dia' : h < 18 ? 'Boa tarde' : 'Boa noite';
  }

  function chamar(corpo) {
    corpo.token = token;
    return fetch('/api/ponto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(corpo)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var err = new Error(j.erro || 'Erro ao falar com o servidor.'); err.codigo = j.codigo; throw err; }
        return j;
      });
    });
  }

  function adiado() {
    try { return Number(localStorage.getItem(CHAVE_ADIADO) || 0) > Date.now(); } catch (e) { return false; }
  }

  function fechar() { if (fundo) { fundo.remove(); fundo = null; } }

  function adiar() {
    try { localStorage.setItem(CHAVE_ADIADO, String(Date.now() + MINUTOS_ADIAR * 60000)); } catch (e) {}
    fechar();
  }

  function desvincular() {
    if (!confirm('Desvincular este aparelho? Para voltar a ver o aviso será preciso entrar de novo com matrícula e PIN.')) return;
    chamar({ acao: 'desvincular' }).catch(function () {}).then(function () {
      try { localStorage.removeItem(CHAVE_TOKEN); } catch (e) {}
      fechar();
      if (botao) botao.remove();
    });
  }

  function abrir() {
    if (!dados) return;
    fechar();
    fundo = el('div', { id: 'pp-fundo' });
    var caixa = el('div', { id: 'pp-caixa', role: 'dialog', 'aria-modal': 'true' });
    caixa.appendChild(el('h2', null, saudacao() + ', ' + dados.funcionario.nome + '!'));
    var relogio = el('div', { id: 'pp-hora' });
    caixa.appendChild(relogio);
    function tic() { relogio.textContent = new Date().toLocaleTimeString('pt-BR', { timeZone: FUSO }); }
    tic();
    var timer = setInterval(function () { if (!relogio.isConnected) clearInterval(timer); else tic(); }, 1000);

    var info = el('p', { id: 'pp-info' });
    if (dados.hoje.length) {
      info.textContent = 'Hoje: ' + dados.hoje.map(function (b) { return hora(b.registrado_em); }).join(' · ');
    }
    caixa.appendChild(info);

    var opcoes = el('div', { id: 'pp-opcoes' });
    dados.opcoes.forEach(function (op) {
      var b = el('button', { type: 'button' }, op.rotulo);
      b.onclick = function () { registrar(op.tipo, caixa, opcoes); };
      opcoes.appendChild(b);
    });
    caixa.appendChild(opcoes);

    var atend = el('a', { href: '/atendimento.html', 'class': 'pp-link' }, '💬 Abrir atendimento aos clientes');
    atend.style.display = 'block';
    caixa.appendChild(atend);

    var agora = el('button', { type: 'button', 'class': 'pp-link' }, 'Agora não');
    agora.onclick = adiar;
    caixa.appendChild(agora);
    caixa.appendChild(document.createElement('br'));
    var sair = el('button', { type: 'button', 'class': 'pp-link' }, 'Não sou ' + dados.funcionario.nome + ' / desvincular aparelho');
    sair.onclick = desvincular;
    caixa.appendChild(sair);

    fundo.appendChild(caixa);
    fundo.addEventListener('click', function (e) { if (e.target === fundo) adiar(); });
    document.body.appendChild(fundo);
  }

  function registrar(tipo, caixa, opcoes) {
    opcoes.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
    var antigo = caixa.querySelector('#pp-erro'); if (antigo) antigo.remove();
    chamar({ acao: 'registrar', tipo: tipo }).then(function (r) {
      // Depois da entrada e da volta do intervalo, vai direto para o atendimento aos clientes
      var abreAtendimento = (tipo === 'entrada' || tipo === 'volta_intervalo');
      caixa.replaceChildren(
        el('h2', null, '✔ ' + r.registro.rotulo),
        el('div', { id: 'pp-hora' }, hora(r.registro.registrado_em)),
        el('p', { id: 'pp-info' }, 'Ponto registrado, ' + r.funcionario.nome + '.' + (abreAtendimento ? ' Abrindo o atendimento...' : ''))
      );
      if (abreAtendimento) {
        setTimeout(function () { window.location.href = '/atendimento.html'; }, 1500);
      } else {
        setTimeout(function () { fechar(); carregar(false); }, 2500);
      }
    }).catch(function (err) {
      opcoes.querySelectorAll('button').forEach(function (b) { b.disabled = false; });
      caixa.appendChild(el('p', { id: 'pp-erro' }, err.message));
    });
  }

  function carregar(podeAbrir) {
    chamar({ acao: 'consultar' }).then(function (r) {
      dados = r;
      if (!botao) {
        botao = el('button', { id: 'pp-botao', type: 'button', title: 'Registrar ponto' }, '⏱ Ponto');
        botao.onclick = abrir;
        document.body.appendChild(botao);
      }
      botao.style.display = r.opcoes.length ? '' : 'none';
      if (podeAbrir && r.mostrar_popup && !adiado()) abrir();
    }).catch(function (err) {
      // Aparelho desvinculado, funcionário desativado ou token vencido: limpa e some
      if (err.codigo === 'aparelho_invalido') {
        try { localStorage.removeItem(CHAVE_TOKEN); } catch (e) {}
      }
      // Outros erros (rede fora da biblioteca, etc.): fica em silêncio
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { carregar(true); });
  } else {
    carregar(true);
  }
})();
