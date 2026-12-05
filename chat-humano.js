/* Atendimento humano.
   Entra dentro do chatbot "Assistente" do site: ganha um botão "Falar com uma pessoa".
   O cliente só consegue iniciar uma conversa quando há funcionário com ponto batido
   (trabalhando). As mensagens chegam em tempo real (Supabase Realtime) e, por segurança,
   a tela também consulta o servidor de tempos em tempos. */
(function () {
  var painelBot = document.getElementById('chatBotPanel');
  var botaoBot = document.getElementById('chatBotBtn');
  if (!painelBot || !botaoBot) return;

  var CHAVE_TOKEN = 'chat_humano_token';
  var INTERVALO_ABERTO = 5000;    // consulta a cada 5 s com o chat aberto
  var INTERVALO_FECHADO = 20000;  // e a cada 20 s com ele fechado (para avisar de resposta)

  var token = null, canal = null, ultimoId = 0, aberto = false, naoLidas = 0;
  var status = null, atendente = null, atendentesOnline = null, vistas = {};
  var timer = null, rt = null, rtCanal = null, enviando = false;
  try { token = localStorage.getItem(CHAVE_TOKEN); } catch (e) {}

  // ---------- estilo (independente do Tailwind) ----------
  var css = document.createElement('style');
  css.textContent =
    '#chh{position:fixed;left:20px;bottom:80px;z-index:60;width:320px;max-width:calc(100vw - 40px);height:420px;max-height:calc(100vh - 110px);display:none;flex-direction:column;background:#fff;color:#2d2b2a;border:1px solid #eee5d8;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.18);font:12px/1.5 Inter,system-ui,sans-serif}' +
    '#chh.on{display:flex}' +
    '#chh .cab{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 14px;background:#f4f7f4;border-bottom:1px solid #e3ebe3;border-radius:16px 16px 0 0;flex-shrink:0}' +
    '#chh .cab b{font-size:13px}' +
    '#chh .cab button{background:none;border:0;cursor:pointer;color:#6b6866;font-size:15px;padding:2px 6px}' +
    '#chh .sub{padding:6px 14px;font-size:11px;color:#5c7f60;background:#fafcfa;border-bottom:1px solid #eef3ee;flex-shrink:0}' +
    '#chh .corpo{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:6px}' +
    '#chh .m{max-width:85%;padding:7px 10px;border-radius:10px;word-wrap:break-word;white-space:pre-wrap}' +
    '#chh .m.cliente{align-self:flex-end;background:#2d2b2a;color:#fff;border-top-right-radius:2px}' +
    '#chh .m.funcionario{align-self:flex-start;background:#e3ebe3;border-top-left-radius:2px}' +
    '#chh .m.funcionario small{display:block;font-weight:600;color:#384d3b;font-size:10px}' +
    '#chh .m.sistema{align-self:center;background:none;color:#8a8886;font-style:italic;font-size:11px;text-align:center}' +
    '#chh form{display:flex;gap:8px;padding:10px;border-top:1px solid #f0ebe0;flex-shrink:0}' +
    '#chh input[type=text]{flex:1;min-width:0;padding:8px;border:1px solid #eee5d8;border-radius:8px;font:inherit;outline:none;background:#fff;color:inherit}' +
    '#chh .env{background:#7a9e7e;color:#fff;border:0;border-radius:8px;padding:0 12px;cursor:pointer;font-weight:600}' +
    '#chh .env:disabled{opacity:.6}' +
    '#chh .btn{display:block;width:100%;background:#7a9e7e;color:#fff;border:0;border-radius:8px;padding:10px;font:600 12px Inter,system-ui,sans-serif;cursor:pointer;margin-top:8px}' +
    '#chh .btn.sec{background:#fff;color:#4a4846;border:1px solid #eee5d8}' +
    '#chh .centro{margin:auto 0;text-align:center;color:#4a4846}' +
    '#chh .rod{padding:0 12px 8px;text-align:center;flex-shrink:0}' +
    '#chh .rod button{background:none;border:0;color:#8a8886;font-size:10px;text-decoration:underline;cursor:pointer}' +
    '#chh .erro{color:#dc2626;font-size:11px;text-align:center}' +
    '#chh .chh-in{width:100%;box-sizing:border-box;padding:8px;border:1px solid #eee5d8;border-radius:8px;margin-bottom:6px;font:inherit;background:#fff;color:#2d2b2a;outline:none}' +
    '#chh .chh-in::placeholder{color:#9a9792}' +
    'html.tema-escuro #chh{background:#262524;color:#eee;border-color:#3a3836}' +
    'html.tema-escuro #chh .cab{background:#2f2e2c;border-color:#3a3836}' +
    'html.tema-escuro #chh .sub{background:#2a2928;border-color:#3a3836;color:#9ec5a2}' +
    'html.tema-escuro #chh .m.funcionario{background:#3a4a3c;color:#eee}' +
    'html.tema-escuro #chh .m.funcionario small{color:#b9d6bc}' +
    'html.tema-escuro #chh .m.cliente{background:#eee;color:#222}' +
    'html.tema-escuro #chh input[type=text]{background:#1f1e1d;border-color:#3a3836;color:#eee}' +
    'html.tema-escuro #chh form,html.tema-escuro #chh .centro{border-color:#3a3836;color:#ddd}' +
    'html.tema-escuro #chh .btn.sec{background:#2f2e2c;color:#eee;border-color:#3a3836}' +
    'html.tema-escuro #chh .chh-in{background:#1f1e1d;border-color:#3a3836;color:#eee}' +
    'html.tema-escuro #chh .chh-in::placeholder,html.tema-escuro #chh input[type=text]::placeholder{color:#8a8886}' +
    'html.tema-escuro #chh .cab button,html.tema-escuro #chh .cab b{color:#e4e1dc}' +
    'html.tema-escuro #chh .rod button{color:#a6a39e}' +
    'html.tema-escuro #chh .m.sistema{color:#9a9792}' +
    'html.tema-escuro .chh-abrir{background:#2f2e2c;color:#b9d6bc;border-color:#3d5a42}' +
    'html.tema-escuro .chh-abrir:hover{background:#3a3836}' +
    '#chh-ponto{position:absolute;top:-4px;right:-4px;min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:#dc2626;color:#fff;font:700 10px/16px Inter,system-ui,sans-serif;text-align:center}' +
    '.chh-abrir{display:inline-flex;align-items:center;gap:4px;margin-left:auto;margin-right:8px;padding:3px 9px;border-radius:999px;border:1px solid #c7d7c7;background:#fff;color:#384d3b;font:600 10px Inter,system-ui,sans-serif;cursor:pointer;white-space:nowrap}' +
    '.chh-abrir:hover{background:#f4f7f4}';
  document.head.appendChild(css);

  function el(tag, cls, texto) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (texto !== undefined) e.textContent = texto;
    return e;
  }

  // ---------- estrutura ----------
  var painel = el('div'); painel.id = 'chh'; painel.setAttribute('role', 'dialog');
  var cab = el('div', 'cab');
  var tit = el('b', null, '👤 Atendimento humano');
  var acoesCab = el('div');
  var btnVoltar = el('button', null, '←'); btnVoltar.title = 'Voltar ao assistente'; btnVoltar.type = 'button';
  var btnFechar = el('button', null, '✕'); btnFechar.title = 'Fechar'; btnFechar.type = 'button';
  acoesCab.appendChild(btnVoltar); acoesCab.appendChild(btnFechar);
  cab.appendChild(tit); cab.appendChild(acoesCab);
  var sub = el('div', 'sub'); sub.style.display = 'none';
  var corpo = el('div', 'corpo');
  var form = el('form'); form.style.display = 'none';
  var entrada = el('input'); entrada.type = 'text'; entrada.maxLength = 1000; entrada.placeholder = 'Escreva sua mensagem...'; entrada.autocomplete = 'off';
  var btnEnviar = el('button', 'env', 'Enviar'); btnEnviar.type = 'submit';
  form.appendChild(entrada); form.appendChild(btnEnviar);
  var rod = el('div', 'rod'); rod.style.display = 'none';
  var btnEncerrar = el('button', null, 'Encerrar conversa'); btnEncerrar.type = 'button';
  rod.appendChild(btnEncerrar);
  [cab, sub, corpo, form, rod].forEach(function (x) { painel.appendChild(x); });
  document.body.appendChild(painel);

  // botão dentro do cabeçalho do assistente
  var cabBot = painelBot.firstElementChild;
  var btnPessoa = el('button', 'chh-abrir', '👤 Falar com uma pessoa'); btnPessoa.type = 'button';
  if (cabBot && cabBot.lastElementChild) cabBot.insertBefore(btnPessoa, cabBot.lastElementChild);
  else painelBot.insertBefore(btnPessoa, painelBot.firstChild);

  // bolinha de "mensagem nova" sobre o botão do chat
  var ponto = el('span'); ponto.id = 'chh-ponto'; ponto.style.display = 'none';
  if (getComputedStyle(botaoBot).position === 'static') botaoBot.style.position = 'relative';
  botaoBot.appendChild(ponto);

  // ---------- servidor ----------
  function chamar(corpoReq) {
    return fetch('/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpoReq)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var err = new Error(j.erro || 'Não foi possível falar com o servidor.'); err.codigo = j.codigo; err.status = r.status; throw err; }
        return j;
      });
    });
  }

  function guardarToken(t) {
    token = t;
    try { if (t) localStorage.setItem(CHAVE_TOKEN, t); else localStorage.removeItem(CHAVE_TOKEN); } catch (e) {}
  }

  // ---------- tela ----------
  function limpar() { corpo.replaceChildren(); }
  function rolar() { corpo.scrollTop = corpo.scrollHeight; }

  function telaCentro(linhas, botoes) {
    limpar(); sub.style.display = 'none'; form.style.display = 'none'; rod.style.display = 'none';
    var c = el('div', 'centro');
    linhas.forEach(function (l) { c.appendChild(el('p', null, l)); c.lastChild.style.margin = '0 0 6px'; });
    (botoes || []).forEach(function (b) { c.appendChild(b); });
    corpo.appendChild(c);
  }

  function botao(texto, aoClicar, secundario) {
    var b = el('button', 'btn' + (secundario ? ' sec' : ''), texto); b.type = 'button'; b.onclick = aoClicar; return b;
  }

  function telaInicio() {
    parar();
    telaCentro(['Verificando se há alguém disponível...']);
    chamar({ acao: 'disponibilidade' }).then(function (r) {
      if (r.online > 0) {
        limpar(); sub.style.display = 'none'; form.style.display = 'none'; rod.style.display = 'none';
        var c = el('div', 'centro');
        c.appendChild(el('p', null, 'Prefere falar com uma pessoa? 😊 Temos atendentes online agora.'));
        c.lastChild.style.margin = '0 0 10px';
        var nome = el('input'); nome.type = 'text'; nome.placeholder = 'Seu nome (opcional)'; nome.maxLength = 40;
        nome.className = 'chh-in';
        var msg = el('input'); msg.type = 'text'; msg.placeholder = 'Qual é a sua dúvida?'; msg.maxLength = 1000;
        msg.className = 'chh-in';
        var erro = el('p', 'erro');
        c.appendChild(nome); c.appendChild(msg);
        c.appendChild(botao('Iniciar conversa', function () {
          var texto = msg.value.trim();
          if (!texto) { erro.textContent = 'Escreva sua dúvida para começar.'; return; }
          erro.textContent = '';
          chamar({ acao: 'iniciar', nome: nome.value.trim(), texto: texto }).then(function (n) {
            guardarToken(n.token); canal = n.canal; ultimoId = 0; vistas = {}; status = 'aguardando';
            telaConversa(); buscar();
          }).catch(function (e2) { erro.textContent = e2.message; if (e2.codigo === 'sem_atendente') telaInicio(); });
        }));
        c.appendChild(erro);
        corpo.appendChild(c);
      } else {
        telaCentro(['No momento não há atendentes online. 😕', 'Tente de novo mais tarde ou use o formulário "Enviar Mensagem ao Suporte" no fim da página.'],
          [botao('Voltar ao assistente', voltarAoBot, true)]);
      }
    }).catch(function () {
      telaCentro(['Não foi possível verificar o atendimento agora.'], [botao('Tentar de novo', telaInicio), botao('Voltar ao assistente', voltarAoBot, true)]);
    });
  }

  function telaConversa() {
    limpar(); sub.style.display = ''; atualizarSub();
    form.style.display = status === 'encerrada' ? 'none' : '';
    rod.style.display = status === 'encerrada' ? 'none' : '';
    assinar(); agendar();
  }

  function atualizarSub() {
    var t = '';
    if (status === 'encerrada') t = 'Conversa encerrada';
    else if (status === 'em_atendimento' && atendente) t = 'Você está falando com ' + atendente;
    else if (atendentesOnline === 0) t = 'Nenhum atendente online agora — sua mensagem fica aqui e será respondida quando alguém voltar.';
    else t = 'Aguardando um atendente...';
    sub.textContent = t;
  }

  function bolha(m) {
    if (vistas[m.id]) return;
    vistas[m.id] = true;
    var b = el('div', 'm ' + m.autor);
    if (m.autor === 'funcionario' && m.nome) b.appendChild(el('small', null, m.nome));
    b.appendChild(document.createTextNode(m.texto));
    corpo.appendChild(b);
    if (m.id > ultimoId) ultimoId = m.id;
  }

  function mostrarFimDaConversa() {
    form.style.display = 'none'; rod.style.display = 'none';
    if (!corpo.querySelector('.fim')) {
      var fim = el('div', 'fim'); fim.style.margin = '8px 0';
      fim.appendChild(botao('Iniciar nova conversa', function () { guardarToken(null); canal = null; desassinar(); telaInicio(); }));
      corpo.appendChild(fim);
    }
  }

  // ---------- buscar mensagens (tempo real + consulta periódica) ----------
  function buscar() {
    if (!token) return Promise.resolve();
    return chamar({ acao: 'mensagens', token: token, depois: ultimoId }).then(function (r) {
      status = r.status; atendente = r.atendente; atendentesOnline = r.atendentes_online;
      if (r.canal && r.canal !== canal) { canal = r.canal; assinar(); }
      var novasDoAtendente = 0;
      r.mensagens.forEach(function (m) { if (!vistas[m.id] && m.autor === 'funcionario') novasDoAtendente++; bolha(m); });
      if (aberto) { atualizarSub(); rolar(); }
      if (status === 'encerrada' && aberto) mostrarFimDaConversa();
      if (!aberto && novasDoAtendente) { naoLidas += novasDoAtendente; mostrarPonto(); }
    }).catch(function (e) {
      if (e.codigo === 'conversa_invalida') { guardarToken(null); canal = null; desassinar(); parar(); if (aberto) telaInicio(); }
    });
  }

  function mostrarPonto() {
    ponto.textContent = String(naoLidas); ponto.style.display = naoLidas ? '' : 'none';
  }

  function agendar() {
    parar();
    if (!token || status === 'encerrada') return;
    timer = setTimeout(function () { buscar().then(agendar); }, aberto ? INTERVALO_ABERTO : INTERVALO_FECHADO);
  }
  function parar() { if (timer) { clearTimeout(timer); timer = null; } }

  function assinar() {
    if (!canal || rtCanal === canal) return;
    desassinar();
    if (typeof supabaseClient === 'undefined') return;
    try {
      rt = supabaseClient.channel(canal).on('broadcast', { event: 'atualizar' }, function () { buscar(); }).subscribe();
      rtCanal = canal;
    } catch (e) { rt = null; rtCanal = null; }
  }
  function desassinar() {
    try { if (rt && typeof supabaseClient !== 'undefined') supabaseClient.removeChannel(rt); } catch (e) {}
    rt = null; rtCanal = null;
  }

  // ---------- abrir / fechar ----------
  function fecharBot() {
    try { if (typeof chatBotAberto !== 'undefined' && chatBotAberto && typeof toggleChatBot === 'function') toggleChatBot(); } catch (e) {}
    painelBot.classList.add('hidden');
  }

  function abrir() {
    fecharBot();
    aberto = true; naoLidas = 0; mostrarPonto();
    painel.classList.add('on');
    if (token) {
      telaCentro(['Carregando conversa...']);
      limpar(); vistas = {}; ultimoId = 0; telaConversa();
      buscar().then(function () { rolar(); });
    } else {
      telaInicio();
    }
  }

  function fechar() { aberto = false; painel.classList.remove('on'); agendar(); }

  function voltarAoBot() {
    fechar();
    if (typeof toggleChatBot === 'function' && typeof chatBotAberto !== 'undefined' && !chatBotAberto) toggleChatBot();
  }

  btnPessoa.onclick = abrir;
  btnFechar.onclick = fechar;
  btnVoltar.onclick = voltarAoBot;

  // o botão redondo do chat fecha o atendimento (em vez de abrir o assistente por cima dele)
  botaoBot.addEventListener('click', function (e) {
    if (aberto) { e.stopImmediatePropagation(); e.preventDefault(); fechar(); }
  }, true);

  form.onsubmit = function (e) {
    e.preventDefault();
    var texto = entrada.value.trim();
    if (!texto || enviando) return;
    enviando = true; btnEnviar.disabled = true;
    chamar({ acao: 'enviar', token: token, texto: texto }).then(function () {
      entrada.value = ''; return buscar();
    }).catch(function (err) {
      var aviso = el('div', 'erro', err.message); corpo.appendChild(aviso); rolar();
      setTimeout(function () { aviso.remove(); }, 4000);
      if (err.codigo === 'encerrada') buscar();
    }).then(function () { enviando = false; btnEnviar.disabled = false; entrada.focus(); });
  };

  btnEncerrar.onclick = function () {
    if (!confirm('Encerrar esta conversa?')) return;
    chamar({ acao: 'encerrar', token: token }).then(buscar).catch(function () {});
  };

  // com conversa em andamento, continua conferindo respostas mesmo com o chat fechado
  if (token) { status = 'aguardando'; buscar().then(agendar); assinar(); }
})();
