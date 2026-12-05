import { neon } from '@neondatabase/serverless';
import bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'node:crypto';

const sql = neon(process.env.DATABASE_URL);

// ---------- Regras do ponto ----------
const FUSO_PONTO = 'America/Sao_Paulo';

const TIPOS_PONTO = ['entrada', 'saida_intervalo', 'volta_intervalo', 'saida'];

const ROTULOS_PONTO = {
  entrada: 'Entrada',
  saida_intervalo: 'Saída para intervalo',
  volta_intervalo: 'Volta do intervalo',
  saida: 'Saída'
};

// Um turno aberto (sem "saida") com mais de 16h é considerado esquecido:
// a próxima batida volta a ser uma "entrada".
const HORAS_MAX_TURNO = 16;

// Dado o tipo da última batida, quais batidas são permitidas agora?
function opcoesPermitidas(ultimoTipo) {
  switch (ultimoTipo) {
    case 'entrada': return ['saida_intervalo', 'saida'];
    case 'saida_intervalo': return ['volta_intervalo'];
    case 'volta_intervalo': return ['saida'];
    default: return ['entrada']; // sem batida anterior, ou turno já encerrado
  }
}

// Considera só a última batida que ainda pertence a um turno em andamento.
function ultimoTipoValido(ultima, agora = new Date()) {
  if (!ultima) return null;
  const idadeHoras = (agora - new Date(ultima.registrado_em)) / 36e5;
  if (ultima.tipo === 'saida' || idadeHoras > HORAS_MAX_TURNO) return null;
  return ultima.tipo;
}

const MATRICULA_VALIDA = /^[a-z0-9._-]{2,30}$/;
const PIN_VALIDO = /^\d{4,8}$/;

function normalizarMatricula(valor) {
  return String(valor || '').trim().toLowerCase();
}

// Primeiro IP de x-forwarded-for (a Vercel preenche esse cabeçalho)
function ipDaRequisicao(req) {
  const xff = String(req.headers['x-forwarded-for'] || '');
  return xff.split(',')[0].trim() || null;
}

// Se PONTO_IPS_PERMITIDOS estiver definida na Vercel (ex.: "200.1.2.3,200.1.2.4"),
// só esses IPs podem bater ponto — útil para exigir que seja feito na própria biblioteca.
function ipPermitido(req) {
  const lista = (process.env.PONTO_IPS_PERMITIDOS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (lista.length === 0) return true;
  return lista.includes(ipDaRequisicao(req));
}

// ---------- Rota ----------

// Aparelhos vinculados (o funcionário entra uma vez com PIN e o aparelho "lembra")
const DIAS_VALIDADE_APARELHO = 90;   // sem uso por 90 dias, pede o PIN de novo
const MAX_APARELHOS = 5;             // por funcionário; o mais antigo sai quando passa disso
const hashToken = (t) => createHash('sha256').update(String(t)).digest('hex');

// ---------- Tempo real (Supabase Realtime Broadcast) ----------
// Mesmos nomes de canal do api/chat.js. O aviso é vazio: o painel busca os dados pela API.
const SEGREDO = process.env.TEMPO_REAL_SEGREDO || process.env.DATABASE_URL || 'segredo-local';
const canalSecreto = (nome) =>
  'bib-' + createHash('sha256').update(nome + '|' + SEGREDO).digest('hex').slice(0, 24);

async function transmitir(canal, evento, payload = {}) {
  const url = process.env.SUPABASE_URL;
  const chave = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !chave) return;
  const controle = new AbortController();
  const timer = setTimeout(() => controle.abort(), 2000);
  try {
    const resp = await fetch(`${url}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: { apikey: chave, Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ topic: canal, event: evento, payload, private: false }] }),
      signal: controle.signal
    });
    if (!resp.ok) console.error('Realtime: o aviso não foi aceito', resp.status);
  } catch (e) {
    console.error('Realtime indisponível:', e.message);
  } finally {
    clearTimeout(timer);
  }
}

// Quando o funcionário sai para o intervalo ou encerra o expediente, as conversas dele
// voltam para a fila para outro atendente assumir.
async function liberarConversas(funcionarioId) {
  try {
    const afetadas = await sql`
      UPDATE conversas_chat SET funcionario_id = NULL, status = 'aguardando', atualizada_em = now()
      WHERE funcionario_id = ${funcionarioId} AND status = 'em_atendimento'
      RETURNING id
    `;
    for (const c of afetadas) {
      await sql`INSERT INTO mensagens_chat (conversa_id, autor, texto)
                VALUES (${c.id}, 'sistema', 'O atendente precisou se ausentar. Outra pessoa da equipe continuará o atendimento em instantes.')`;
      await transmitir(canalSecreto('conv:' + c.id), 'atualizar', {});
    }
    if (afetadas.length) await transmitir(canalSecreto('atendimento'), 'atualizar', {});
  } catch (e) {
    // Se o chat ainda não foi ativado no banco, isso não pode atrapalhar o ponto
    console.error('Não foi possível liberar as conversas:', e.message);
  }
}

// Situação de cada funcionário agora, a partir da última batida
function situacaoAtual(ultima, agora = new Date()) {
  if (!ultima) return 'ausente';
  const idadeHoras = (agora - new Date(ultima.registrado_em)) / 36e5;
  const diaSp = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: FUSO_PONTO });
  if (ultima.tipo === 'saida') return diaSp(ultima.registrado_em) === diaSp(agora) ? 'saiu' : 'ausente';
  if (idadeHoras > HORAS_MAX_TURNO) return 'ausente';
  if (ultima.tipo === 'saida_intervalo') return 'intervalo';
  return 'trabalhando';
}

const MAX_TENTATIVAS = 5;
const MINUTOS_BLOQUEIO = 15;
const SEGUNDOS_ENTRE_BATIDAS = 60;

// Hash de mentira: comparamos contra ele quando a matrícula não existe, para que
// "matrícula inexistente" e "PIN errado" demorem o mesmo tempo e deem a mesma resposta.
const HASH_FALSO = '$2a$10$Mt9butFwZtsaLthyz6ravemzy48B2iL2OAivUxWrpPeT1w4nyefyS';

async function exigir(req, res, funcao) {
  try {
    const lib = await import('../lib/auth-admin.js');
    return await lib[funcao](req, res);
  } catch (e) {
    console.error('Falha ao carregar lib/auth-admin.js:', e);
    res.status(500).json({
      erro: 'O verificador de administrador não pôde ser carregado no servidor',
      codigo: 'verificador_indisponivel',
      detalhe: e.message
    });
    return false;
  }
}
const verificarAcessoPonto = (req, res) => exigir(req, res, 'exigirAcessoPonto'); // dev ou gestor de ponto
const verificarDev = (req, res) => exigir(req, res, 'exigirAdmin');               // só dev

// Explica, em português, quando falta criar uma tabela no banco
function erroDeBanco(e) {
  if (e && e.code === '42P01') {
    const tabela = ((e.message || '').match(/relation "([^"]+)"/) || [])[1] || 'do ponto';
    return `Falta criar a tabela "${tabela}" no banco (rode o arquivo ponto-completo.sql no SQL Editor do Neon).`;
  }
  return 'Erro ao processar o ponto';
}

// Confere se o banco, as tabelas, as variáveis e o tempo real estão no ar (usado pelo botão "Verificar instalação")
async function diagnosticar() {
  const resultado = { banco: { ok: false }, tabelas: {}, variaveis: {}, realtime: { ok: false } };
  try {
    await sql`SELECT 1`;
    resultado.banco.ok = true;
    for (const nome of ['funcionarios', 'registros_ponto', 'aparelhos_ponto', 'conversas_chat', 'mensagens_chat']) {
      const [l] = await sql`SELECT to_regclass(${'public.' + nome}) IS NOT NULL AS existe`;
      resultado.tabelas[nome] = !!l.existe;
    }
  } catch (e) {
    resultado.banco.erro = e.message;
  }
  for (const v of ['DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) resultado.variaveis[v] = !!process.env[v];

  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    const controle = new AbortController();
    const timer = setTimeout(() => controle.abort(), 3000);
    try {
      const chave = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const resp = await fetch(`${process.env.SUPABASE_URL}/realtime/v1/api/broadcast`, {
        method: 'POST',
        headers: { apikey: chave, Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ topic: 'bib-diagnostico', event: 'teste', payload: {}, private: false }] }),
        signal: controle.signal
      });
      resultado.realtime = { ok: resp.ok, status: resp.status };
    } catch (e) {
      resultado.realtime = { ok: false, erro: e.message };
    } finally {
      clearTimeout(timer);
    }
  } else {
    resultado.realtime = { ok: false, erro: 'Faltam SUPABASE_URL e/ou SUPABASE_SERVICE_ROLE_KEY na Vercel' };
  }
  return resultado;
}

// Confere matrícula + PIN. Devolve o funcionário, ou responde com o erro e devolve null.
async function autenticarFuncionario(req, res) {
  // Aparelho vinculado: o token guardado no navegador identifica o funcionário
  const token = String((req.body || {}).token || '');
  if (token) {
    const [apar] = await sql`
      SELECT f.id, f.nome, f.matricula, f.ativo, a.id AS aparelho_id
      FROM aparelhos_ponto a
      JOIN funcionarios f ON f.id = a.funcionario_id
      WHERE a.token_hash = ${hashToken(token)}
        AND a.ultimo_uso > now() - make_interval(days => ${DIAS_VALIDADE_APARELHO})
    `;
    if (!apar || !apar.ativo) {
      res.status(401).json({
        erro: 'Este aparelho não está mais vinculado. Entre com matrícula e PIN.',
        codigo: 'aparelho_invalido'
      });
      return null;
    }
    await sql`UPDATE aparelhos_ponto SET ultimo_uso = now() WHERE id = ${apar.aparelho_id}`;
    return apar;
  }

  const matricula = normalizarMatricula((req.body || {}).matricula);
  const pin = String((req.body || {}).pin || '');

  if (!matricula || !pin) {
    res.status(400).json({ erro: 'Informe a matrícula e o PIN' });
    return null;
  }

  const [func] = await sql`
    SELECT id, nome, matricula, pin_hash, ativo, bloqueado_ate
    FROM funcionarios WHERE matricula = ${matricula}
  `;

  if (func && func.bloqueado_ate && new Date(func.bloqueado_ate) > new Date()) {
    const minutos = Math.ceil((new Date(func.bloqueado_ate) - new Date()) / 60000);
    res.status(429).json({ erro: `Muitas tentativas erradas. Tente de novo em ${minutos} min ou peça ao administrador para redefinir o PIN.` });
    return null;
  }

  const pinCorreto = await bcrypt.compare(pin, func ? func.pin_hash : HASH_FALSO);

  if (!func || !func.ativo || !pinCorreto) {
    if (func && func.ativo) {
      await sql`
        UPDATE funcionarios SET
          tentativas = CASE WHEN tentativas + 1 >= ${MAX_TENTATIVAS} THEN 0 ELSE tentativas + 1 END,
          bloqueado_ate = CASE WHEN tentativas + 1 >= ${MAX_TENTATIVAS}
                               THEN now() + make_interval(mins => ${MINUTOS_BLOQUEIO})
                               ELSE bloqueado_ate END
        WHERE id = ${func.id}
      `;
    }
    res.status(401).json({ erro: 'Matrícula ou PIN incorretos' });
    return null;
  }

  await sql`UPDATE funcionarios SET tentativas = 0, bloqueado_ate = NULL WHERE id = ${func.id} AND tentativas > 0`;
  return func;
}

async function situacaoDoFuncionario(funcionarioId) {
  const [ultima] = await sql`
    SELECT tipo, registrado_em FROM registros_ponto
    WHERE funcionario_id = ${funcionarioId}
    ORDER BY registrado_em DESC LIMIT 1
  `;
  const hoje = await sql`
    SELECT tipo, registrado_em FROM registros_ponto
    WHERE funcionario_id = ${funcionarioId}
      AND (registrado_em AT TIME ZONE ${FUSO_PONTO})::date = (now() AT TIME ZONE ${FUSO_PONTO})::date
    ORDER BY registrado_em
  `;
  return { ultima, hoje, opcoes: opcoesPermitidas(ultimoTipoValido(ultima)) };
}

export default async function handler(req, res) {
  try {
    // ---------- Administrador: relatório de batidas ----------
    if (req.method === 'GET') {
      if (req.query.diagnostico) {
        if (!(await verificarDev(req, res))) return;
        return res.status(200).json(await diagnosticar());
      }
      if (!(await verificarAcessoPonto(req, res))) return;

      // Painel "agora": quem está trabalhando, no intervalo, que já saiu ou ainda não chegou
      if (req.query.status) {
        const linhas = await sql`
          SELECT f.id, f.nome, f.matricula, u.tipo AS ultimo_tipo, u.registrado_em AS ultimo_em,
            (SELECT min(r.registrado_em) FROM registros_ponto r
              WHERE r.funcionario_id = f.id AND r.tipo = 'entrada'
                AND (r.registrado_em AT TIME ZONE ${FUSO_PONTO})::date = (now() AT TIME ZONE ${FUSO_PONTO})::date) AS entrada_hoje
          FROM funcionarios f
          LEFT JOIN LATERAL (
            SELECT tipo, registrado_em FROM registros_ponto r
            WHERE r.funcionario_id = f.id ORDER BY r.registrado_em DESC LIMIT 1
          ) u ON true
          WHERE f.ativo ORDER BY f.nome
        `;
        return res.status(200).json({
          canal: canalSecreto('ponto'),
          agora: new Date().toISOString(),
          funcionarios: linhas.map(l => ({
            id: Number(l.id), nome: l.nome, matricula: l.matricula,
            situacao: situacaoAtual(l.ultimo_tipo ? { tipo: l.ultimo_tipo, registrado_em: l.ultimo_em } : null),
            ultimo_tipo: l.ultimo_tipo, ultimo_em: l.ultimo_em, entrada_hoje: l.entrada_hoje
          }))
        });
      }

      const hojeSp = new Date().toLocaleDateString('en-CA', { timeZone: FUSO_PONTO });
      const trintaDias = new Date(Date.now() - 30 * 864e5).toLocaleDateString('en-CA', { timeZone: FUSO_PONTO });
      const ehData = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

      let de = ehData(req.query.de) ? req.query.de : trintaDias;
      let ate = ehData(req.query.ate) ? req.query.ate : hojeSp;
      const dias = (new Date(ate) - new Date(de)) / 864e5;
      if (dias < 0 || dias > 93) {
        return res.status(400).json({ erro: 'Escolha um período de até 93 dias' });
      }
      const funcionarioId = Number.isInteger(Number(req.query.funcionario_id)) && req.query.funcionario_id
        ? Number(req.query.funcionario_id) : null;

      const registros = await sql`
        SELECT r.id, r.funcionario_id, f.nome, f.matricula, r.tipo, r.registrado_em,
               r.origem, r.justificativa
        FROM registros_ponto r
        JOIN funcionarios f ON f.id = r.funcionario_id
        WHERE (r.registrado_em AT TIME ZONE ${FUSO_PONTO})::date BETWEEN ${de}::date AND ${ate}::date
          AND (${funcionarioId}::bigint IS NULL OR r.funcionario_id = ${funcionarioId}::bigint)
        ORDER BY f.nome, r.registrado_em
      `;
      return res.status(200).json(registros);
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ erro: 'Método não permitido' });
    }

    const acao = (req.body || {}).acao;

    // ---------- Administrador: lançamento manual (esquecimento, correção) ----------
    if (acao === 'manual') {
      if (!(await verificarAcessoPonto(req, res))) return;

      const { funcionario_id, tipo, registrado_em, justificativa } = req.body;
      const quando = new Date(registrado_em);
      const funcId = Number(funcionario_id);

      if (!Number.isInteger(funcId) || !TIPOS_PONTO.includes(tipo) || isNaN(quando)) {
        return res.status(400).json({ erro: 'Dados inválidos' });
      }
      if (!String(justificativa || '').trim()) {
        return res.status(400).json({ erro: 'Informe a justificativa do lançamento manual' });
      }
      if (quando.getTime() > Date.now() + 5 * 60000) {
        return res.status(400).json({ erro: 'A data não pode estar no futuro' });
      }

      const [novo] = await sql`
        INSERT INTO registros_ponto (funcionario_id, tipo, registrado_em, origem, justificativa)
        VALUES (${funcId}, ${tipo}, ${quando.toISOString()}, 'admin', ${String(justificativa).trim()})
        RETURNING id
      `;
      await transmitir(canalSecreto('ponto'), 'atualizar', {});
      return res.status(201).json(novo);
    }

    // ---------- Dev: limpar registros antigos ----------
    if (acao === 'limpar') {
      if (!(await verificarDev(req, res))) return;
      const { alvo, antes, executar } = req.body;
      if (!['ponto', 'chat'].includes(alvo) || !/^\d{4}-\d{2}-\d{2}$/.test(String(antes || '')) || isNaN(new Date(antes))) {
        return res.status(400).json({ erro: 'Escolha o que limpar e uma data válida' });
      }
      const amanha = new Date(Date.now() + 864e5).toLocaleDateString('en-CA', { timeZone: FUSO_PONTO });
      if (antes > amanha) return res.status(400).json({ erro: 'A data não pode ser depois de amanhã' });

      let afetados;
      if (alvo === 'ponto') {
        afetados = executar
          ? (await sql`DELETE FROM registros_ponto WHERE (registrado_em AT TIME ZONE ${FUSO_PONTO})::date < ${antes}::date RETURNING id`).length
          : (await sql`SELECT count(*)::int AS n FROM registros_ponto WHERE (registrado_em AT TIME ZONE ${FUSO_PONTO})::date < ${antes}::date`)[0].n;
      } else {
        // Só conversas já encerradas; as mensagens saem junto (ON DELETE CASCADE)
        afetados = executar
          ? (await sql`DELETE FROM conversas_chat WHERE status = 'encerrada' AND (atualizada_em AT TIME ZONE ${FUSO_PONTO})::date < ${antes}::date RETURNING id`).length
          : (await sql`SELECT count(*)::int AS n FROM conversas_chat WHERE status = 'encerrada' AND (atualizada_em AT TIME ZONE ${FUSO_PONTO})::date < ${antes}::date`)[0].n;
      }
      return res.status(200).json({ alvo, antes, executado: !!executar, quantidade: Number(afetados) });
    }

    // ---------- Funcionário: desvincular este aparelho ----------
    if (acao === 'desvincular') {
      const token = String((req.body || {}).token || '');
      if (token) await sql`DELETE FROM aparelhos_ponto WHERE token_hash = ${hashToken(token)}`;
      return res.status(200).json({ ok: true });
    }

    // ---------- Funcionário: consultar / registrar ----------
    if (!ipPermitido(req)) {
      return res.status(403).json({ erro: 'O ponto só pode ser registrado na rede da biblioteca.' });
    }

    const func = await autenticarFuncionario(req, res);
    if (!func) return;

    const situacao = await situacaoDoFuncionario(func.id);

    if (acao === 'consultar') {
      // Login com PIN + "lembrar este aparelho" -> entrega um token para o navegador guardar
      let aparelho_token;
      if ((req.body || {}).lembrar && !(req.body || {}).token) {
        aparelho_token = randomBytes(32).toString('hex');
        await sql`INSERT INTO aparelhos_ponto (funcionario_id, token_hash) VALUES (${func.id}, ${hashToken(aparelho_token)})`;
        await sql`
          DELETE FROM aparelhos_ponto
          WHERE funcionario_id = ${func.id}
            AND id NOT IN (
              SELECT id FROM aparelhos_ponto WHERE funcionario_id = ${func.id}
              ORDER BY ultimo_uso DESC LIMIT ${MAX_APARELHOS}
            )
        `;
      }

      return res.status(200).json({
        funcionario: { nome: func.nome },
        hoje: situacao.hoje,
        opcoes: situacao.opcoes.map(t => ({ tipo: t, rotulo: ROTULOS_PONTO[t] })),
        // O aviso automático só aparece quando o dia ainda não começou
        mostrar_popup: situacao.hoje.length === 0 && situacao.opcoes.includes('entrada'),
        aparelho_token
      });
    }

    if (acao === 'registrar') {
      const { tipo } = req.body;
      if (!situacao.opcoes.includes(tipo)) {
        return res.status(409).json({ erro: 'Esta batida não é permitida agora. Volte e confira as opções.' });
      }
      if (situacao.ultima &&
          (Date.now() - new Date(situacao.ultima.registrado_em)) / 1000 < SEGUNDOS_ENTRE_BATIDAS) {
        return res.status(409).json({ erro: 'Seu ponto já foi registrado há instantes.' });
      }

      // O horário é sempre o do servidor (now()), nunca o do aparelho do funcionário
      const [novo] = await sql`
        INSERT INTO registros_ponto (funcionario_id, tipo, ip)
        VALUES (${func.id}, ${tipo}, ${ipDaRequisicao(req)})
        RETURNING tipo, registrado_em
      `;
      // Avisa o painel do administrador na hora (tempo real)
      await transmitir(canalSecreto('ponto'), 'atualizar', { funcionario_id: Number(func.id), tipo });
      if (tipo === 'saida_intervalo' || tipo === 'saida') await liberarConversas(func.id);

      return res.status(201).json({
        funcionario: { nome: func.nome },
        registro: { tipo: novo.tipo, rotulo: ROTULOS_PONTO[novo.tipo], registrado_em: novo.registrado_em }
      });
    }

    return res.status(400).json({ erro: 'Ação inválida' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ erro: erroDeBanco(e), detalhe: e.message });
  }
}
